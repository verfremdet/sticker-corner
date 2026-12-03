/*
 * Geheimchat – Ablauf-Test ohne Discord: mehrere Clients (A, zweites Gerät A2, B, B nach Neustart B2, C ohne Plugin-
 * Schlüssel) an einem nachgebauten Discord-Server. Prüft Einladung, Annehmen, Senden, Empfangen, Bearbeiten,
 * Verlauf laden (angehalten bis entschlüsselt), weiteres Gerät, Anhänge, Fälschungen und dass nie Klartext rausgeht –
 * auch nicht über Wege am Eingabefeld vorbei (MessageActions, Discords HTTP-Weg), beim Start (Laden noch nicht fertig),
 * bei kaputtem DataStore oder über eine nachträglich bearbeitete Schlüssel-Nachricht.
 *   node tests/secretChat/build.mjs <Vencord-Ordner> && node tests/secretChat/flow.test.mjs
 */
import assert from "assert/strict";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + (e?.stack ?? e)); } }

const IDS = { A: "100", B: "200", C: "300" };
const NAMES = { 100: "Anna", 200: "Ben", 300: "Cem" };
const EPOCH = 1420070400000n;
let seq = 0n;
const snowTs = id => Number((BigInt(id) >> 22n) + EPOCH);
const snow = () => String(((BigInt(Date.now()) - EPOCH) << 22n) + (seq++ % 4000n));
const SERVER = { msgs: {}, files: {}, envs: [] };

function deliver(ch, raw, type = "MESSAGE_CREATE") {
    for (const e of SERVER.envs) if (e.channels[ch] && e.online) e.fd.dispatch({ type, channelId: ch, message: structuredClone(raw) });
}
function postMsg(author, ch, body) {
    const raw = { id: snow(), channel_id: ch, author: { id: author, username: NAMES[author] }, content: body.content ?? "", type: 0, edited_timestamp: null, attachments: body.attachments ?? [], sticker_ids: body.sticker_ids ?? [], referenced_message: body.ref ? structuredClone(SERVER.msgs[ch].find(m => m.id === body.ref)) : null };
    (SERVER.msgs[ch] ??= []).push(raw);
    deliver(ch, raw);
    return raw;
}
function editMsg(ch, id, content) {
    const raw = SERVER.msgs[ch].find(m => m.id === id);
    raw.content = content;
    raw.edited_timestamp = new Date().toISOString();
    // Discord liefert die Antwort-Vorschau beim Laden immer mit dem aktuellen Inhalt
    for (const m of SERVER.msgs[ch]) if (m.referenced_message?.id === id) m.referenced_message.content = content;
    deliver(ch, raw, "MESSAGE_UPDATE");
}

async function client(name, user, { ds } = {}) {
    const env = {
        name, me: user, online: true, ds: ds ?? new Map(), notes: [], updates: [], dispatched: [], held: [], uploads: [], uploaded: [], attUploads: [], restErrors: [], names: NAMES, channels: {},
        store: {
            m: {},
            get(ch, id) { return this.m[ch]?.get(id); },
            list(ch) { return [...(this.m[ch]?.values() ?? [])]; },
            set(ch, msg) { (this.m[ch] ??= new Map()).set(msg.id, { ...msg }); },
            merge(ch, id, f) { const x = this.get(ch, id); if (x) Object.assign(x, f); },
            apply(a) {
                if (a.type === "MESSAGE_CREATE") this.set(a.channelId, a.message);
                else if (a.type === "MESSAGE_UPDATE") this.merge(a.channelId, a.message.id, a.message);
                else if (a.type === "LOAD_MESSAGES_SUCCESS") for (const m of a.messages) this.set(a.channelId, m);
            },
        },
        server: {
            post: (author, ch, body) => postMsg(author, ch, body),
            edit: (ch, id, content) => editMsg(ch, id, content),
            search: (ch, q) => (SERVER.msgs[ch] ?? []).filter(m => m.content.split(/[\s|]+/).includes(q)).map(m => [structuredClone(m)]),
        },
    };
    globalThis["__env" + name] = env;
    const mod = await import(pathToFileURL(join(here, "out", "client" + name + ".mjs")).href);
    SERVER.envs.push(env);
    return { env, mod };
}
const dm = (a, b) => ({ id: "dm1", type: 1, recipients: [b] });
const group = (me) => ({ id: "g1", type: 3, recipients: ["100", "200", "300"].filter(x => x !== me) });

async function send(c, ch, text, props = {}) {
    const msg = { content: text };
    const r = await c.mod.onSecretSend(ch, msg, {}, props);
    if (r?.cancel) return null;
    return postMsg(c.env.me, ch, { content: msg.content });
}
const plainLeaks = (ch, ...texts) => (SERVER.msgs[ch] ?? []).filter(m => texts.some(t => m.content.includes(t)));
const lastNote = c => c.env.notes.at(-1) ?? {};

// Cem schreibt in der Gruppe ganz früh eine harmlose Nachricht – später bearbeitet er sie (Test 26)
const cOld = postMsg(IDS.C, "g1", { content: "hallo zusammen" });

// ---------- Clients ----------
const A = await client("A", IDS.A), B = await client("B", IDS.B);
A.env.channels.dm1 = dm("100", "200"); B.env.channels.dm1 = dm("200", "100");
A.mod.startSecret(); B.mod.startSecret();
await sleep(50);

await t("1 Interceptor angemeldet, Plugin-Stop meldet ihn ab (Neustart wieder an)", async () => {
    assert.equal(A.env.fd._interceptors.length, 1);
    A.mod.stopSecret(); assert.equal(A.env.fd._interceptors.length, 0);
    A.mod.startSecret(); assert.equal(A.env.fd._interceptors.length, 1);
});

await t("2 A schaltet ein → Schlüssel-Nachricht im Chat, A wartet auf Ben; B bekommt Einladung mit Annehmen", async () => {
    await A.mod.turnOn(A.env.channels.dm1);
    await sleep(50);
    const ann = SERVER.msgs.dm1.filter(m => m.content.includes("sck1 "));
    assert.equal(ann.length, 1); assert.equal(ann[0].author.id, IDS.A);
    assert.ok(ann[0].content.includes("||sck1 "), "Schlüssel im Spoiler");
    assert.ok(A.mod.isOn("dm1")); assert.deepEqual(A.mod.missingUsers(A.env.channels.dm1), ["200"]);
    assert.match(lastNote(A).title, /wartet auf Ben/);
    assert.equal(B.mod.devicesOf(IDS.A).length, 1, "B kennt A's Gerät");
    const inv = B.env.notes.find(n => /möchte verschlüsselt schreiben/.test(n.title));
    assert.ok(inv && inv.opts.action?.label === "Annehmen", "Einladung bei B");
});

await t("3 A sendet, solange Bens Schlüssel fehlt → nicht gesendet, Hinweis mit Ausschalten, nichts auf dem Server", async () => {
    const n = SERVER.msgs.dm1.length;
    const r = await send(A, "dm1", "geheim vor dem Annehmen");
    assert.equal(r, null); assert.equal(SERVER.msgs.dm1.length, n);
    assert.match(lastNote(A).title, /Nicht gesendet/); assert.equal(lastNote(A).opts.action?.label, "Geheimchat ausschalten");
});

await t("4 B nimmt an (Knopf der Einladung) → A bekommt „Geheimchat steht“", async () => {
    B.env.notes.find(n => n.opts.action).opts.action.run();
    await sleep(80);
    assert.ok(B.mod.isOn("dm1"));
    assert.equal(A.mod.devicesOf(IDS.B).length, 1);
    assert.equal(A.mod.missingUsers(A.env.channels.dm1).length, 0);
    assert.ok(A.env.notes.some(n => /Geheimchat steht/.test(n.title)), JSON.stringify(A.env.notes.map(n => n.title)));
});

let m1;
await t("5 A → B: Server sieht nur Zeichensalat, A sieht sofort Klartext (Zwischenspeicher), B nach Entschlüsseln", async () => {
    m1 = await send(A, "dm1", "Treffen um 8 am Hafen 🔐");
    assert.ok(m1 && m1.content.startsWith("🔒sc1."), "Chiffrat gesendet");
    assert.equal(plainLeaks("dm1", "Treffen", "Hafen").length, 0, "kein Klartext auf dem Server");
    assert.equal(A.env.store.get("dm1", m1.id).content, "Treffen um 8 am Hafen 🔐", "A sofort");
    await sleep(50);
    assert.equal(B.env.store.get("dm1", m1.id).content, "Treffen um 8 am Hafen 🔐", "B nach updateMessage");
    assert.equal(B.mod.messageState(m1.id).st, "ok");
});

let m2;
await t("6 B antwortet (mit Antwort-Bezug) → A liest", async () => {
    const msg = { content: "Ok, bis dann" };
    assert.equal(await B.mod.onSecretSend("dm1", msg, {}, {}), undefined);
    m2 = postMsg(IDS.B, "dm1", { content: msg.content, ref: m1.id });
    await sleep(50);
    assert.equal(A.env.store.get("dm1", m2.id).content, "Ok, bis dann");
    assert.equal(A.env.store.get("dm1", m2.id).referenced_message.content, "Treffen um 8 am Hafen 🔐", "Antwort-Vorschau sofort aus dem Zwischenspeicher");
});

await t("7 Bearbeiten: verschlüsselte Nachricht bleibt verschlüsselt; im Geheimchat wird auch eine offene verschlüsselt", async () => {
    const e = { content: "Treffen um 9" };
    assert.equal(await A.mod.onSecretEdit("dm1", m1.id, e), undefined);
    assert.ok(e.content.startsWith("🔒sc1."));
    editMsg("dm1", m1.id, e.content);
    await sleep(40);
    assert.equal(A.env.store.get("dm1", m1.id).content, "Treffen um 9");
    assert.equal(B.env.store.get("dm1", m1.id).content, "Treffen um 9");
    // im eingeschalteten Chat wird auch eine ältere offene Nachricht beim Bearbeiten verschlüsselt
    const p = { content: "offen bearbeitet im Geheimchat" };
    assert.equal(await A.mod.onSecretEdit("dm1", "999", p), undefined); assert.ok(p.content.startsWith("🔒sc1."));
});

await t("8 Lokale Vorschau (optimistic) behält das Chiffrat – Erneut-Senden schickt nie Klartext", async () => {
    const msg = { content: "nur Vorschau" };
    await A.mod.onSecretSend("dm1", msg, {}, {});
    A.env.fd.dispatch({ type: "MESSAGE_CREATE", channelId: "dm1", optimistic: true, message: { id: "nonce1", channel_id: "dm1", author: { id: IDS.A }, content: msg.content, state: "SENDING" } });
    assert.ok(A.env.store.get("dm1", "nonce1").content.startsWith("🔒sc1."));
    assert.equal(A.mod.plainFor("dm1", IDS.A, msg.content), "nur Vorschau", "Zubehör zeigt den Klartext aus dem Speicher");
});

await t("9 Ausschalten → wieder offen senden", async () => {
    await A.mod.turnOff("dm1");
    const r = await send(A, "dm1", "jetzt offen");
    assert.equal(r.content, "jetzt offen");
    const p = { content: "offen bleibt offen" };
    assert.equal(await A.mod.onSecretEdit("dm1", "998", p), undefined); assert.equal(p.content, "offen bleibt offen", "Chat aus, Nachricht offen → bleibt offen");
    await A.mod.turnOn(A.env.channels.dm1); // schon angekündigt → keine zweite Schlüssel-Nachricht
    assert.equal(SERVER.msgs.dm1.filter(m => m.content.includes("sck1 ") && m.author.id === IDS.A).length, 1);
});

await t("10 Fälschung: C kopiert A's Chiffrat und A's Schlüssel-Nachricht → B zeigt nichts davon als C's Klartext, A bleibt lesbar", async () => {
    const C = await client("C", IDS.C);
    C.env.channels.dm1 = { id: "dm1", type: 1, recipients: ["200"] }; // Testaufbau: C schreibt in denselben Kanal
    const ann = SERVER.msgs.dm1.find(m => m.content.includes("sck1 ") && m.author.id === IDS.A);
    postMsg(IDS.C, "dm1", { content: ann.content });
    const copy = postMsg(IDS.C, "dm1", { content: m1.content });
    await sleep(60);
    assert.equal(B.mod.devicesOf(IDS.A).length, 1, "A behält seinen Schlüssel");
    assert.ok(B.env.store.get("dm1", copy.id).content.startsWith("🔒sc1."), "Kopie bleibt Chiffrat");
    assert.equal(B.mod.messageState(copy.id).st, "fail");
    const r = await send(A, "dm1", "nach der Fälschung");
    await sleep(50);
    assert.equal(B.env.store.get("dm1", r.id).content, "nach der Fälschung", "B liest A weiter");
});

await t("11 Zu lang verschlüsselt → nicht gesendet, Hinweis zum Kürzen", async () => {
    let s = ""; const r = crypto.getRandomValues(new Uint8Array(1800)); for (const b of r) s += String.fromCharCode(0x21 + (b % 90));
    const out = await send(A, "dm1", s);
    assert.equal(out, null); assert.match(lastNote(A).text, /zu lang/);
});

await t("12 Verlauf laden nach Neustart (leerer Speicher): Ladung wird angehalten, dann Klartext inkl. Antwort-Vorschau", async () => {
    B.env.online = false;
    const B2 = await client("B2", IDS.B, { ds: B.env.ds });
    B2.env.channels.dm1 = dm("200", "100");
    B2.mod.startSecret();
    await sleep(30);
    const msgs = structuredClone(SERVER.msgs.dm1).reverse();
    B2.env.fd.dispatch({ type: "LOAD_MESSAGES_SUCCESS", channelId: "dm1", messages: msgs });
    assert.ok(B2.env.held.includes("LOAD_MESSAGES_SUCCESS"), "angehalten");
    assert.equal(B2.env.store.list("dm1").length, 0, "noch nichts im Store (kein Zeichensalat-Flackern)");
    await sleep(150);
    assert.equal(B2.env.store.get("dm1", m1.id).content, "Treffen um 9");
    assert.equal(B2.env.store.get("dm1", m2.id).content, "Ok, bis dann");
    assert.equal(B2.env.store.get("dm1", m2.id).referenced_message.content, "Treffen um 9");
    assert.ok(B2.mod.isOn("dm1"), "Modus aus dem DataStore");
    B2.env.online = false; B.env.online = true;
});

await t("13 Zweites Gerät A2: alte Nachrichten „nicht für dieses Gerät“, nach Einschalten liest jeder alles Neue", async () => {
    const A2 = await client("A2", IDS.A);
    A2.env.channels.dm1 = dm("100", "200");
    A2.mod.startSecret();
    await sleep(20);
    A2.env.fd.dispatch({ type: "LOAD_MESSAGES_SUCCESS", channelId: "dm1", messages: structuredClone(SERVER.msgs.dm1).reverse() });
    await sleep(150);
    assert.equal(A2.mod.messageState(m1.id).code, "notForMe");
    assert.equal(A2.mod.devicesOf(IDS.B).length, 1, "A2 lernt Bens Schlüssel aus dem Verlauf");
    await A2.mod.turnOn(A2.env.channels.dm1);
    await sleep(60);
    assert.equal(B.mod.devicesOf(IDS.A).length, 2, "B kennt jetzt beide Geräte von A");
    assert.ok(B.env.notes.some(n => /Neues Gerät von Anna/.test(n.title)));
    assert.equal(A.mod.devicesOf(IDS.A).length, 1, "A kennt sein zweites Gerät");
    const n1 = await send(B, "dm1", "an beide Geräte");
    await sleep(60);
    assert.equal(A.env.store.get("dm1", n1.id).content, "an beide Geräte");
    assert.equal(A2.env.store.get("dm1", n1.id).content, "an beide Geräte");
    const n2 = await send(A2, "dm1", "vom Mac");
    await sleep(60);
    assert.equal(B.env.store.get("dm1", n2.id).content, "vom Mac");
    assert.equal(A.env.store.get("dm1", n2.id).content, "vom Mac", "A's erstes Gerät liest, was das zweite schrieb: " + JSON.stringify({ st: A.mod.messageState(n2.id), a2knows: A2.mod.devicesOf(IDS.A).length, aknows: A.mod.devicesOf(IDS.A).length }));
});

await t("14 Anhang: im Geheimchat verschlüsselt hochgeladen (.sc1), B entschlüsselt Name, Typ und Inhalt", async () => {
    const bytes = new Uint8Array(5000); crypto.getRandomValues(bytes);
    const f = new File([bytes], "urlaub.png", { type: "image/png" });
    assert.equal(A.mod.handleSecretUpload([f], [f, A.env.channels.dm1, 0]), true);
    await sleep(80);
    const up = A.env.uploaded.at(-1);
    assert.match(up.name, /^secret-[0-9a-f]{6}\.sc1$/); assert.equal(up.type, "application/octet-stream");
    const enc = new Uint8Array(await up.arrayBuffer());
    assert.ok(enc.length > bytes.length);
    // ein .sc1 wird nicht doppelt verschlüsselt
    assert.equal(A.mod.handleSecretUpload([up], [up, A.env.channels.dm1, 0]), false);
    SERVER.files["https://cdn/x.sc1"] = enc;
    globalThis.fetch = async url => new Response(SERVER.files[url]);
    globalThis.URL.createObjectURL = () => "blob:ok";
    const msg = postMsg(IDS.A, "dm1", { content: "", attachments: [{ id: "att1", filename: up.name, url: "https://cdn/x.sc1", size: enc.length }] });
    B.mod.loadFile(msg.attachments[0], "dm1", IDS.A);
    await sleep(80);
    const st = B.mod.fileState("att1");
    assert.equal(st.st, "ok"); assert.equal(st.name, "urlaub.png"); assert.equal(st.type, "image/png"); assert.equal(st.size, 5000);
    // SVG nie als Bild (Skript) → nur Download
    const svg = new File(["<svg/>"], "x.svg", { type: "image/svg+xml" });
    A.mod.handleSecretUpload([svg], [svg, A.env.channels.dm1, 0]); await sleep(60);
    SERVER.files["https://cdn/y.sc1"] = new Uint8Array(await A.env.uploaded.at(-1).arrayBuffer());
    B.mod.loadFile({ id: "att2", filename: "s.sc1", url: "https://cdn/y.sc1" }, "dm1", IDS.A); await sleep(60);
    assert.equal(B.mod.fileState("att2").type, "application/octet-stream");
});

await t("15 Offener Anhang aus der Zeit vor dem Geheimchat im Eingabefeld → nicht gesendet", async () => {
    A.env.uploads = [{ filename: "plan.pdf" }];
    const r = await send(A, "dm1", "hier der Plan", { hasAttachments: true });
    assert.equal(r, null); assert.match(lastNote(A).text, /nicht verschlüsselt/);
    A.env.uploads = [{ filename: "secret-abc123.sc1" }];
    const ok = await send(A, "dm1", "hier der Plan", { hasAttachments: true });
    assert.ok(ok.content.startsWith("🔒sc1."));
    A.env.uploads = [];
});

await t("16 Gruppen-DM: fehlt einer, wird nicht gesendet; mit allen Schlüsseln liest jeder", async () => {
    const C = SERVER.envs.find(e => e.name === "C");
    A.env.channels.g1 = group("100"); B.env.channels.g1 = group("200"); C.channels.g1 = group("300");
    await A.mod.turnOn(A.env.channels.g1);
    await B.mod.turnOn(B.env.channels.g1);
    await sleep(60);
    assert.equal(await send(A, "g1", "an alle"), null, "Cem fehlt");
    const Cm = await import(pathToFileURL(join(here, "out", "clientC.mjs")).href);
    Cm.startSecret(); await sleep(10);
    await Cm.turnOn(C.channels.g1);
    await sleep(80);
    const g = await send(A, "g1", "an alle");
    await sleep(80);
    assert.equal(B.env.store.get("g1", g.id).content, "an alle");
    assert.equal(C.store.get("g1", g.id).content, "an alle");
    assert.equal(plainLeaks("g1", "an alle").length, 0);
});

const gc = () => ({ id: "gc1", type: 0, guild_id: "9" });
const tryRest = (c, method, req) => c.env.REST[method](req).then(() => null, e => e);

await t("17 Riegel stehen (MessageActions.sendMessage/sendStickers, HTTP post/patch) und lösen sich beim Stopp", async () => {
    assert.deepEqual({ ...A.mod.guards }, { sendMessage: true, sendStickers: true, "rest.post": true, "rest.patch": true });
    const orig = A.env.MA.sendMessage;
    A.mod.stopSecret();
    assert.notEqual(A.env.MA.sendMessage, orig, "Original zurück");
    assert.equal(Object.keys(A.mod.guards).length, 0);
    A.mod.startSecret();
    assert.equal(A.mod.guards.sendMessage, true);
    A.mod.startSecret(); // zweimal starten hüllt nicht doppelt ein
    assert.equal(A.env.MA.sendMessage[Symbol.for("vc-sc-secret-wrap")], orig[Symbol.for("vc-sc-secret-wrap")]);
});

await t("18 Start: Senden, Upload und MessageActions vor Ende des Ladens gehen verschlüsselt raus (nicht offen)", async () => {
    const B3 = await client("B3", IDS.B, { ds: B.env.ds });
    B3.env.channels.dm1 = dm("200", "100");
    B3.env.online = false;
    B3.env.dsDelay = 40; // Discords Speicher antwortet verzögert
    B3.mod.startSecret();
    assert.equal(B3.mod.loadState(), "pending");
    assert.equal(B3.mod.mayPrepareUpload("dm1"), false, "kein Vorab-Hochladen, solange unklar");
    const msg = { content: "gleich nach dem Start" };
    const pSend = B3.mod.onSecretSend("dm1", msg, {}, {});
    const f = new File([new Uint8Array(64)], "beweis.png", { type: "image/png" });
    assert.equal(B3.mod.handleSecretUpload([f], [f, B3.env.channels.dm1, 0]), true, "Upload wird übernommen, bis der Zustand klar ist");
    const n = SERVER.msgs.dm1.length;
    const pMa = B3.env.MA.sendMessage("dm1", { content: "über MessageActions beim Start" }, true, {});
    assert.equal((await pSend)?.cancel, undefined);
    assert.ok(msg.content.startsWith("🔒sc1."), "verschlüsselt: " + msg.content.slice(0, 30));
    await pMa; await sleep(60);
    assert.equal(SERVER.msgs.dm1.length, n + 1);
    assert.ok(SERVER.msgs.dm1.at(-1).content.startsWith("🔒sc1."));
    assert.equal(B3.env.uploaded.length, 1); assert.match(B3.env.uploaded[0].name, /\.sc1$/);
    await sleep(40);
    assert.equal(A.env.store.get("dm1", SERVER.msgs.dm1.at(-1).id).content, "über MessageActions beim Start", "A liest");
});

await t("19 DataStore kaputt: in DMs wird nichts gesendet (Hinweis mit Erneut versuchen), Server-Kanäle offen; nach Reparatur verschlüsselt", async () => {
    const B4 = await client("B4", IDS.B, { ds: B.env.ds });
    B4.env.channels.dm1 = dm("200", "100"); B4.env.channels.gc1 = gc();
    B4.env.online = false;
    B4.env.dsFail = true;
    B4.mod.startSecret();
    await sleep(20);
    assert.equal(B4.mod.loadState(), "failed");
    const n = SERVER.msgs.dm1.length;
    assert.equal((await B4.mod.onSecretSend("dm1", { content: "darf nicht raus" }, {}, {}))?.cancel, true);
    assert.match(lastNote(B4).title, /Zustand unbekannt/); assert.equal(lastNote(B4).opts.action?.label, "Erneut versuchen");
    await B4.env.MA.sendMessage("dm1", { content: "auch nicht über MessageActions" }, true, {});
    const e = await tryRest(B4, "post", { url: "/channels/dm1/messages", body: { content: "auch nicht direkt" } });
    assert.ok(e?.secretChatBlocked, "HTTP-Weg gesperrt");
    const f = new File([new Uint8Array(10)], "a.png", { type: "image/png" });
    assert.equal(B4.mod.handleSecretUpload([f], [f, B4.env.channels.dm1, 0]), true);
    assert.equal(B4.mod.mayPrepareUpload("dm1"), false);
    await sleep(30);
    assert.equal(B4.env.uploaded.length, 0, "kein Upload");
    assert.equal(SERVER.msgs.dm1.length, n, "nichts auf dem Server");
    assert.equal((await B4.mod.onSecretEdit("dm1", "997", { content: "auch nicht bearbeitet" }))?.cancel, true);
    const s = { content: "Server-Kanal offen" };
    assert.equal(await B4.mod.onSecretSend("gc1", s, {}, {}), undefined); assert.equal(s.content, "Server-Kanal offen");
    assert.equal(B4.mod.mayPrepareUpload("gc1"), true);
    // Speicher wieder da → „Erneut versuchen“
    B4.env.dsFail = false;
    B4.env.notes.find(x => x.opts.action?.label === "Erneut versuchen").opts.action.run();
    await sleep(20);
    assert.equal(B4.mod.loadState(), "ok");
    const m = { content: "nach Reparatur" };
    await B4.mod.onSecretSend("dm1", m, {}, {});
    assert.ok(m.content.startsWith("🔒sc1."));
    assert.ok(B.env.ds.get("StickerCorner_secretModes")?.dm1, "gespeicherter Modus nicht überschrieben");
    assert.ok(B.env.ds.get("StickerCorner_secretPeers")?.[IDS.A]?.length, "gespeicherte Schlüssel nicht überschrieben");
});

await t("20 Sticker-Corner-Wege: sealText/sealFile/secretMode/mayPrepareUpload – im Geheimchat verschlüsselt, B liest", async () => {
    A.env.channels.gc1 = gc();
    assert.equal(await A.mod.secretMode("dm1"), "secret");
    assert.equal(await A.mod.secretMode("gc1"), "plain");
    assert.equal(A.mod.mayPrepareUpload("dm1"), false, "Vorab-Hochladen beim Überfahren aus");
    assert.equal(A.mod.mayPrepareUpload("gc1"), true);
    const gif = "https://media.tenor.com/abc/katze.gif";
    const c = await A.mod.sealText("dm1", gif);
    assert.ok(c.startsWith("🔒sc1."));
    assert.equal(await A.mod.sealText("gc1", gif), gif);
    const r = postMsg(IDS.A, "dm1", { content: c });
    await sleep(50);
    assert.equal(B.env.store.get("dm1", r.id).content, gif);
    const pic = new File([new Uint8Array(300).fill(7)], "lachen.webp", { type: "image/webp" });
    const sf = await A.mod.sealFile("dm1", pic);
    assert.match(sf.name, /^secret-[0-9a-f]{6}\.sc1$/);
    assert.equal(await A.mod.sealFile("gc1", pic), pic, "Server-Kanal unverändert");
    SERVER.files["https://cdn/st.sc1"] = new Uint8Array(await sf.arrayBuffer());
    B.mod.loadFile({ id: "att3", filename: sf.name, url: "https://cdn/st.sc1" }, "dm1", IDS.A); await sleep(60);
    assert.equal(B.mod.fileState("att3").name, "lachen.webp");
});

await t("21 Discords GIF-Auswahl/andere Plugins (MessageActions.sendMessage mit Klartext) → verschlüsselt, B liest", async () => {
    const gif = "https://media.tenor.com/xyz/tanzen.gif";
    await A.env.MA.sendMessage("dm1", { content: gif }, true, {});
    await sleep(60);
    const last = SERVER.msgs.dm1.at(-1);
    assert.ok(last.content.startsWith("🔒sc1."), "Chiffrat auf dem Server");
    assert.equal(B.env.store.get("dm1", last.id).content, gif);
});

await t("22 Offene Anhänge und Sticker über MessageActions → gesperrt (alter Sticker-Weg, Sprachnachricht, Discord-Sticker); .sc1 geht", async () => {
    const n = SERVER.msgs.dm1.length;
    await A.env.MA.sendMessage("dm1", { content: "" }, true, { attachmentsToUpload: [{ filename: "katze.png" }] });
    assert.match(lastNote(A).text, /Anhang war nicht verschlüsselt/);
    await A.env.MA.sendMessage("dm1", { content: "" }, true, { attachmentsToUpload: [{ filename: "voice-message.ogg" }] });
    await A.env.MA.sendMessage("dm1", { content: "" }, true, { stickerIds: ["123"] });
    assert.match(lastNote(A).text, /Discord-Sticker/);
    await A.env.MA.sendStickers("dm1", ["123"]);
    assert.equal((await A.mod.onSecretSend("dm1", { content: "" }, { stickerIds: ["123"] }, {}))?.cancel, true, "Eingabefeld mit Discord-Sticker");
    await sleep(20);
    assert.equal(SERVER.msgs.dm1.length, n, "nichts gesendet");
    await A.env.MA.sendMessage("dm1", { content: "" }, true, { attachmentsToUpload: [{ filename: "secret-abcdef.sc1" }] });
    await sleep(20);
    assert.equal(SERVER.msgs.dm1.length, n + 1, "verschlüsselter Anhang geht");
});

await t("23 Letztes Netz (HTTP-Weg): Offenes wird abgewiesen, Verschlüsseltes und Server-Kanäle gehen", async () => {
    const n = SERVER.msgs.dm1.length;
    const bad = [
        { url: "/channels/dm1/messages", body: { content: "offen am Plugin vorbei" } },
        { url: "/channels/dm1/messages", body: { content: "", sticker_ids: ["1"] } },
        { url: "/channels/dm1/messages", body: { content: "", flags: 8192, attachments: [{ id: "0", filename: "voice-message.ogg", uploaded_filename: "u/voice-message.ogg" }] } },
        { url: "/channels/dm1/messages", body: { content: "", message_reference: { type: 1, message_id: "5", channel_id: "x" } } },
        { url: "/channels/dm1/messages", body: { content: "", poll: { question: { text: "?" } } } },
        { url: "/channels/dm1/attachments", body: { files: [{ id: "0", filename: "plan.pdf", file_size: 9 }] } },
    ];
    for (const req of bad) assert.ok((await tryRest(A, "post", req))?.secretChatBlocked, JSON.stringify(req.body));
    assert.ok((await tryRest(A, "patch", { url: "/channels/dm1/messages/" + m1.id, body: { content: "offen bearbeitet" } }))?.secretChatBlocked);
    assert.equal(SERVER.msgs.dm1.length, n, "nichts gesendet");
    assert.equal(A.env.attUploads.length, 0, "nichts hochgeladen");
    assert.equal(await tryRest(A, "post", { url: "/channels/dm1/attachments", body: { files: [{ id: "0", filename: "secret-aaaaaa.sc1", file_size: 9 }] } }), null);
    assert.equal(A.env.attUploads.length, 1);
    const c = await A.mod.sealText("dm1", "Antwort über den HTTP-Weg");
    assert.equal(await tryRest(A, "post", { url: "/channels/dm1/messages", body: { content: c, message_reference: { message_id: m1.id } } }), null, "Antwort mit Chiffrat");
    assert.equal(await tryRest(A, "post", { url: "/channels/gc1/messages", body: { content: "offen im Server" } }), null);
    assert.equal(SERVER.msgs.dm1.length, n + 1);
});

await t("24 Schlüsselraub: Gruppenmitglied bearbeitet alte Nachricht mit A's Schlüssel → B behält A, liest A und schreibt an A", async () => {
    const annA = SERVER.msgs.g1.find(m => m.author.id === IDS.A && m.content.includes("sck1 "));
    assert.ok(snowTs(cOld.id) < snowTs(SERVER.msgs.dm1.find(m => m.content.includes("sck1 ")).id), "Cems Nachricht ist älter als A's erste Ankündigung");
    const aBefore = B.mod.devicesOf(IDS.A).map(d => d.id).sort();
    editMsg("g1", cOld.id, annA.content);
    await sleep(60);
    assert.deepEqual(B.mod.devicesOf(IDS.A).map(d => d.id).sort(), aBefore, "A's Geräte unverändert");
    const r1 = await send(A, "dm1", "nach dem Raubversuch");
    await sleep(60);
    assert.equal(B.env.store.get("dm1", r1.id).content, "nach dem Raubversuch", "B liest A in der DM");
    const r2 = await send(B, "dm1", "Ben an Anna");
    assert.ok(r2, "B kann an A senden");
    await sleep(60);
    assert.equal(A.env.store.get("dm1", r2.id).content, "Ben an Anna");
    // frischer Client lädt den Gruppenverlauf: die bearbeitete Nachricht zählt nicht als Schlüssel von Cem
    const B5 = await client("B5", IDS.B);
    B5.env.online = false;
    B5.env.channels.g1 = group("200");
    B5.mod.startSecret();
    await sleep(20);
    B5.env.fd.dispatch({ type: "LOAD_MESSAGES_SUCCESS", channelId: "g1", messages: structuredClone(SERVER.msgs.g1).reverse() });
    await sleep(150);
    const idA = A.mod.myDevice().id;
    assert.ok(B.mod.devicesOf(IDS.A).some(d => d.id === idA));
    assert.ok(B5.mod.devicesOf(IDS.A).some(d => d.id === idA), "B5: Schlüssel bei A");
    assert.ok(!B5.mod.devicesOf(IDS.C).some(d => d.id === idA), "B5: nicht bei Cem");
});

await t("25 Kopie vor dem Original: Cem stellt A's Schlüssel zuerst in einen Chat mit B – A's eigene spätere Ankündigung zählt trotzdem", async () => {
    const B5 = SERVER.envs.find(e => e.name === "B5");
    const annA = SERVER.msgs.dm1.find(m => m.author.id === IDS.A && m.content.includes("sck1 "));
    const pubA = A.mod.myDevice().pub;
    const fresh = (await import(pathToFileURL(join(here, "out", "clientB5.mjs")).href));
    fresh._test.reset();
    B5.ds.clear(); // ganz frisch: nichts Gelerntes im Speicher
    B5.channels.x1 = { id: "x1", type: 1, recipients: ["300"] };
    B5.fd.dispatch({ type: "MESSAGE_CREATE", channelId: "x1", message: { id: snow(), channel_id: "x1", author: { id: IDS.C }, content: annA.content, type: 0, edited_timestamp: null } });
    await sleep(40);
    B5.fd.dispatch({ type: "MESSAGE_CREATE", channelId: "dm1", message: { id: snow(), channel_id: "dm1", author: { id: IDS.A }, content: annA.content, type: 0, edited_timestamp: null } });
    await sleep(40);
    assert.ok(fresh.devicesOf(IDS.A).some(d => d.pub === pubA), "A bekommt seinen Schlüssel");
});

await t("26 Schlüssel vergessen: forgetUser löscht, die Suche lernt sie aus unbearbeiteten Nachrichten neu", async () => {
    const before = B.mod.devicesOf(IDS.C).length;
    assert.ok(before >= 1);
    B.mod.forgetUser(IDS.C);
    assert.equal(B.mod.devicesOf(IDS.C).length, 0);
    await B.mod.searchKeys("g1");
    const Cm = await import(pathToFileURL(join(here, "out", "clientC.mjs")).href);
    assert.deepEqual(B.mod.devicesOf(IDS.C).map(d => d.pub), [Cm.myDevice().pub], "nur Cems eigener Schlüssel, nicht der aus der bearbeiteten Nachricht");
    assert.ok(!B.mod.devicesOf(IDS.C).some(d => d.pub === A.mod.myDevice().pub));
});

await t("27 Nie Klartext auf dem Server: alle geheimen Texte fehlen im Server-Verlauf", async () => {
    const all = Object.values(SERVER.msgs).flat().map(m => m.content).join("\n");
    for (const s of ["Treffen", "Hafen", "bis dann", "an beide", "vom Mac", "Plan", "an alle", "nur Vorschau", "Fälschung", "gleich nach dem Start", "beim Start", "darf nicht raus", "auch nicht", "nach Reparatur", "tenor", "katze", "offen am Plugin vorbei", "offen bearbeitet", "Raubversuch", "Ben an Anna", "HTTP-Weg"]) assert.ok(!all.includes(s), s);
    assert.ok(!Object.values(SERVER.msgs).flat().some(m => m.sticker_ids?.length), "kein Discord-Sticker");
    assert.ok(!Object.values(SERVER.msgs).flat().some(m => (m.attachments ?? []).some(a => !a.filename.endsWith(".sc1")) && m.channel_id !== "gc1"), "nur .sc1-Anhänge");
    assert.ok(all.includes("jetzt offen"), "bewusst offen gesendet");
    assert.ok(all.includes("offen im Server"), "Server-Kanal offen");
});

console.log(results.join("\n"));
const fails = results.filter(r => r.startsWith("FAIL")).length;
console.log(fails ? fails + " FEHLER" : "alle " + results.length + " OK");
process.exit(fails ? 1 : 0);
