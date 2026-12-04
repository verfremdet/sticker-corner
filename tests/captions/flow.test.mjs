// Ablauf der Live-Untertitel (ohne Discord): Hinweis im Call-Chat, Zustimmung per ✅, Widerspruch ❌, Zurücknehmen,
// gelöschter Hinweis, Zuordnung zur Kachel, Ende mit Protokoll. Discord/Vencord sind nachgebaut (stubs/).
import assert from "assert/strict";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + (e?.stack ?? e).toString().split("\n").slice(0, 2).join(" | ")); } }

// ---- kleines DOM ----
class El {
  constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.dataset = {}; this.attrs = {}; this.className = ""; this._text = ""; this.parent = null; }
  set textContent(v) { this._text = String(v); this.children = []; } get textContent() { return this._text + this.children.map(c => c.textContent).join(" "); }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  append(...cs) { cs.forEach(c => this.appendChild(c)); }
  replaceChildren(...cs) { this.children = []; this._text = ""; this.append(...cs); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  setAttribute(k, v) { this.attrs[k] = v; }
  get isConnected() { let p = this; while (p.parent) p = p.parent; return p === globalThis.document.body; }
  all() { return [this, ...this.children.flatMap(c => c.all())]; }
}
function setupDom() {
  const body = new El("body");
  globalThis.document = { body, createElement: t => new El(t), querySelector: sel => { const id = /data-selenium-video-tile="([^"]+)"/.exec(sel)?.[1]; return id && globalThis.__tiles[id] ? { getBoundingClientRect: () => globalThis.__tiles[id] } : null; } };
  globalThis.CSS = { escape: s => s };
  globalThis.innerHeight = 900; globalThis.innerWidth = 1600;
  return body;
}
const findClass = (cls) => document.body.all().filter(e => (e.className || "").split(" ").includes("vc-sc-" + cls));

// ---- Audio ----
class FakeTrack { constructor() { this.label = "Mikrofon"; } stop() { this.stopped = true; } }
class FakeStream { constructor() { this.t = [new FakeTrack()]; } getAudioTracks() { return this.t; } getTracks() { return this.t; } }
globalThis.AudioContext = class { constructor() { this.audioWorklet = { addModule: async () => { } }; this.destination = {}; } createMediaStreamSource() { return { connect: n => n }; } createGain() { return { gain: { value: 1 }, connect: n => n }; } async resume() { } async close() { this.closed = true; } };
globalThis.AudioWorkletNode = class { constructor() { this.port = {}; } connect(n) { return n; } };
globalThis.URL.createObjectURL = () => "blob:x";
globalThis.IS_DISCORD_DESKTOP = true;

let n = 0;
async function env({ members = ["a", "b"], reactions = {}, post, secret, installed = true } = {}) {
  setupDom();
  const st = { rest: [], native: [], speaking: new Set(), reactions: { "✅": [], "❌": [], ...reactions } };
  globalThis.__ch = { vc1: { id: "vc1", type: 2, guild_id: "g1", name: "Zocken" }, dm1: { id: "dm1", type: 1, name: "" }, txt: { id: "txt", type: 0, name: "allgemein" } };
  globalThis.__voice = "vc1"; globalThis.__text = "txt";
  globalThis.__members = { vc1: ["me", ...members], dm1: ["me", ...members] };
  globalThis.__modals = []; globalThis.__notes = []; globalThis.__uploads = []; globalThis.__secretMode = secret;
  globalThis.__SET = { captions: true, captionsModel: "auto", captionsLanguage: "discord", captionsGpu: "auto", captionsSummary: "ask", captionsIntro: true };
  globalThis.__tiles = { a: { left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300 } };
  globalThis.__stores = {
    SpeakingStore: { isSpeaking: id => st.speaking.has(id), addChangeListener() { }, removeChangeListener() { } },
    MediaEngineStore: { getInputDeviceId: () => "default", getInputDevices: () => ({}) },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "Win32", mediaDevices: { enumerateDevices: async () => [], getUserMedia: async () => new FakeStream() } } });
  globalThis.__rest = async (m, r) => {
    st.rest.push([m, r]);
    if (m === "post") { if (post) return post(r); return { body: { id: "msg1" } }; }
    if (m === "get") { const e = decodeURIComponent(r.url.split("/reactions/")[1] ?? ""); return { body: (st.reactions[e] ?? []).map(id => ({ id })) }; }
    return { body: {} };
  };
  const NATIVE = {
    captionsState: async () => ({ platform: "win32", arch: "x64", nvidia: false, brew: false, runtimes: installed ? ["cpu"] : [], models: { base: installed, small: installed, turbo: installed }, sizes: { cpu: 9e6, cuda: 7e8, arm64: 4e6, base: 6e7, small: 1.9e8, turbo: 5.7e8 }, job: st.job ?? null, engine: null, remote: null }),
    captionsInstall: async i => { st.native.push(["install", i]); st.job = { state: "done", step: "model", progress: 1 }; return { ok: true }; },
    captionsCancelInstall: async () => { },
    captionsEngineStart: async i => { st.native.push(["engine", i]); return { ok: true, gpu: false }; },
    captionsEngineStop: async () => { st.native.push(["engineStop"]); },
    captionsRemoteStart: async () => { st.native.push(["remote"]); return { ok: true }; },
    captionsRemoteStop: async () => { st.native.push(["remoteStop"]); },
    captionsPing: async () => { },
    captionsSummarize: async () => ({ error: "noOllama" }),
    captionsTranscribe: async r => { st.native.push(["tr", r]); if (st.trDelay) await sleep(st.trDelay); return { text: r.pcm ? "Ich bin es selbst." : "Wir spielen gleich die nächste Runde." }; },
  };
  globalThis.VencordNative = { pluginHelpers: { StickerCorner: NATIVE } };
  const m = await import(pathToFileURL(join(here, "out/captions.mjs")).href + "?n=" + (++n));
  m.startCaptionsFeature();
  const FD = (await import(pathToFileURL(join(here, "out/captions.mjs")).href + "?n=" + n)); // gleiche Instanz
  return { m, st };
}
// Der Fluss-Dispatcher steckt im gebündelten Modul (stubs/common.js) – über ein Ereignis erreichbar machen:
const dispatch = (m, a) => m._test.dispatch(a);
const trs = st => st.native.filter(x => x[0] === "tr").map(x => x[1]);
async function speak(st, id, ms) { st.speaking.add(id); await sleep(ms); st.speaking.delete(id); }

await t("Start: Hinweis im Call-Chat (ohne Link-Vorschau), eigenes ✅, Whisper + Ton der anderen laufen, Hinweis sichtbar", async () => {
  const { m, st } = await env();
  await m.startCaptions();
  const post = st.rest.find(r => r[0] === "post");
  assert.equal(post[1].url, "/channels/vc1/messages");
  assert.match(post[1].body.content, /Live-Untertitel.*<@me>/s); assert.match(post[1].body.content, /✅/); assert.match(post[1].body.content, /❌ beendet es für alle/);
  assert.equal(post[1].body.flags, 4);
  assert.ok(st.rest.some(r => r[0] === "put" && r[1].url === "/channels/vc1/messages/msg1/reactions/" + encodeURIComponent("✅") + "/@me"));
  assert.ok(st.native.some(x => x[0] === "engine" && x[1].model === "small" && x[1].language === "de"));
  assert.ok(st.native.some(x => x[0] === "remote"));
  assert.ok(m.captionsActive());
  await sleep(100);
  const status = findClass("cap-status")[0];
  assert.ok(status, "Statusleiste fehlt");
  assert.match(status.textContent, /1 von 3 einverstanden/); assert.match(status.textContent, /Ohne ✅ \(nicht mitgeschrieben\): A, B/);
  await m.stopCaptions("user");
});

await t("Ohne ✅ wird niemand mitgeschrieben; mit ✅ landet der Text unter der Kachel der Person und im Protokoll", async () => {
  const { m, st } = await env();
  await m.startCaptions();
  await speak(st, "a", 1200); await sleep(1200);
  assert.equal(trs(st).length, 0, "A ohne Zustimmung erkannt");
  dispatch(m, { type: "MESSAGE_REACTION_ADD", messageId: "msg1", userId: "a", emoji: { name: "✅" } });
  const t0 = Date.now();
  await speak(st, "a", 1500); await sleep(1300);
  const r = trs(st).find(x => x.fromMs != null);
  assert.ok(r, "kein Fenster für A");
  assert.ok(Math.abs(r.fromMs - (t0 - 350)) < 400 && r.toMs > r.fromMs + 1500, JSON.stringify(r));
  const s = m._test.session;
  assert.deepEqual(s.lines.map(l => [l.userId, l.text]), [["a", "Wir spielen gleich die nächste Runde."]]);
  m._test.render();
  const box = findClass("cap-box")[0];
  assert.ok(box, "kein Untertitel an der Kachel");
  assert.equal(box.textContent, "Wir spielen gleich die nächste Runde.");
  assert.equal(box.style.width, "376px"); assert.equal(box.style.left, "112px");
  await m.stopCaptions("user");
});

await t("Ohne sichtbare Kachel: Leiste unten mit Namen", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "b"] } });
  await m.startCaptions(); await sleep(50);
  await speak(st, "b", 1200); await sleep(1300);
  m._test.render();
  const bar = findClass("cap-bar")[0];
  assert.ok(bar); assert.match(bar.textContent, /B .*Wir spielen/);
  await m.stopCaptions("user");
});

await t("Eigene Stimme kommt vom eigenen Mikrofon (Ton wird mitgeschickt)", async () => {
  const { m, st } = await env();
  await m.startCaptions();
  const ring = m._test.session.mic.ring;
  const feed = setInterval(() => ring.push(Float32Array.from({ length: 1600 }, (_, i) => 0.2 * Math.sin(i / 4)), Date.now()), 100);
  await speak(st, "me", 1500); await sleep(1300);
  clearInterval(feed);
  const r = trs(st).find(x => x.pcm);
  assert.ok(r && r.pcm.length > 16000, "kein Mikrofon-Ton");
  assert.deepEqual(m._test.session.lines.map(l => l.userId), ["me"]);
  await m.stopCaptions("user");
});

await t("Spricht jemand ohne ✅ dazwischen, wird das Stück gar nicht erst erkannt", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "a"] } });
  await m.startCaptions(); await sleep(50);
  st.speaking.add("a"); await sleep(400); await speak(st, "b", 700); await sleep(400); st.speaking.delete("a");
  await sleep(1300);
  assert.equal(trs(st).filter(x => x.fromMs != null).length, 0);
  await m.stopCaptions("user");
});

await t("✅ zurückgenommen → rückwirkend aus dem Protokoll, Meldung dazu", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "a"] } });
  await m.startCaptions(); await sleep(50);
  await speak(st, "a", 1200); await sleep(1300);
  assert.equal(m._test.session.lines.length, 1);
  dispatch(m, { type: "MESSAGE_REACTION_REMOVE", messageId: "msg1", userId: "a", emoji: { name: "✅" } });
  assert.equal(m._test.session.lines.length, 0);
  assert.ok(__notes.some(x => /A hat ✅ zurückgenommen/.test(x.text)));
  await speak(st, "a", 1200); await sleep(1300);
  assert.equal(m._test.session.lines.length, 0);
  await m.stopCaptions("user");
});

await t("❌ von irgendwem beendet alles sofort, Hinweis wird als beendet markiert, kein Nachlauf", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "a"] } });
  await m.startCaptions(); await sleep(50);
  await speak(st, "a", 1200); await sleep(1300);
  st.speaking.add("a"); await sleep(600);
  const before = trs(st).length;
  dispatch(m, { type: "MESSAGE_REACTION_ADD", messageId: "msg1", userId: "b", emoji: { name: "❌" } });
  await sleep(300);
  assert.equal(m.captionsActive(), false);
  assert.equal(trs(st).length, before, "nach ❌ noch erkannt");
  assert.ok(__notes.some(x => /B hat mit ❌ widersprochen/.test(x.text)));
  const patch = st.rest.find(r => r[0] === "patch");
  assert.ok(patch && /Beendet um \d\d:\d\d/.test(patch[1].body.content));
  assert.ok(st.native.some(x => x[0] === "engineStop") && st.native.some(x => x[0] === "remoteStop"));
  assert.equal(findClass("cap-status").length, 0);
});

await t("❌ schon beim Start vorhanden (Abfrage) → beendet", async () => {
  const { m, st } = await env({ reactions: { "❌": ["b"] } });
  await m.startCaptions(); await sleep(300);
  assert.equal(m.captionsActive(), false);
});

await t("Hinweis-Nachricht gelöscht → beendet (ohne sichtbaren Hinweis kein Mitschreiben)", async () => {
  const { m } = await env();
  await m.startCaptions();
  dispatch(m, { type: "MESSAGE_DELETE", id: "msg1" });
  await sleep(100);
  assert.equal(m.captionsActive(), false);
  assert.ok(__notes.some(x => /Hinweis im Chat wurde gelöscht/.test(x.text)));
});

await t("Hinweis lässt sich nicht senden (kein Schreibrecht) → startet nicht, Whisper und Ton wieder aus", async () => {
  const { m, st } = await env({ post: async () => { throw Object.assign(new Error("403"), { status: 403 }); } });
  await m.startCaptions();
  assert.equal(m.captionsActive(), false);
  assert.ok(__notes.some(x => /Ohne sichtbaren Hinweis starten die Untertitel nicht/.test(x.text)));
  assert.ok(st.native.some(x => x[0] === "engineStop") && st.native.some(x => x[0] === "remoteStop"));
});

await t("Geheimchat-DM: Hinweis geht verschlüsselt raus; fehlt ein Schlüssel, startet nichts", async () => {
  { const { m, st } = await env({ secret: "secret" }); __voice = "dm1";
    await m.startCaptions();
    assert.match(st.rest.find(r => r[0] === "post")[1].body.content, /^SEALED:/);
    await m.stopCaptions("user");
    assert.match(st.rest.find(r => r[0] === "patch")[1].body.content, /^SEALED:.*Beendet/s); }
  { const { m, st } = await env({ secret: "block" }); __voice = "dm1";
    await m.startCaptions();
    assert.equal(m.captionsActive(), false);
    assert.equal(st.rest.filter(r => r[0] === "post").length, 0);
    assert.ok(__notes.some(x => /Geheimchat fehlt noch ein Schlüssel/.test(x.text))); }
});

await t("Call verlassen → Untertitel aus, Protokoll wird angeboten (nur Zustimmende)", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "a"] } });
  await m.startCaptions(); await sleep(50);
  await speak(st, "a", 1200); await sleep(1300);
  __voice = null; __voiceEmit();
  await sleep(300);
  assert.equal(m.captionsActive(), false);
  const ready = __notes.find(x => /Call-Protokoll bereit/.test(x.title));
  assert.ok(ready && ready.opts.action, "kein Angebot");
  assert.match(ready.text, /1 Satz von 1 Person/);
  assert.equal(m._test.last.lines.length, 1);
});

await t("Jemand verlässt den Call mitten im Satz → gilt nicht mehr als sprechend, die anderen werden weiter mitgeschrieben", async () => {
  for (const bAgreed of [false, true]) {
    const { m, st } = await env({ reactions: { "✅": bAgreed ? ["me", "a", "b"] : ["me", "a"] } });
    await m.startCaptions(); await sleep(50);
    st.speaking.add("b"); await sleep(600);
    __members.vc1 = ["me", "a"]; // b ist weg, Discords SpeakingStore führt ihn aber weiter als sprechend
    await sleep(800);
    await speak(st, "a", 1200); await sleep(1300);
    await speak(st, "a", 1200); await sleep(1300);
    const lines = m._test.session.lines;
    const who = (bAgreed ? "mit" : "ohne") + " ✅ von b: " + JSON.stringify(lines.map(l => l.userId));
    assert.equal(lines.filter(l => l.userId === "a").length, 2, who);
    if (!bAgreed) assert.equal(lines.filter(l => l.userId === "b").length, 0, who);
    assert.ok(!m._test.session.seg.speakingIds().includes("b"), "b gilt noch als sprechend");
    await m.stopCaptions("user");
  }
});

await t("Neustart während des Nachlaufs: wartet auf das alte Beenden, Whisper und Ton der neuen Runde bleiben an", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "a"] } });
  await m.startCaptions(); await sleep(50);
  st.trDelay = 1500; // das letzte Stück braucht 1,5 s → Nachlauf läuft noch, wenn neu gestartet wird
  st.speaking.add("a"); await sleep(1200);
  const stop = m.stopCaptions("user");
  await sleep(100);
  assert.equal(m.captionsActive(), false);
  const start = m.startCaptions();
  st.speaking.delete("a");
  await Promise.all([stop, start]);
  assert.ok(m.captionsActive(), "neue Runde läuft nicht");
  const ev = st.native.map(x => x[0]);
  const lastStop = Math.max(ev.lastIndexOf("engineStop"), ev.lastIndexOf("remoteStop"));
  assert.ok(lastStop < ev.lastIndexOf("engine") && lastStop < ev.lastIndexOf("remote"), "altes Beenden kam nach dem neuen Start: " + ev.join(","));
  assert.equal(m._test.last?.lines.length, 1, "Protokoll der alten Runde fehlt");
  assert.equal(m._test.session.lines.length, 0, "Stück der alten Runde in der neuen");
  await sleep(500);
  assert.ok(m.captionsActive());
  assert.equal(st.native.slice(ev.length).filter(x => /Stop$/.test(x[0])).length, 0, "neue Runde wurde gestoppt");
  st.trDelay = 0;
  await m.stopCaptions("user");
});

await t("Eigene Stimme: redet jemand ohne ✅ dazwischen (Lautsprecher), geht auch vom Mikrofon nichts an Whisper", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me"] } });
  await m.startCaptions(); await sleep(50);
  const ring = m._test.session.mic.ring;
  const feed = setInterval(() => ring.push(Float32Array.from({ length: 1600 }, (_, i) => 0.2 * Math.sin(i / 4)), Date.now()), 100);
  st.speaking.add("me"); await sleep(500); await speak(st, "b", 300); await sleep(700); st.speaking.delete("me");
  await sleep(1300);
  clearInterval(feed);
  assert.equal(trs(st).filter(x => x.pcm).length, 0, "Mikrofon-Ton mit fremder Stimme an Whisper");
  assert.equal(m._test.session.lines.length, 0);
  await m.stopCaptions("user");
});

await t("✅ nach dem Call zurückgenommen → aus dem fertigen Protokoll entfernt, Meldung dazu", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "a", "b"] } });
  await m.startCaptions(); await sleep(50);
  await speak(st, "a", 1200); await sleep(1300);
  await speak(st, "b", 1200); await sleep(1300);
  await m.stopCaptions("user");
  assert.deepEqual(m._test.last.lines.map(l => l.userId), ["a", "b"]);
  dispatch(m, { type: "MESSAGE_REACTION_REMOVE", messageId: "msg1", userId: "a", emoji: { name: "✅" } });
  assert.deepEqual(m._test.last.lines.map(l => l.userId), ["b"]);
  assert.ok(__notes.some(x => /A hat ✅ zurückgenommen/.test(x.text)));
  dispatch(m, { type: "MESSAGE_REACTION_REMOVE_ALL", messageId: "msg1" });
  assert.equal(m._test.last, null, "nach „alle ✅ entfernt“ bleibt nichts von den anderen");
});

await t("✅ im Nachlauf zurückgenommen → das letzte Stück wird nicht mehr ins Protokoll übernommen", async () => {
  const { m, st } = await env({ reactions: { "✅": ["me", "a"] } });
  await m.startCaptions(); await sleep(50);
  await speak(st, "a", 1200); await sleep(1300); // ein fertiges Stück von a
  st.trDelay = 1000;
  st.speaking.add("a"); await sleep(1200);
  const stop = m.stopCaptions("user"); // Nachlauf erkennt noch das laufende Stück (1 s)
  st.speaking.delete("a");
  await sleep(200);
  dispatch(m, { type: "MESSAGE_REACTION_REMOVE", messageId: "msg1", userId: "a", emoji: { name: "✅" } });
  await stop;
  assert.equal(m._test.last, null, "a steht noch im Protokoll: " + JSON.stringify(m._test.last?.lines));
  st.trDelay = 0;
});

await t("Whisper fehlt → erst fragen (mit Größe), geladen wird erst nach Klick auf Herunterladen", async () => {
  const { m, st } = await env({ installed: false });
  await m.startCaptions();
  assert.equal(st.native.filter(x => x[0] === "install").length, 0);
  const ask = __notes.find(x => x.opts?.action?.label === "Herunterladen");
  assert.ok(ask); assert.match(ask.text, /Whisper 9 MB \+ Sprachmodell small 190 MB/);
  ask.opts.action.run();
  await sleep(1500);
  assert.deepEqual(st.native.find(x => x[0] === "install")[1], { model: "small", gpu: true });
  assert.ok(m.captionsActive());
  await m.stopCaptions("user");
});

await t("Einstellung „Knopf aus“ beendet laufende Untertitel", async () => {
  const { m } = await env();
  await m.startCaptions();
  globalThis.__capHook(false);
  await sleep(100);
  assert.equal(m.captionsActive(), false);
});

console.log(results.join("\n"));
const bad = results.filter(r => r.startsWith("FAIL")).length;
console.log("\n" + (results.length - bad) + "/" + results.length + " bestanden");
process.exit(bad ? 1 : 0);
