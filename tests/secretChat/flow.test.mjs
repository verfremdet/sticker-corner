/*
 * Geheimchat – Ablauf-Test ohne Discord: mehrere Clients (A, zweites Gerät A2, B, B nach Neustart B2, C ohne Plugin-
 * Schlüssel) an einem nachgebauten Discord-Server. Prüft Einladung, Annehmen, Senden, Empfangen, Bearbeiten,
 * Verlauf laden (angehalten bis entschlüsselt), weiteres Gerät, Anhänge, Fälschungen und dass nie Klartext rausgeht.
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
const snow = () => String(((BigInt(Date.now()) - EPOCH) << 22n) + (seq++ % 4000n));
const SERVER = { msgs: {}, files: {}, envs: [] };

function deliver(ch, raw, type = "MESSAGE_CREATE") {
    for (const e of SERVER.envs) if (e.channels[ch] && e.online) e.fd.dispatch({ type, channelId: ch, message: structuredClone(raw) });
}
function postMsg(author, ch, body) {
    const raw = { id: snow(), channel_id: ch, author: { id: author, username: NAMES[author] }, content: body.content ?? "", type: 0, attachments: body.attachments ?? [], referenced_message: body.ref ? structuredClone(SERVER.msgs[ch].find(m => m.id === body.ref)) : null };
    (SERVER.msgs[ch] ??= []).push(raw);
    deliver(ch, raw);
    return raw;
}
function editMsg(ch, id, content) {
    const raw = SERVER.msgs[ch].find(m => m.id === id);
    raw.content = content;
    // Discord liefert die Antwort-Vorschau beim Laden immer mit dem aktuellen Inhalt
    for (const m of SERVER.msgs[ch]) if (m.referenced_message?.id === id) m.referenced_message.content = content;
    deliver(ch, raw, "MESSAGE_UPDATE");
}

async function client(name, user, { ds } = {}) {
    const env = {
        name, me: user, online: true, ds: ds ?? new Map(), notes: [], updates: [], dispatched: [], held: [], uploads: [], uploaded: [], names: NAMES, channels: {},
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

await t("7 Bearbeiten: verschlüsselte Nachricht bleibt verschlüsselt; offene bleibt offen", async () => {
    const e = { content: "Treffen um 9" };
    assert.equal(await A.mod.onSecretEdit("dm1", m1.id, e), undefined);
    assert.ok(e.content.startsWith("🔒sc1."));
    editMsg("dm1", m1.id, e.content);
    await sleep(40);
    assert.equal(A.env.store.get("dm1", m1.id).content, "Treffen um 9");
    assert.equal(B.env.store.get("dm1", m1.id).content, "Treffen um 9");
    const p = { content: "offen" };
    assert.equal(await A.mod.onSecretEdit("dm1", "999", p), undefined); assert.equal(p.content, "offen");
});

await t("8 Lokale Vorschau (optimistic) behält das Chiffrat – Erneut-Senden schickt nie Klartext", async () => {
    const msg = { content: "nur Vorschau" };
    await A.mod.onSecretSend("dm1", msg, {}, {});
    A.env.fd.dispatch({ type: "MESSAGE_CREATE", channelId: "dm1", optimistic: true, message: { id: "nonce1", channel_id: "dm1", author: { id: IDS.A }, content: msg.content, state: "SENDING" } });
    assert.ok(A.env.store.get("dm1", "nonce1").content.startsWith("🔒sc1."));
    assert.equal(A.mod.plainFor("dm1", IDS.A, msg.content), "nur Vorschau", "Zubehör zeigt den Klartext aus dem Speicher");
});

await t("9 Ausschalten → wieder offen senden", async () => {
    A.mod.turnOff("dm1");
    const r = await send(A, "dm1", "jetzt offen");
    assert.equal(r.content, "jetzt offen");
    await A.mod.turnOn(A.env.channels.dm1); // schon angekündigt → keine zweite Schlüssel-Nachricht
    assert.equal(SERVER.msgs.dm1.filter(m => m.content.includes("sck1 ") && m.author.id === IDS.A).length, 1);
});

await t("10 Fälschung: C kopiert A's Chiffrat und A's Schlüssel-Nachricht → B zeigt nichts davon als C's Klartext", async () => {
    const C = await client("C", IDS.C);
    C.env.channels.dm1 = { id: "dm1", type: 1, recipients: ["200"] }; // Testaufbau: C schreibt in denselben Kanal
    const ann = SERVER.msgs.dm1.find(m => m.content.includes("sck1 ") && m.author.id === IDS.A);
    postMsg(IDS.C, "dm1", { content: ann.content });
    const copy = postMsg(IDS.C, "dm1", { content: m1.content });
    await sleep(60);
    assert.equal(B.mod.devicesOf(IDS.C).length, 0, "A's Schlüssel wird C nicht zugeordnet");
    assert.ok(B.env.store.get("dm1", copy.id).content.startsWith("🔒sc1."), "Kopie bleibt Chiffrat");
    assert.equal(B.mod.messageState(copy.id).st, "fail");
    // frischer Client lädt den Verlauf neu→alt: die Kopie (jünger) kommt zuerst – trotzdem gehört der Schlüssel A
    const msgs = structuredClone(SERVER.msgs.dm1).reverse();
    const own = msgs.findIndex(m => m.author.id === IDS.A && m.content.includes("sck1 ")), cp = msgs.findIndex(m => m.author.id === IDS.C && m.content.includes("sck1 "));
    assert.ok(cp < own, "Kopie steht vor dem Original");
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

await t("17 Nie Klartext auf dem Server: alle geheimen Texte fehlen im Server-Verlauf", async () => {
    const all = Object.values(SERVER.msgs).flat().map(m => m.content).join("\n");
    for (const s of ["Treffen", "Hafen", "bis dann", "an beide", "vom Mac", "Plan", "an alle", "nur Vorschau"]) assert.ok(!all.includes(s), s);
    assert.ok(all.includes("jetzt offen"), "bewusst offen gesendet");
});

console.log(results.join("\n"));
const fails = results.filter(r => r.startsWith("FAIL")).length;
console.log(fails ? fails + " FEHLER" : "alle " + results.length + " OK");
process.exit(fails ? 1 : 0);
