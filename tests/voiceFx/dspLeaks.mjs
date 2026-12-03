/*
 * Lecktest Stimmverzerrer-Klang: Kein Korn darf in Samples schreiben, die schon ausgegeben sind. Sonst landet es im
 * Ringpuffer (OUT_SIZE 16384) und kommt ~341 ms später als Geister-Klick wieder heraus.
 * Misst von außen: voiceFxDsp.js wird als Text geladen, die Schreibzeile in placeGrain bekommt einen Zähler, und vor jedem
 * Block steht die Grenze = bisher eingespeiste Samples − Latenz (alles davor ist schon ausgegeben).
 *   node tests/voiceFx/dspLeaks.mjs [voiceFxDsp.js] [weitere Eingänge als .raw, float32 mono 48 kHz …]
 * Ohne Eingänge: künstliche Sprache (stimmlos → stimmhaft an jedem Silbenanfang, Männer- und Frauenlage).
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const dspPath = process.argv[2] ?? join(here, "../../plugin/stickerCorner/voiceFxDsp.js");
const LINE = "outAcc[t & OUT_MASK] += w * read(cIn + x * step);";
const src = readFileSync(dspPath, "utf8");
if (!src.includes(LINE)) { console.error("Schreibzeile in placeGrain nicht gefunden – Test anpassen"); process.exit(2); }
const inst = src.replace(LINE, "if (t < globalThis.__vfxFloor) globalThis.__vfxLeak(t); " + LINE);
const { createVoiceFx } = await import("data:text/javascript;base64," + Buffer.from(inst).toString("base64"));

const SR = 48000;
/** Künstliche Sprache: je Silbe Zischlaut (Rauschen), dann Stimme (Pulsfolge durch zwei Formanten), dann kurze Pause */
function synthSpeech(seconds, f0lo, f0hi, seed) {
    let s = seed >>> 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
    const out = new Float32Array(Math.round(seconds * SR));
    const res = (f, bw) => { const r = Math.exp(-Math.PI * bw / SR), c = 2 * r * Math.cos(2 * Math.PI * f / SR); let y1 = 0, y2 = 0; return x => { const y = x + c * y1 - r * r * y2; y2 = y1; y1 = y; return y * (1 - r); }; };
    let i = 0, syl = 0;
    while (i < out.length) {
        const unv = Math.round(SR * (0.03 + 0.05 * ((syl * 7) % 5) / 4));
        for (let k = 0; k < unv && i < out.length; k++, i++) out[i] = 0.08 * rnd();
        const vl = Math.round(SR * (0.12 + 0.1 * ((syl * 3) % 4) / 3));
        const fa = f0lo + (f0hi - f0lo) * (((syl * 5) % 7) / 6), fb = f0lo + (f0hi - f0lo) * (((syl * 2 + 3) % 7) / 6);
        const F1 = res(500 + 300 * ((syl % 3) / 2), 90), F2 = res(1200 + 900 * (((syl + 1) % 3) / 2), 120);
        let ph = 0;
        for (let k = 0; k < vl && i < out.length; k++, i++) {
            const f0 = fa + (fb - fa) * k / vl;
            ph += f0 / SR;
            const pulse = ph >= 1 ? (ph -= 1, 1) : 0;
            const env = Math.min(1, k / 480, (vl - k) / 480);
            out[i] = env * 6 * (F1(pulse) + 0.5 * F2(pulse)) + 0.003 * rnd();
        }
        const gap = Math.round(SR * 0.04 * (syl % 3));
        for (let k = 0; k < gap && i < out.length; k++, i++) out[i] = 0.002 * rnd();
        syl++;
    }
    return out;
}

function run(input, preset) {
    const fx = createVoiceFx(SR);
    fx.setPreset(preset);
    const D = fx.latencySamples;
    let leaks = 0, events = 0, lastEv = -1e9, maxDepth = 0;
    globalThis.__vfxLeak = t => { leaks++; const depth = globalThis.__vfxFloor - t; if (depth > maxDepth) maxDepth = depth; if (globalThis.__vfxFloor !== lastEv) { events++; lastEv = globalThis.__vfxFloor; } };
    const out = new Float32Array(128);
    for (let i = 0; i + 128 <= input.length; i += 128) {
        globalThis.__vfxFloor = i - D;
        fx.process(input.subarray(i, i + 128), out);
    }
    return { leaks, events, maxDepth };
}

const inputs = [
    ["künstlich Männerlage 95–160 Hz", synthSpeech(6, 95, 160, 1)],
    ["künstlich Frauenlage 200–480 Hz", synthSpeech(6, 200, 480, 2)],
];
for (const p of process.argv.slice(3)) { const b = readFileSync(p); inputs.push([p, new Float32Array(b.buffer, b.byteOffset, b.length >> 2)]); }
let total = 0;
for (const [name, input] of inputs) for (const preset of ["deep", "high", "robot"]) {
    const r = run(input, preset);
    total += r.events;
    console.log((r.events ? "FAIL " : "OK   ") + preset.padEnd(6) + name + ": " + r.events + " Lecks (" + r.leaks + " Samples, bis " + r.maxDepth + " Samples zurück)");
}
console.log(total ? "FAIL – " + total + " Lecks" : "OK – 0 Lecks");
process.exit(total ? 1 : 0);
