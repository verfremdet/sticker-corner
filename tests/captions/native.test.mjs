// Hauptprozess der Live-Untertitel: Erkennen über whisper-server (nachgebaut), Ton-Puffer der anderen, Ollama (nachgebaut),
// echtes Herunterladen + Prüfsumme + Entpacken (GitHub/Hugging Face).
// Optional mit echtem Whisper: CAPTIONS_REAL_WHISPER=1 (startet whisper-server.exe), mit echtem Ton-Helfer: CAPTIONS_HELPER=1
import assert from "assert/strict";
import { createServer } from "http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "vos-cap-test-"));
process.env.LOCALAPPDATA = home; // alles in einen Wegwerf-Ordner
const N = await import(pathToFileURL(join(here, "out/native.mjs")).href);
const C = await import(pathToFileURL(join(here, "out/core.mjs")).href);
const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + (e?.stack ?? e).toString().split("\n").slice(0, 3).join(" | ")); } }
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** einfacher multipart/form-data-Leser */
function parseMultipart(buf, ctype) {
  const boundary = "--" + /boundary=(.+)$/.exec(ctype)[1];
  const out = {}; let pos = buf.indexOf(boundary);
  while (pos >= 0) {
    const next = buf.indexOf(boundary, pos + boundary.length);
    if (next < 0) break;
    const part = buf.subarray(pos + boundary.length + 2, next - 2);
    const he = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, he).toString();
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (name) out[name] = /filename=/.test(head) ? part.subarray(he + 4) : part.subarray(he + 4).toString();
    pos = next;
  }
  return out;
}

// nachgebauter whisper-server (Vertrag aus examples/server/server.cpp: POST /inference, multipart, response_format=json → {"text": …})
const seen = []; let active = 0, maxActive = 0;
const fake = createServer((req, res) => {
  const chunks = [];
  req.on("data", c => chunks.push(c));
  req.on("end", async () => {
    if (req.url === "/health") { res.end('{"status":"ok"}'); return; }
    active++; maxActive = Math.max(maxActive, active);
    const f = parseMultipart(Buffer.concat(chunks), req.headers["content-type"]);
    seen.push(f);
    await sleep(80);
    active--;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ text: " Hallo Welt, Stück " + seen.length + "\n" }));
  });
});
await new Promise(r => fake.listen(0, "127.0.0.1", r));
const port = fake.address().port;
const wavInfo = w => { const v = new DataView(w.buffer, w.byteOffset, w.byteLength); return { rate: v.getUint32(24, true), ch: v.getUint16(22, true), bits: v.getUint16(34, true), samples: v.getUint32(40, true) / 2 }; };

await t("whisper-server und whisper-cli bekommen nur Schalter, die b5907 kennt (unbekannter Schalter = Server beendet sich sofort)", () => {
  const F = JSON.parse(readFileSync(join(here, "whisper-b5907-flags.json"), "utf8"));
  const flags = a => a.filter(v => /^-{1,2}[a-z]/i.test(v));
  for (const rt of ["cpu", "cuda", "arm64"]) for (const lang of ["de", "en", "auto", "xx"]) {
    const a = N.serverArgs(rt, "small", lang, 1234);
    for (const x of flags(a)) assert.ok(F.server.includes(x), "whisper-server kennt " + x + " nicht");
    assert.ok(!a.includes("-nc") && !a.includes("--no-context"));
    assert.equal(a.includes("-ng"), rt !== "cuda");
  }
  for (const x of flags(N.cliArgs("small", "/tmp/a.wav", "de"))) assert.ok(F.cli.includes(x), "whisper-cli kennt " + x + " nicht");
});

await t("Erkennen ohne laufendes Whisper → noEngine, mit Ton", async () => {
  const pcm = Float32Array.from({ length: 16000 }, (_, i) => 0.1 * Math.sin(i / 3));
  assert.deepEqual(await N.captionsTranscribe(null, { pcm }), { error: "noEngine" });
});

N._test.setEngine({ kind: "server", port, proc: { kill() { } }, runtime: "cpu", model: "small", lang: "de" });
// Puffer der anderen: 10 s Ton (−20 dBFS-Sinus), Probe 0 bei t=100_000 ms
const ring = new C.PcmRing(90);
const tone = Float32Array.from({ length: 160000 }, (_, i) => 0.14 * Math.sin(2 * Math.PI * 220 * i / 16000));
for (let k = 0; k < 100; k++) ring.push(tone.subarray(k * 1600, (k + 1) * 1600), 100_000 + (k + 1) * 100);
N._test.setRemote(ring);

await t("Zeitfenster aus dem Puffer der anderen → WAV 16 kHz mono 16 bit mit genau der Fensterlänge an /inference", async () => {
  const r = await N.captionsTranscribe(null, { fromMs: 102_000, toMs: 105_500, language: "de" });
  assert.equal(r.text, "Hallo Welt, Stück 1");
  const f = seen[0];
  assert.deepEqual(wavInfo(f.file), { rate: 16000, ch: 1, bits: 16, samples: 56000 });
  assert.equal(f.language, "de"); assert.equal(f.response_format, "json"); assert.equal(f.no_timestamps, "true"); assert.equal(f.temperature, "0.0");
});
await t("Stille wird gar nicht erst an Whisper geschickt (keine erfundenen Sätze)", async () => {
  const before = seen.length;
  const r = await N.captionsTranscribe(null, { pcm: new Float32Array(32000) });
  assert.deepEqual(r, { skipped: "silent" });
  assert.equal(seen.length, before);
});
await t("Fenster außerhalb des Puffers → noAudio", async () => {
  assert.deepEqual(await N.captionsTranscribe(null, { fromMs: 1000, toMs: 3000 }), { skipped: "noAudio" });
});
await t("mehrere Anfragen gleichzeitig → Whisper bekommt sie nacheinander", async () => {
  maxActive = 0;
  const rs = await Promise.all([0, 1, 2, 3].map(k => N.captionsTranscribe(null, { fromMs: 101_000 + k * 1000, toMs: 102_000 + k * 1000 })));
  assert.ok(rs.every(r => r.text?.startsWith("Hallo Welt")));
  assert.equal(maxActive, 1);
});
await t("leise Stimme wird vor Whisper auf feste Lautheit gebracht", async () => {
  const quiet = Float32Array.from({ length: 16000 }, (_, i) => 0.05 * Math.sin(i / 5));
  await N.captionsTranscribe(null, { pcm: quiet });
  const w = seen[seen.length - 1].file, v = new DataView(w.buffer, w.byteOffset, w.byteLength);
  let peak = 0; for (let i = 0; i < 16000; i++) peak = Math.max(peak, Math.abs(v.getInt16(44 + 2 * i, true)));
  assert.ok(peak > 0.85 * 32767, "Spitze " + peak);
});
N._test.setEngine(null);

// nachgebautes Ollama
let chatBody = null;
const ol = createServer((req, res) => {
  const chunks = []; req.on("data", c => chunks.push(c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/tags") { res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }, { name: "llama3.2:3b" }, { name: "qwen2.5:7b" }] })); return; }
    chatBody = JSON.parse(Buffer.concat(chunks).toString());
    res.end(JSON.stringify({ message: { role: "assistant", content: "<think>überlegen</think>\n- Turnier am Samstag\n- Noah mietet den Server" } }));
  });
});
await new Promise(r => ol.listen(0, "127.0.0.1", r));
await t("Zusammenfassung: Ollama lokal, Sprachmodell statt Einbettungsmodell, deutsche Anweisung, <think> entfernt", async () => {
  N._test.setOllama("http://127.0.0.1:" + ol.address().port);
  const r = await N.captionsSummarize(null, { transcript: "[20:01] Noah: Turnier am Samstag", lang: "de" });
  assert.equal(r.model, "qwen2.5:7b");
  assert.equal(r.text, "- Turnier am Samstag\n- Noah mietet den Server");
  assert.equal(chatBody.stream, false);
  assert.match(chatBody.messages[0].content, /Deutsch/);
  assert.equal(chatBody.messages[1].content, "[20:01] Noah: Turnier am Samstag");
});
await t("Zusammenfassung: Ollama-Cloud-Modelle werden nie genommen (Protokoll ginge an ollama.com)", async () => {
  const tags = { models: [
    { name: "qwen3-coder:480b-cloud", remote_host: "https://ollama.com:443", remote_model: "qwen3-coder:480b" },
    { name: "gpt-oss:120b-cloud" }, { name: "deepseek-v3.1:671b-cloud" }, { name: "kimi-k2:cloud" },
    { name: "llama3.3:70b", remote_model: "llama3.3:70b", remote_host: "https://ollama.com:443" },
    { name: "gemma3:4b" },
  ] };
  let chat = 0;
  const srv = createServer((req, res) => {
    const chunks = []; req.on("data", c => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") { res.end(JSON.stringify(srv.tags)); return; }
      chat++; chatBody = JSON.parse(Buffer.concat(chunks).toString());
      res.end(JSON.stringify({ message: { content: "- ok" } }));
    });
  });
  srv.tags = tags;
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  N._test.setOllama("http://127.0.0.1:" + srv.address().port);
  const r = await N.captionsSummarize(null, { transcript: "x", lang: "de" });
  assert.equal(r.model, "gemma3:4b"); assert.equal(chatBody.model, "gemma3:4b");
  // nur Cloud-Modelle → wie ohne Ollama, nichts wird gesendet
  srv.tags = { models: tags.models.slice(0, 5) };
  const before = chat;
  assert.deepEqual(await N.captionsSummarize(null, { transcript: "x", lang: "de" }), { error: "noOllama" });
  assert.equal(chat, before, "an ein Cloud-Modell gesendet");
  assert.equal(N.isLocalModel({ name: "qwen2.5:7b" }), true);
  assert.equal(N.isLocalModel({ name: "cloud-helper:7b" }), true, "„cloud“ im Namen allein ist kein Cloud-Modell");
  srv.close();
});

await t("Zusammenfassung ohne Ollama → noOllama (Renderer macht dann Kernsätze)", async () => {
  N._test.setOllama("http://127.0.0.1:9");
  assert.deepEqual(await N.captionsSummarize(null, { transcript: "x", lang: "en" }), { error: "noOllama" });
});

await t("Prüfsumme falsch → Datei wird gelöscht, nichts bleibt liegen", async () => {
  const dest = join(home, "x", "f.bin");
  await assert.rejects(N._test.download("https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/README.md", dest, "0".repeat(64), 1000, () => { }, new AbortController().signal), /hash/);
  assert.equal(existsSync(dest), false); assert.equal(existsSync(dest + ".part"), false);
});

await t("Installation echt: Whisper (CPU, GitHub) + Modell base (Hugging Face) laden, SHA-256 prüfen, entpacken", async () => {
  const st0 = await N.captionsState();
  assert.deepEqual(st0.runtimes, []); assert.equal(st0.models.base, false);
  assert.deepEqual(N.captionsInstall(null, { model: "base", gpu: false }), { ok: true });
  assert.equal(N.captionsInstall(null, { model: "base", gpu: false }).error, "busy");
  let st, seenProgress = new Set();
  for (let i = 0; i < 600; i++) { await sleep(500); st = await N.captionsState(); seenProgress.add(st.job.step); if (st.job.state !== "running") break; }
  assert.equal(st.job.state, "done", JSON.stringify(st.job));
  assert.ok(st.runtimes.includes("cpu")); assert.equal(st.models.base, true);
  assert.ok(seenProgress.has("model"));
  assert.ok(existsSync(join(N._test.runtimeDir("cpu"), "Release", "whisper-server.exe")));
  assert.equal(existsSync(join(home, "VosStickerCorner", "whisper", "dl", "whisper-bin-x64.zip")), false, "ZIP aufgeräumt");
});
await t("Start ohne Modell → noModel, unbekanntes Modell → noModel", async () => {
  assert.deepEqual(await N.captionsEngineStart(null, { model: "turbo", language: "de", gpu: false }), { ok: false, error: "noModel" });
  assert.deepEqual(await N.captionsEngineStart(null, { model: "huge", language: "de", gpu: false }), { ok: false, error: "noModel" });
});

if (process.env.CAPTIONS_REAL_WHISPER === "1") {
  await t("ECHT: whisper-server.exe lehnt keinen unserer Schalter ab (--help-Lauf mit unseren Argumenten)", async () => {
    const { spawnSync } = await import("child_process");
    const exe = await N._test.serverExe("cpu");
    assert.ok(exe, "whisper-server.exe fehlt");
    // Mit unseren Argumenten + --help: kennt der Server einen Schalter nicht, steht „unknown argument“ in der Ausgabe
    const r = spawnSync(exe, [...N.serverArgs("cpu", "base", "de", 1), "--help"], { encoding: "utf8", timeout: 20000, windowsHide: true });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    assert.ok(!/unknown argument/i.test(out), out.split("\n").find(l => /unknown argument/i.test(l)));
    assert.match(out, /--no-speech-thold/);
  });
  await t("ECHT: whisper-server starten (base) und ein Stück erkennen", async () => {
    const r = await N.captionsEngineStart(null, { model: "base", language: "en", gpu: false });
    assert.equal(r.ok, true, JSON.stringify(r));
    const wav = readFileSync(process.env.CAPTIONS_WAV); // 16 kHz mono 16 bit
    const pcm = new Float32Array((wav.length - 44) / 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = wav.readInt16LE(44 + 2 * i) / 32768;
    const res = await N.captionsTranscribe(null, { pcm, language: "en" });
    console.log("Whisper sagt:", JSON.stringify(res));
    assert.ok(res.text && res.text.length > 3);
    await N.captionsEngineStop();
  });
}
if (process.env.CAPTIONS_HELPER === "1") {
  await t("ECHT: Ton-Helfer startet, liefert durchgehend Ton in den Puffer", async () => {
    const r = await N.captionsRemoteStart();
    assert.deepEqual(r, { ok: true });
    await sleep(1500);
    const st = await N.captionsState();
    assert.ok(st.remote.ready);
    assert.ok(Math.abs(st.remote.bufferedMs - Date.now()) < 600, "Puffer-Ende " + (Date.now() - st.remote.bufferedMs) + " ms hinter der Uhr");
    N.captionsRemoteStop();
  });
}

fake.close(); ol.close();
console.log(results.join("\n"));
const bad = results.filter(r => r.startsWith("FAIL")).length;
console.log("\n" + (results.length - bad) + "/" + results.length + " bestanden");
try { rmSync(home, { recursive: true, force: true }); } catch { }
process.exit(bad ? 1 : 0);
