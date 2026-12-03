// Gemeinsame Helfer für measure.mjs (ohne Discord)
import { spawn, execFile } from "node:child_process";

/** Pegel eines Sinus bei hz in dBFS (Spitze 1,0 = 0 dBFS), Hann-Fenster gegen Leckage benachbarter Töne */
export function goertzelDb(mono, hz, rate = 48000) {
    const w = 2 * Math.PI * hz / rate, c = 2 * Math.cos(w), N = mono.length;
    let s1 = 0, s2 = 0, wsum = 0;
    for (let i = 0; i < N; i++) { const win = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)); wsum += win; const s0 = mono[i] * win + c * s1 - s2; s2 = s1; s1 = s0; }
    const re = s1 - s2 * Math.cos(w), im = s2 * Math.sin(w);
    const amp = 2 * Math.sqrt(re * re + im * im) / Math.max(wsum, 1e-9);
    return 20 * Math.log10(Math.max(amp, 1e-12));
}

export function rmsDb(mono) {
    let s = 0; for (const v of mono) s += v * v;
    return 10 * Math.log10(Math.max(s / Math.max(mono.length, 1), 1e-24));
}

/** Startet den Helfer; liefert {proc, lines, pcm(): Float32Array der gesammelten Stereo-Daten, mark()} */
export function startHelper(exe, args, { collectFromStart = false } = {}) {
    const proc = spawn(exe, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const chunks = []; let bytes = 0; let collecting = collectFromStart;
    const lines = []; const t0 = Date.now();
    let firstByteAt = null;
    proc.stdout.on("data", b => { if (firstByteAt === null) firstByteAt = Date.now(); bytes += b.length; if (collecting) chunks.push(b); });
    let buf = "";
    proc.stderr.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { lines.push({ t: Date.now() - t0, line: buf.slice(0, i).trim() }); buf = buf.slice(i + 1); } });
    const exited = new Promise(r => proc.on("exit", (code) => r({ code, at: Date.now() })));
    return {
        proc, lines, exited,
        get bytes() { return bytes; },
        get firstByteAt() { return firstByteAt; },
        start() { chunks.length = 0; collecting = true; },
        stop() { collecting = false; const all = Buffer.concat(chunks); const n = Math.floor(all.length / 8) * 2; return new Float32Array(all.buffer.slice(all.byteOffset, all.byteOffset + n * 4)); },
        waitLine(re, ms = 8000) {
            return new Promise((res, rej) => {
                const t = setInterval(() => { const l = lines.find(x => re.test(x.line)); if (l) { clearInterval(t); clearTimeout(to); res(l); } }, 20);
                const to = setTimeout(() => { clearInterval(t); rej(new Error("keine Zeile " + re + " – stderr: " + JSON.stringify(lines))); }, ms);
            });
        },
    };
}

export function toMono(st) { const m = new Float32Array(st.length / 2); for (let i = 0; i < m.length; i++) m[i] = (st[2 * i] + st[2 * i + 1]) / 2; return m; }

/** Testton starten; Ausgabe "playing <pid> <hz>" abwarten */
export function startTone(exe, { hz, device = "default", secs = 14, ampDb = -20, sessionVolume, child, childHz }) {
    const args = ["--hz", String(hz), "--device", device, "--secs", String(secs), "--amp-db", String(ampDb)];
    if (child) args.push("--child", child, "--child-hz", String(childHz));
    if (sessionVolume !== undefined) args.push("--session-volume", String(sessionVolume));
    const proc = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let err = ""; proc.stderr.on("data", d => err += d);
    return new Promise((res, rej) => {
        let out = "";
        proc.stdout.on("data", d => { out += d; const m = /playing (\d+)/.exec(out); if (m) res({ proc, pid: Number(m[1]) }); });
        proc.on("exit", c => rej(new Error("Testton endete " + c + " " + err)));
    });
}

/** CPU-Zeit eines Prozesses in ms (asynchron, damit die Ereignisschleife den Strom weiter liest) */
export function cpuMs(pid) {
    return new Promise(res => execFile("powershell.exe", ["-NoProfile", "-Command", "(Get-Process -Id " + pid + ").TotalProcessorTime.TotalMilliseconds"], { encoding: "utf8" },
        (e, o) => res(e ? NaN : Number(String(o).trim().replace(",", ".")))));
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
