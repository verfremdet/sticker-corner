
import { pathToFileURL } from "url";
import assert from "assert/strict";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PLACEHOLDER = { default: { id: "default", name: "No Input Devices", disabled: true } };
let n = 0;
async function env({ devices = PLACEHOLDER, stored = "default", prev = "", browser = [], voice = "vc1", install } = {}) {
  const st = { td: devices, stored, subs: {}, listeners: new Set(), dispatched: [] };
  // Discords ng(): td[id] ?? td.default ?? erstes → id, sonst id selbst
  const ng = (td, id) => { const d = td[id] ?? td.default ?? Object.values(td)[0]; return d ? d.id : id; };
  globalThis.__MES = {
    getInputDevices: () => st.td, getInputDeviceId: () => ng(st.td, st.stored),
    addChangeListener: f => st.listeners.add(f), removeChangeListener: f => st.listeners.delete(f),
  };
  globalThis.__FD = {
    dispatch(a) { st.dispatched.push(a.id); if (a.type === "AUDIO_SET_INPUT_DEVICE") st.stored = ng(st.td, a.id); (st.subs[a.type] || []).forEach(f => f(a)); st.listeners.forEach(f => f()); },
    subscribe(t, f) { (st.subs[t] ??= []).push(f); }, unsubscribe(t, f) { st.subs[t] = (st.subs[t] || []).filter(x => x !== f); },
  };
  st.voice = voice;
  globalThis.__SCS = { getVoiceChannelId: () => st.voice, addChangeListener() {}, removeChangeListener() {} };
  globalThis.__SET = { voiceFx: true, vfxPreset: "deep", vfxPrevInput: prev };
  globalThis.__notes = [];
  globalThis.IS_DISCORD_DESKTOP = true;
  globalThis.VencordNative = { pluginHelpers: { StickerCorner: { vfxInstallCable: install ?? (async () => ({ ok: true })) } } };
  st.browser = browser; st.gum = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "Win32", mediaDevices: {
    enumerateDevices: async () => st.browser,
    getUserMedia: async c => { st.gum.push(c); const id = c.audio.deviceId?.exact; const d = id ? st.browser.find(x => x.deviceId === id) : st.browser.find(x => x.kind === "audioinput" && x.deviceId === "default");
      const label = id ? d.label : (d?.label ?? "").replace(/^Standard - /, ""); const tr = { label, stop() { tr.stopped = true; }, addEventListener() {} }; st.track = tr; return { getAudioTracks: () => [tr], getTracks: () => [tr] }; },
  } } });
  globalThis.AudioContext = class { constructor() { this.audioWorklet = { addModule: async () => {} }; this.destination = {}; st.ctx = this; this.log = []; }
    async setSinkId(id) { this.log.push("sink:" + id); this.sink = id; } async resume() {} async close() { this.closed = true; }
    createMediaStreamSource() { const ctx = this; return { connect() { ctx.log.push("connect-src"); } }; } };
  globalThis.AudioWorkletNode = class { constructor(ctx) { this.ctx = ctx; this.port = { postMessage() {} }; } connect() { this.ctx.log.push("connect-dest"); } disconnect() {} };
  globalThis.URL.createObjectURL = () => "blob:x";
  const m = await import(pathToFileURL(process.argv[2]).href + "?n=" + (++n));
  return { m, st, set: globalThis.__SET };
}
const dev = (id, name) => ({ id, name, disabled: false });
const REAL = { default: dev("default", "Default"), mic1: dev("mic1", "Mikrofon (Realtek USB Audio)"), cab: dev("cab", "CABLE Output (VB-Audio Virtual Cable)") };
const B = (kind, deviceId, label) => ({ kind, deviceId, label });
const BROWSER = [B("audioinput", "default", "Standard - Mikrofon (Realtek USB Audio)"), B("audioinput", "b-mic1", "Mikrofon (Realtek USB Audio)"), B("audioinput", "b-cabout", "CABLE Output (VB-Audio Virtual Cable)"),
  B("audiooutput", "default", "Standard - Lautsprecher"), B("audiooutput", "b-cabin", "CABLE Input (VB-Audio Virtual Cable)")];
const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + e.message); } }

await t("1 Absturz: Platzhalter 3 s lang → nichts zurückgestellt, vfxPrevInput bleibt; danach Geräte da → mic1", async () => {
  const { m, st, set } = await env({ stored: "cab", prev: "mic1", browser: BROWSER });
  m.startVoiceFx();
  await sleep(3200);
  assert.equal(st.dispatched.length, 0); assert.equal(set.vfxPrevInput, "mic1");
  st.td = REAL; st.listeners.forEach(f => f());
  await sleep(1300);
  assert.deepEqual(st.dispatched, ["mic1"]); assert.equal(st.stored, "mic1"); assert.equal(set.vfxPrevInput, "");
  m.stopVoiceFx();
});
await t("1b Absturz: Nutzer hat inzwischen selbst ein anderes echtes Mikro → bleibt", async () => {
  const devs = { ...REAL, mic2: dev("mic2", "Headset") };
  const { m, st, set } = await env({ devices: devs, stored: "mic2", prev: "mic1", browser: BROWSER });
  m.startVoiceFx(); await sleep(1300);
  assert.equal(st.dispatched.length, 0); assert.equal(st.stored, "mic2"); assert.equal(set.vfxPrevInput, "");
  m.stopVoiceFx();
});
await t("1c Absturz: Kabel inzwischen deinstalliert → Discord fest auf mic1 (nicht intern auf Kabel)", async () => {
  const { default: d0, mic1 } = REAL;
  const { m, st, set } = await env({ devices: { default: d0, mic1 }, stored: "cab", prev: "mic1", browser: BROWSER });
  m.startVoiceFx(); await sleep(1300);
  assert.deepEqual(st.dispatched, ["mic1"]); assert.equal(st.stored, "mic1"); assert.equal(set.vfxPrevInput, "");
  m.stopVoiceFx();
});
await t("1d Absturz: voriges = default, Windows-Standard ist Kabel → erstes echtes Mikro", async () => {
  const br = BROWSER.map(d => d.kind === "audioinput" && d.deviceId === "default" ? { ...d, label: "Standard - CABLE Output (VB-Audio Virtual Cable)" } : d);
  const { m, st } = await env({ devices: REAL, stored: "cab", prev: "default", browser: br });
  m.startVoiceFx(); await sleep(1300);
  assert.deepEqual(st.dispatched, ["mic1"]);
  m.stopVoiceFx();
});

let live;
await t("2 Ein: Paar gewählt, setSinkId vor connect, Discord aufs Kabel, Meldung nennt Mikro", async () => {
  live = await env({ devices: REAL, stored: "mic1", browser: BROWSER });
  const { m, st, set } = live;
  m.startVoiceFx();
  await m.voiceFxOn("deep");
  assert.equal(m.voiceFxActive(), "deep");
  assert.deepEqual(st.ctx.log, ["sink:b-cabin", "connect-src", "connect-dest"]);
  assert.equal(st.stored, "cab"); assert.equal(set.vfxPrevInput, "mic1");
  assert.equal(st.gum[0].audio.deviceId.exact, "b-mic1");
  const last = globalThis.__notes.at(-1); assert.match(last.text, /Mikrofon: „Mikrofon \(Realtek USB Audio\)“/);
});
await t("3 Geräteliste kurz Platzhalter während Effekt läuft → Effekt bleibt, prev bleibt", async () => {
  const { m, st, set } = live;
  st.td = PLACEHOLDER; st.listeners.forEach(f => f());
  assert.equal(m.voiceFxActive(), "deep"); assert.equal(set.vfxPrevInput, "mic1");
  st.td = REAL; st.listeners.forEach(f => f());
  assert.equal(m.voiceFxActive(), "deep"); assert.equal(st.stored, "cab");
});
await t("4 Einstellung voiceFx aus → Effekt aus, Discord zurück auf mic1", async () => {
  const { m, st, set } = live;
  set.voiceFx = false; globalThis.__vfxHook(false);
  await sleep(50);
  assert.equal(m.voiceFxActive(), null); assert.equal(st.ctx.closed, true); assert.equal(st.stored, "mic1"); assert.equal(set.vfxPrevInput, "");
  m.stopVoiceFx();
});
await t("5 Nutzer wählt in Discord ein anderes Mikro → Kette aus, Wahl bleibt", async () => {
  const devs = { ...REAL, mic2: dev("mic2", "Headset") };
  const { m, st, set } = await env({ devices: devs, stored: "mic1", browser: BROWSER });
  m.startVoiceFx(); await m.voiceFxOn("robot");
  globalThis.__FD.dispatch({ type: "AUDIO_SET_INPUT_DEVICE", id: "mic2" });
  await sleep(50);
  assert.equal(m.voiceFxActive(), null); assert.equal(st.stored, "mic2"); assert.equal(set.vfxPrevInput, "");
  m.stopVoiceFx(); await sleep(50); assert.equal(st.stored, "mic2");
});
await t("6 Mehrere Kabel (CABLE-A/B + VB-CABLE): Wiedergabe und Discord-Eingang im selben Kabel", async () => {
  const devs = { default: REAL.default, mic1: REAL.mic1, a: dev("a", "CABLE-A Output (VB-Audio Cable A)"), b: dev("b", "CABLE-B Output (VB-Audio Cable B)") };
  const br = [BROWSER[0], BROWSER[1], B("audiooutput", "o-b", "CABLE-B Input (VB-Audio Cable B)"), B("audiooutput", "o-a", "CABLE-A Input (VB-Audio Cable A)")];
  const { m, st } = await env({ devices: devs, stored: "mic1", browser: br });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  const pairOk = (st.stored === "a" && st.ctx.sink === "o-a") || (st.stored === "b" && st.ctx.sink === "o-b");
  assert.ok(pairOk, "stored=" + st.stored + " sink=" + st.ctx.sink);
  m.stopVoiceFx();
});
await t("6b BlackHole 2ch + 16ch (Mac): gleiches Kabel, 2ch bevorzugt", async () => {
  const devs = { default: REAL.default, mic1: dev("mic1", "MacBook Pro Microphone"), bh16: dev("bh16", "BlackHole 16ch"), bh2: dev("bh2", "BlackHole 2ch") };
  const br = [B("audioinput", "default", "Default - MacBook Pro Microphone (Built-in)"), B("audioinput", "m1", "MacBook Pro Microphone (Built-in)"),
    B("audiooutput", "o16", "BlackHole 16ch (Virtual)"), B("audiooutput", "o2", "BlackHole 2ch (Virtual)")];
  const { m, st } = await env({ devices: devs, stored: "mic1", browser: br });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  assert.equal(st.stored, "bh2"); assert.equal(st.ctx.sink, "o2"); assert.equal(st.gum[0].audio.deviceId.exact, "m1");
  m.stopVoiceFx();
});
await t("6c Kabel nur halb da (Discord-Eingang ohne passende Wiedergabe) → Installations-Hinweis statt Stille", async () => {
  const devs = { default: REAL.default, mic1: REAL.mic1, a: dev("a", "CABLE-A Output (VB-Audio Cable A)") };
  const br = [BROWSER[0], BROWSER[1], B("audiooutput", "o-b", "CABLE-B Input (VB-Audio Cable B)")];
  const { m, st } = await env({ devices: devs, stored: "mic1", browser: br });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  assert.equal(m.voiceFxActive(), null); assert.equal(st.stored, "mic1"); assert.match(globalThis.__notes.at(-1).title, /virtuelles Kabel/);
  m.stopVoiceFx();
});
await t("7 Windows-Standard = CABLE Output, Discord auf default → echtes Mikro, Meldung sagt es", async () => {
  const br = BROWSER.map(d => d.kind === "audioinput" && d.deviceId === "default" ? { ...d, label: "Standard - CABLE Output (VB-Audio Virtual Cable)" } : d);
  const { m, st } = await env({ devices: REAL, stored: "default", browser: br });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  assert.equal(m.voiceFxActive(), "deep"); assert.equal(st.gum[0].audio.deviceId.exact, "b-mic1");
  assert.match(globalThis.__notes.at(-1).text, /Standard-Mikrofon/);
  m.voiceFxOff(); await sleep(50); assert.equal(st.stored, "mic1", "nicht zurück auf default (= Kabel)");
  m.stopVoiceFx();
});
await t("7b Discord-Mikro nicht im Browser gefunden → Ersatz wird in der Meldung genannt", async () => {
  const devs = { ...REAL, usb: dev("usb", "Yeti Stereo Microphone") };
  const { m, st } = await env({ devices: devs, stored: "usb", browser: BROWSER });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  assert.match(globalThis.__notes.at(-1).text, /„Yeti Stereo Microphone“ war nicht zu finden/);
  m.stopVoiceFx();
});
await t("7c Nur Kabel als Mikrofon → klare Meldung, nichts umgestellt", async () => {
  const br = [B("audioinput", "default", "Standard - CABLE Output (VB-Audio Virtual Cable)"), B("audioinput", "b-cabout", "CABLE Output (VB-Audio Virtual Cable)"), B("audiooutput", "b-cabin", "CABLE Input (VB-Audio Virtual Cable)")];
  const { m, st } = await env({ devices: { default: REAL.default, cab: REAL.cab }, stored: "default", browser: br });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  assert.equal(m.voiceFxActive(), null); assert.equal(st.dispatched.length, 0); assert.match(globalThis.__notes.at(-1).text, /Außer dem virtuellen Kabel/);
  m.stopVoiceFx();
});
await t("8 Ein während Platzhalter → Hinweis, kein Install-Angebot", async () => {
  const { m } = await env({ browser: BROWSER });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  assert.match(globalThis.__notes.at(-1).text, /lädt die Audiogeräte/);
  m.stopVoiceFx();
});
await t("9 Setup ohne Install Driver → Fehlermeldung mit Nochmal-Knopf, kein 'ist installiert'", async () => {
  const { m } = await env({ devices: { default: REAL.default, mic1: REAL.mic1 }, stored: "mic1", browser: BROWSER.slice(0, 2), install: async () => ({ ok: false, error: "notInstalled" }) });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  const ask = globalThis.__notes.at(-1); assert.ok(ask.opts.action);
  await ask.opts.action.run();
  const r = globalThis.__notes.at(-1);
  assert.equal(r.tone, "error"); assert.match(r.text, /ohne VB-CABLE zu installieren/); assert.ok(r.opts.action, "Nochmal-Knopf");
  m.stopVoiceFx();
});
await t("10 Kabel verschwindet bei laufendem Effekt → aus, Discord fest zurück auf mic1", async () => {
  const { m, st, set } = await env({ devices: REAL, stored: "mic1", browser: BROWSER });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  st.td = { default: REAL.default, mic1: REAL.mic1 }; st.listeners.forEach(f => f());
  await sleep(50);
  assert.equal(m.voiceFxActive(), null); assert.equal(st.stored, "mic1"); assert.equal(set.vfxPrevInput, "");
  m.stopVoiceFx();
});
await t("11 Call verlassen → aus, zurück", async () => {
  const { m, st } = await env({ devices: REAL, stored: "mic1", browser: BROWSER });
  m.startVoiceFx(); await m.voiceFxOn("deep");
  st.voice = null; st.listeners.forEach(f => f()); await sleep(50);
  assert.equal(m.voiceFxActive(), null); assert.equal(st.stored, "mic1");
  m.stopVoiceFx();
});
console.log(results.join("\n"));
process.exit(results.some(r => r.startsWith("FAIL")) ? 1 : 0);
