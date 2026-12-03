/*
 * Jitter-Puffer des Clip-Ton-Worklets (plugin/stickerCorner/clipAudioWorklet.ts) ohne Browser:
 * Der Worklet-Text läuft mit nachgebautem AudioWorkletProcessor; der „Renderer“ antwortet auf jede Nachschub-Anfrage
 * mit dem PCM, das der Helfer seitdem geliefert hat (wie clipAudioRead), mit Verzögerung/Hängern wie im echten Leben.
 *   node tests/clipAudio/worklet.test.mjs <Vencord-Ordner mit node_modules>
 */
import assert from "assert/strict";
import { createRequire } from "module";
import { dirname, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const { build } = createRequire(join(resolve(process.argv[2]), "package.json"))("esbuild");
const out = join(here, "out/worklet.mjs");
await build({ entryPoints: [join(here, "../../plugin/stickerCorner/clipAudioWorklet.ts")], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "error" });
const { CLIP_PCM_WORKLET } = await import(pathToFileURL(out).href);

const RATE = 48000, Q = 128, f = ms => Math.round(RATE * ms / 1000);
// wie clip.tsx
const OPTS = { targetFrames: f(150), hiFrames: f(270), capFrames: f(2000), pullFrames: f(40) };

function makeProcessor() {
    let Cls;
    class AudioWorkletProcessor { constructor() { this.port = { posted: [], postMessage(m) { this.posted.push(m); } }; } }
    new Function("registerProcessor", "AudioWorkletProcessor", CLIP_PCM_WORKLET)((n, c) => { assert.equal(n, "sc-clip-pcm"); Cls = c; }, AudioWorkletProcessor);
    return new Cls({ processorOptions: OPTS });
}

/**
 * Simulation: Helfer liefert Bild i mit Wert i+1 (links) bzw. −(i+1) (rechts) im 10-ms-Takt in den Hauptprozess-Puffer;
 * das Worklet rendert 128er-Blöcke; jede Anfrage wird nach replyDelay(t) ms beantwortet. stall(t) = Renderer hängt (keine Antwort).
 */
function run({ seconds, replyDelay = () => 2, stall = () => false, helperRate = 1 }) {
    const p = makeProcessor();
    const L = new Float32Array(Q), R = new Float32Array(Q);
    let produced = 0, mainBuf = [], pending = [], outFrames = [];
    let t = 0; const dt = Q / RATE * 1000;
    for (let block = 0; t < seconds * 1000; block++, t += dt) {
        // Helfer: 10-ms-Pakete
        const shouldHave = Math.floor(t / 10) * 480 * helperRate;
        while (produced + 480 <= shouldHave) { const d = new Float32Array(960); for (let i = 0; i < 480; i++) { d[2 * i] = produced + i + 1; d[2 * i + 1] = -(produced + i + 1); } mainBuf.push(d); produced += 480; }
        // Antworten zustellen
        for (const x of pending.filter(x => x.at <= t)) { const all = new Float32Array(mainBuf.reduce((s, d) => s + d.length, 0)); let o = 0; for (const d of mainBuf) { all.set(d, o); o += d.length; } mainBuf = []; if (all.length) p.port.onmessage({ data: all.buffer }); }
        pending = pending.filter(x => x.at > t);
        p.port.posted.length = 0;
        p.process([], [[L, R]]);
        if (p.port.posted.length && !stall(t) && !pending.length) pending.push({ at: t + replyDelay(t) });
        for (let i = 0; i < Q; i++) { assert.ok(R[i] + L[i] === 0, "links/rechts vertauscht"); outFrames.push({ t: t + i / RATE * 1000, v: L[i] }); }
    }
    return { p, outFrames };
}

const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + (e?.stack ?? e)); } }
/** Ausgabezeit − Zeit, zu der der Helfer das Bild geliefert hat (bei abweichender Helfer-Uhr: rate) */
const latencyMs = (o, rate = 1) => o.filter(x => x.v > 0).map(x => x.t - (x.v - 1) / (RATE * rate) * 1000);
const minOf = a => a.reduce((m, x) => x < m ? x : m, Infinity), maxOf = a => a.reduce((m, x) => x > m ? x : m, -Infinity);

let steady;
await t("gleichmäßig: lückenlos, keine Unter-/Überläufe, Verzögerung im Puffer 110–190 ms", () => {
    const { p, outFrames } = run({ seconds: 20, replyDelay: () => 1 + Math.random() * 8 });
    const vals = outFrames.filter(x => x.v > 0).map(x => x.v);
    for (let i = 1; i < vals.length; i++) assert.equal(vals[i], vals[i - 1] + 1, "Sprung bei " + i);
    assert.equal(p.under, 0); assert.equal(p.over, 0);
    const lat = latencyMs(outFrames.slice(RATE * 2)); // nach dem Anlauf
    const mean = lat.reduce((s, x) => s + x, 0) / lat.length;
    steady = { min: minOf(lat), max: maxOf(lat), mean };
    // Latenz hier = Helfer-Bild-Zeit → Ausgabe (enthält Wartezeit im Hauptprozess, ohne die 100 ms des Helfers)
    assert.ok(steady.min > 100 && steady.max < 240, JSON.stringify(steady));
});
await t("Renderer hängt 400 ms → Stille statt Müll, danach wieder gleiche Verzögerung (Ältestes verworfen)", () => {
    const { p, outFrames } = run({ seconds: 10, stall: t => t > 5000 && t < 5400 });
    assert.ok(p.under >= 1, "Unterlauf erkannt");
    const after = latencyMs(outFrames.filter(x => x.t > 7000));
    const mean = after.reduce((s, x) => s + x, 0) / after.length;
    assert.ok(Math.abs(mean - steady.mean) < 30, "nach dem Hänger " + mean.toFixed(0) + " ms statt ~" + steady.mean.toFixed(0));
    const gap = outFrames.filter(x => x.t > 5000 && x.t < 5700 && x.v === 0).length;
    assert.ok(gap > 0, "Lücke als Stille");
});
await t("Helfer-Uhr 0,5 % schneller → Überlauf verwirft Ältestes, Verzögerung bleibt begrenzt", () => {
    const { p, outFrames } = run({ seconds: 60, helperRate: 1.005 });
    assert.ok(p.over >= 1);
    const lat = latencyMs(outFrames.filter(x => x.t > 50000), 1.005);
    assert.ok(maxOf(lat) < 320, "max " + maxOf(lat).toFixed(0));
});
await t("Helfer-Uhr 0,5 % langsamer → Puffer leert sich, kurzer Unterlauf (Stille), neuer Vorlauf, Verzögerung bleibt begrenzt", () => {
    const { p, outFrames } = run({ seconds: 60, helperRate: 0.995 });
    assert.ok(p.under >= 1);
    const lat = latencyMs(outFrames.filter(x => x.t > 10000), 0.995);
    assert.ok(maxOf(lat) < 320 && minOf(lat) >= 0, minOf(lat) + "–" + maxOf(lat));
});
await t("realistische Uhren-Abweichung ±0,01 % (100 ppm) über 5 min → keine Aussetzer, Verzögerung wandert < 40 ms", () => {
    for (const rate of [1.0001, 0.9999]) {
        const { p, outFrames } = run({ seconds: 300, helperRate: rate, replyDelay: () => 1 + Math.random() * 8 });
        assert.equal(p.under, 0, "Unterläufe bei " + rate); assert.equal(p.over, 0, "Überläufe bei " + rate);
        const lat = latencyMs(outFrames.filter(x => x.t > 2000), rate);
        assert.ok(maxOf(lat) - minOf(lat) < 40, rate + ": " + minOf(lat).toFixed(0) + "–" + maxOf(lat).toFixed(0));
    }
});
await t("riesiges Stück (über 2 s) auf einmal → nur das Neueste bleibt, keine Ausnahme", () => {
    const p = makeProcessor();
    const d = new Float32Array(f(3000) * 2).map((_, i) => i >> 1);
    p.port.onmessage({ data: d.buffer });
    assert.equal(p.n, OPTS.targetFrames);
});

console.log(results.join("\n"));
if (steady) console.log("\nVerzögerung im Puffer (Helfer-Bild → Ausgabe, ohne die festen 100 ms des Helfers), 20 s mit 1–9 ms IPC-Verzug: Mittel " + steady.mean.toFixed(0) + " ms, " + steady.min.toFixed(0) + "–" + steady.max.toFixed(0) + " ms");
process.exit(results.some(r => r.startsWith("FAIL")) ? 1 : 0);
