// Messung für vos-clip-audio.exe – ohne Discord.
// Aufruf (vorher einmal bauen: node tools/clipAudio/build.mjs):
//   node tests/clipAudio/measure.mjs [--device <Geräte-ID>] [--helper <exe>]
// Spielt Testtöne über clip-test-tone.exe (nur Messwerkzeug, wird nicht ausgeliefert):
//   A = 440 Hz auf einem NICHT-Standard-Ausgabegerät (bevorzugt „Steam Streaming Speakers“, hört niemand),
//   B = 1000 Hz aus einer Kopie des Testtons namens spotify.exe (Temp-Ordner).
// Gerätelautstärken bleiben unberührt. Discord des Nutzers wird in allen Fällen per --exclude-exe ausgelassen
// (sonst läge sein Call-Ton im Messpuffer); PCM wird nur im Speicher ausgewertet, nie gespeichert.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startHelper, startTone, toMono, goertzelDb, rmsDb, cpuMs, sleep } from "./lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const helper = arg("--helper") ?? join(root, "tools/clipAudio/bin/vos-clip-audio.exe");
const tone = [join(root, "tools/clipAudio/target/x86_64-pc-windows-msvc/release/clip-test-tone.exe"), join(root, "tools/clipAudio/target/release/clip-test-tone.exe")].find(f => existsSync(f)) ?? "clip-test-tone.exe fehlt";
for (const f of [helper, tone]) if (!existsSync(f)) { console.error("fehlt: " + f + " (erst node tools/clipAudio/build.mjs)"); process.exit(1); }

// Geräte: Standard ermitteln, ein anderes aktives Ausgabegerät wählen
const devices = execFileSync(tone, ["--list"], { encoding: "utf8" }).trim().split(/\r?\n/).map(l => JSON.parse(l));
const def = devices.find(d => d.default);
const others = devices.filter(d => !d.default);
const pick = arg("--device") ? devices.find(d => d.id === arg("--device"))
    : others.find(d => /steam streaming/i.test(d.name)) ?? others.find(d => !/cable|voicemeeter/i.test(d.name)) ?? others[0];
if (!pick || pick.default) { console.error("kein Nicht-Standard-Ausgabegerät gefunden"); process.exit(1); }
console.log("Standardgerät: " + def?.name + "\nTon A geht auf: " + pick.name + "\n");

const tmp = join(tmpdir(), "vos-clip-measure"); mkdirSync(tmp, { recursive: true });
const fakeSpotify = join(tmp, "spotify.exe"); copyFileSync(tone, fakeSpotify);

const HZ_A = 440, HZ_B = 1000, AMP = -20, WIN_MS = 5000;

/** Dummy-Prozess (Pflicht-Baum); startet auf Wunsch Ton A als eigenes Kind */
function startDummy(childTone) {
    const code = childTone
        ? "const c=require('child_process').spawn(process.argv[1],process.argv.slice(2),{stdio:['ignore','pipe','inherit']});c.stdout.pipe(process.stdout);c.on('exit',()=>process.exit());setInterval(()=>{},1e6);"
        : "process.stdout.write('dummy '+process.pid+'\\n');setInterval(()=>{},1e6);";
    const args = ["-e", code];
    if (childTone) args.push(tone, "--hz", String(HZ_A), "--device", pick.id, "--secs", "14", "--amp-db", String(AMP));
    const p = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    return new Promise(res => { let o = ""; p.stdout.on("data", d => { o += d; const m = /(playing|dummy) (\d+)/.exec(o); if (m) res({ proc: p, childPid: Number(m[2]) }); }); });
}

async function runCase(c) {
    const kids = [];
    const dummy = await startDummy(c.aInTree); kids.push(dummy.proc);
    let a = null, b = null;
    if (c.a && !c.aInTree) { a = await startTone(tone, { hz: HZ_A, device: pick.id, ampDb: AMP, secs: c.aSecs ?? 14, ...(c.bChildOfA ? { child: fakeSpotify, childHz: HZ_B } : {}) }); kids.push(a.proc); }
    if (c.aInTree) a = { pid: dummy.childPid };
    if (c.b) { b = await startTone(fakeSpotify, { hz: HZ_B, device: pick.id, ampDb: AMP }); kids.push(b.proc); }
    await sleep(400);
    const args = ["--include-tree", String(dummy.proc.pid), "--others", c.others ? "on" : "off", "--exclude-exe", c.exclude];
    const h = startHelper(helper, args);
    const t0 = Date.now();
    await h.waitLine(/^ready/);
    const readyMs = Date.now() - t0;
    await sleep(c.settleMs ?? 2600); // spätestens ein Abtast-Durchgang (2 s) später sind alle Quellen drin
    const cpu0p = cpuMs(h.proc.pid), w0 = Date.now(), bytes0 = h.bytes;
    h.start(); await sleep(WIN_MS); const st = h.stop();
    const w1 = Date.now(), bytes1 = h.bytes, cpu1p = cpuMs(h.proc.pid);
    const [cpu0, cpu1] = await Promise.all([cpu0p, cpu1p]);
    if (c.waitAfterMs) await sleep(c.waitAfterMs);
    const mono = toMono(st);
    const closeAt = Date.now(); const totalBytes = h.bytes, firstAt = h.firstByteAt; h.proc.stdin.end();
    const ex = await Promise.race([h.exited, sleep(3000).then(() => ({ code: "hängt", at: Date.now() }))]);
    if (ex.code === "hängt") h.proc.kill();
    for (const k of kids) { try { k.kill(); } catch { } }
    const cpuPct = (cpu1 - cpu0) / (w1 - w0) * 100;
    return {
        name: c.name, args: args.join(" "),
        a: c.a ? goertzelDb(mono, HZ_A) : null, b: c.b ? goertzelDb(mono, HZ_B) : null,
        aFloor: goertzelDb(mono, HZ_A), bFloor: goertzelDb(mono, HZ_B), rms: rmsDb(mono),
        expectA: c.expectA, expectB: c.expectB,
        bytesPerSec: totalBytes / ((closeAt - firstAt) / 1000), readyMs,
        cpuPctCore: cpuPct, cpuPctAll: cpuPct / cpus().length,
        exitMs: ex.at - closeAt, exitCode: ex.code,
        aPid: a?.pid, bPid: b?.pid,
        lines: h.lines.map(l => l.line),
    };
}

// Vorlauf: welche fremden Programme liefern gerade Ton? Die kommen für die Messung mit auf die Ausschlussliste,
// sonst liegt ihr Ton (Musik, Videos) in den Frequenzen von A und B und verdeckt das Ergebnis.
async function findNoisy() {
    const h = startHelper(helper, ["--include-tree", String(process.pid), "--others", "on", "--exclude-exe", "discord.exe,spotify.exe"]);
    await h.waitLine(/^ready/); await sleep(2600);
    const adds = h.lines.map(l => /^add (\d+) (.+)$/.exec(l.line)).filter(Boolean).filter(m => Number(m[1]) !== process.pid);
    h.proc.stdin.end(); await h.exited;
    const noisy = [];
    for (const [, pid, exe] of adds) {
        const s = startHelper(helper, ["--include-tree", pid, "--others", "off"]);
        try { await s.waitLine(/^ready/, 4000); } catch { s.proc.kill(); continue; }
        await sleep(300); s.start(); await sleep(1500); const lvl = rmsDb(toMono(s.stop()));
        s.proc.stdin.end(); await s.exited;
        console.log("  Vorlauf: " + exe + " (" + pid + ") RMS " + lvl.toFixed(1) + " dBFS");
        if (lvl > -90 && !noisy.includes(exe)) noisy.push(exe);
    }
    return noisy;
}
const noisy = await findNoisy();
console.log("Gerade laut, für die Messung ausgelassen: " + (noisy.join(", ") || "keine") + "\n");
const BASE = ["discord.exe", ...noisy].join(",");
const EXCL = BASE + ",spotify.exe";
const cases = [
    { name: "1 Hauptfall: others on, spotify ausgeschlossen", a: true, b: true, others: true, exclude: EXCL, expectA: "in", expectB: "out" },
    { name: "2 Gegenprobe: spotify nicht ausgeschlossen", a: true, b: true, others: true, exclude: BASE, expectA: "in", expectB: "in" },
    { name: "3 others off, A nicht im Baum", a: true, b: true, others: false, exclude: EXCL, expectA: "out", expectB: "out" },
    { name: "4 others off, A ist Kind des Pflicht-Baums", a: true, aInTree: true, b: true, others: false, exclude: EXCL, expectA: "in", expectB: "out" },
    { name: "5 Ruhe (keine Testtöne), others on", others: true, exclude: EXCL },
    { name: "6 A endet nach 3 s → remove", a: true, aSecs: 3, others: true, exclude: EXCL, settleMs: 600, waitAfterMs: 2500 },
    { name: "7 A hat spotify.exe (B) als Kind → A-Baum bleibt draußen", a: true, b: false, bChildOfA: true, others: true, exclude: EXCL, expectA: "out", expectB: "out" },
];

const results = [];
for (const c of cases) { process.stdout.write("läuft: " + c.name + " … "); const r = await runCase(c); results.push(r); console.log("fertig"); }

// Fall 8 – Zeitbezug: Wann liegt ein Ton im Strom, verglichen mit dem Moment, in dem er zu spielen begann?
// Bild k des Stroms entspricht der Zeit (erstes Byte − 100 ms Verzögerung − bis 10 ms Takt) + k/48000.
async function timing() {
    const dummy = await startDummy(false);
    const h = startHelper(helper, ["--include-tree", String(dummy.proc.pid), "--others", "on", "--exclude-exe", EXCL], { collectFromStart: true });
    await h.waitLine(/^ready/); await sleep(2500);
    const a = await startTone(tone, { hz: HZ_A, device: pick.id, ampDb: AMP, secs: 3 }); const tPlay = Date.now();
    await sleep(3500);
    const mono = toMono(h.stop()); const first = h.firstByteAt;
    h.proc.stdin.end(); a.proc.kill(); dummy.proc.kill(); await h.exited;
    const k = mono.findIndex(v => Math.abs(v) > 0.01);
    const onset = first - 100 + k / 48;
    return { k, offsetMs: Math.round(onset - tPlay) };
}
// Fall 9 – Zeitbezug im Pflicht-Baum (Quelle läuft schon vor dem Ton): misst nur den Weg durch den Helfer
async function timingTree() {
    const code = "setTimeout(()=>{const c=require('child_process').spawn(process.argv[1],process.argv.slice(2),{stdio:['ignore','pipe','inherit']});c.stdout.pipe(process.stdout);},3500);setInterval(()=>{},1e6);";
    const dummy = spawn(process.execPath, ["-e", code, tone, "--hz", String(HZ_A), "--device", pick.id, "--secs", "2", "--amp-db", String(AMP)], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    let tPlay = 0; dummy.stdout.on("data", d => { if (!tPlay && /playing/.test(String(d))) tPlay = Date.now(); });
    const h = startHelper(helper, ["--include-tree", String(dummy.pid), "--others", "off"], { collectFromStart: true });
    await h.waitLine(/^ready/); await sleep(5500);
    const mono = toMono(h.stop()); const first = h.firstByteAt;
    h.proc.stdin.end(); dummy.kill(); await h.exited;
    const k = mono.findIndex(v => Math.abs(v) > 0.01);
    return { k, offsetMs: Math.round(first - 100 + k / 48 - tPlay) };
}
process.stdout.write("läuft: 8 Zeitbezug neuer Prozess … "); const tm = await timing(); console.log("fertig");
process.stdout.write("läuft: 9 Zeitbezug im Pflicht-Baum … "); const tm9 = await timingTree(); console.log("fertig");

const f = v => v === null ? "–" : v.toFixed(1);
const ok = (v, e) => e === "in" ? v > -30 : e === "out" ? v < -70 : true;
let pass = true;
console.log("\n| Fall | A 440 Hz (dBFS) | erwartet | B 1000 Hz (dBFS) | erwartet | Strom (Byte/s) | CPU (% eines Kerns) | Ende nach stdin zu |");
console.log("|---|---|---|---|---|---|---|---|");
for (const r of results) {
    const okA = ok(r.aFloor, r.expectA), okB = ok(r.bFloor, r.expectB); pass &&= okA && okB;
    console.log("| " + r.name + " | " + f(r.aFloor) + (r.expectA ? (okA ? " ✓" : " ✗") : "") + " | " + (r.expectA ?? "–") + " | " + f(r.bFloor) + (r.expectB ? (okB ? " ✓" : " ✗") : "") + " | " + (r.expectB ?? "–") + " | " + Math.round(r.bytesPerSec) + " | " + r.cpuPctCore.toFixed(2) + " | " + r.exitMs + " ms (Code " + r.exitCode + ") |");
}
const r6 = results[5];
const removed = r6.lines.includes("remove " + r6.aPid);
pass &&= removed;
const r7 = results[6];
const aAdded7 = r7.lines.includes("add " + r7.aPid + " clip-test-tone.exe");
pass &&= !aAdded7;
const r1 = results[0];
const spotAdded = r1.lines.filter(l => /^add \d+ spotify\.exe$/.test(l));
pass &&= spotAdded.length === 0;
pass &&= results.every(r => r.exitMs < 1000 && r.exitCode === 0 && Math.abs(r.bytesPerSec - 384000) < 384000 * 0.02);
console.log("\nFall 6: A (PID " + r6.aPid + ") entfernt: " + (removed ? "ja" : "NEIN") + " – Zeilen: " + r6.lines.filter(l => l.includes(String(r6.aPid))).join(" | "));
console.log("Fall 7: A-Baum aufgenommen: " + (aAdded7 ? "JA (falsch)" : "nein") + " – stderr: " + r7.lines.join(" | "));
console.log("Fall 1: spotify.exe aufgenommen: " + (spotAdded.length ? spotAdded.join(", ") : "nein"));
console.log("Fall 1 stderr: " + r1.lines.join(" | "));
console.log("Fall 5 Gesamtpegel (RMS, ohne Testtöne): " + results[4].rms.toFixed(1) + " dBFS");
console.log("Fall 8 Zeitbezug: Ton-Beginn im Strom liegt " + tm.offsetMs + " ms nach dem Start des Testtons (Bild " + tm.k + "; enthält Start-Verzug des Testtons und Node-Zeitmessung, ±15 ms)");
console.log("Fall 9 Zeitbezug Pflicht-Baum: Ton-Beginn im Strom liegt " + tm9.offsetMs + " ms nach dem Start des Testtons (Bild " + tm9.k + ")");
console.log("CPU in % aller " + cpus().length + " Kerne (Fall 1): " + r1.cpuPctAll.toFixed(3));
console.log("\nERGEBNIS: " + (pass ? "BESTANDEN" : "NICHT BESTANDEN"));
process.exit(pass ? 0 : 1);
