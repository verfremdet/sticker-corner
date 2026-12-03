/*
 * Verhaltenstest Ton-Helfer im Plugin (Hauptprozess-Teil clipNative.ts), ohne Discord.
 *   node tests/clipAudio/native.test.mjs <Vencord-Ordner mit node_modules> [--no-e2e]
 * Teil 1 (unechter Prozessstart): Argumente, Musik-Ausschluss, Exit 2 → "old", Fehlstart → "failed", Mac → "mac".
 * Teil 2 (echter Helfer aus CLIP_AUDIO_EXE_B64): exe wird geschrieben, manipulierte Datei repariert bzw. abgelehnt,
 *   Read liefert PCM (gekappt auf 2 s), Stop beendet den Prozess.
 * Teil 3 Ende-zu-Ende: Testton A (440 Hz) auf einem Nicht-Standard-Gerät und Ton B (1000 Hz) aus einer Kopie namens
 *   spotify.exe – über clipAudioRead gemessen, music=false und music=true. Gerätelautstärken bleiben unberührt.
 *   Der Helfer nimmt (wie im Plugin) alle Programme auf, auch Discord: PCM wird nur im Speicher ausgewertet, nie gespeichert.
 * Braucht clip-test-tone.exe (cargo build --release --target x86_64-pc-windows-msvc --bin clip-test-tone in tools/clipAudio).
 */
import assert from "assert/strict";
import { execFileSync, fork, spawn } from "child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { createRequire } from "module";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { goertzelDb, rmsDb, startTone, toMono, sleep } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const vencord = process.argv[2];
if (!vencord) { console.error("Aufruf: node tests/clipAudio/native.test.mjs <Vencord-Ordner> [--no-e2e]"); process.exit(2); }
const e2e = !process.argv.includes("--no-e2e");
const { build } = createRequire(join(resolve(vencord), "package.json"))("esbuild");

async function bundle(out, extra = {}) {
    const map = { electron: "electron.js", "./vosCompressorNative": "vosCompressorNative.js", ...extra };
    await build({ entryPoints: [join(root, "plugin/stickerCorner/clipNative.ts")], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "error",
        plugins: [{ name: "stubs", setup(b) { b.onResolve({ filter: /.*/ }, a => map[a.path] ? { path: join(here, "stubs", map[a.path]) } : null); } }] });
    return import(pathToFileURL(out).href + "?" + Date.now());
}
const fake = await bundle(join(here, "out/native-fake.mjs"), { child_process: "child_process_fake.js" });
const real = await bundle(join(here, "out/native-real.mjs"));
const { CLIP_AUDIO_EXE_SHA256 } = await bundleBinHash();
async function bundleBinHash() {
    const out = join(here, "out/bin.mjs");
    await build({ entryPoints: [join(root, "plugin/stickerCorner/clipAudioBin.ts")], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "error" });
    return import(pathToFileURL(out).href);
}

// Eigener LOCALAPPDATA: Nutzer-Ordner bleibt unberührt
const appData = mkdtempSync(join(tmpdir(), "vos-clip-native-"));
process.env.LOCALAPPDATA = appData;
const exePath = real.clipAudioExePath();
const hashOf = p => createHash("sha256").update(readFileSync(p)).digest("hex");

const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + (e?.stack ?? e)); } }

/** Läuft ein Prozess mit genau diesem Pfad? (Get-CimInstance, damit kein fremder vos-clip-audio mitzählt) */
function helperPids() {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name LIKE 'vos-clip-audio-%'\" | Where-Object { $_.ExecutablePath -eq '" + exePath.replace(/'/g, "''") + "' } | ForEach-Object { $_.ProcessId }"], { encoding: "utf8" });
    return out.split(/\s+/).filter(Boolean).map(Number);
}

// ---------- Teil 1: unechter Prozessstart ----------
globalThis.__spawned = [];
const realPlatform = process.platform;
await t("Mac/Linux → reason mac, kein Start", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    try { assert.deepEqual(await fake.clipAudioStart(null, { music: false }), { ok: false, reason: "mac" }); }
    finally { Object.defineProperty(process, "platform", { value: realPlatform }); }
    assert.equal(__spawned.length, 0);
});
await t("music=false: --include-tree <Discord-PID>, --others on, Musikliste ausgeschlossen (ohne VLC)", async () => {
    __spawned = []; globalThis.__onSpawn = p => p.stderr.write("ready\n");
    assert.deepEqual(await fake.clipAudioStart(null, { music: false }), { ok: true });
    const a = __spawned[0].args;
    assert.equal(__spawned[0].file, exePath);
    assert.deepEqual(a.slice(0, 4), ["--include-tree", String(process.pid), "--others", "on"]);
    assert.equal(a[4], "--exclude-exe");
    const ex = a[5].split(",");
    for (const n of ["spotify.exe", "itunes.exe", "applemusic.exe", "tidal.exe", "deezer.exe", "amazon music.exe", "foobar2000.exe", "musicbee.exe", "aimp.exe", "winamp.exe", "youtube music.exe", "cider.exe"]) assert.ok(ex.includes(n), n);
    assert.ok(!ex.includes("vlc.exe"));
    fake.clipAudioStop();
});
const REROUTE = ["vos capture.exe", "steelseriessonar.exe", "steelseriesengine.exe", "steelseriesgg.exe", "voicemeeter.exe", "voicemeeterpro.exe", "voicemeeter8.exe", "voicemeeter8x64.exe", "audiorelay.exe", "obs64.exe", "nvidia broadcast.exe"];
await t("music=false: Ton-Umleiter (vos capture, Sonar, Voicemeeter, OBS …) ausgeschlossen", async () => {
    __spawned = [];
    assert.deepEqual(await fake.clipAudioStart(null, { music: false }), { ok: true });
    const ex = __spawned[0].args[__spawned[0].args.indexOf("--exclude-exe") + 1].split(",");
    for (const n of REROUTE) assert.ok(ex.includes(n), n);
    fake.clipAudioStop();
});
await t("music=true: Ton-Umleiter weiter ausgeschlossen, Musik nicht", async () => {
    __spawned = [];
    assert.deepEqual(await fake.clipAudioStart(null, { music: true }), { ok: true });
    const a = __spawned[0].args, i = a.indexOf("--exclude-exe");
    assert.ok(i > 0);
    const ex = a[i + 1].split(",");
    for (const n of REROUTE) assert.ok(ex.includes(n), n);
    assert.ok(!ex.includes("spotify.exe"));
    fake.clipAudioStop();
});
await t("Exit 2 vor ready → reason old", async () => {
    globalThis.__onSpawn = p => { p.stderr.write("error Prozess-Loopback nicht verfügbar\n"); p.emit("exit", 2); };
    assert.deepEqual(await fake.clipAudioStart(null, { music: false }), { ok: false, reason: "old" });
    assert.equal(fake.clipAudioRead(), null);
});
await t("Exit 1 vor ready → reason failed", async () => {
    globalThis.__onSpawn = p => p.emit("exit", 1);
    assert.deepEqual(await fake.clipAudioStart(null, { music: false }), { ok: false, reason: "failed" });
});
await t("Start ersetzt laufenden Helfer (stdin des alten geht zu)", async () => {
    __spawned = []; globalThis.__onSpawn = p => p.stderr.write("ready\n");
    await fake.clipAudioStart(null, { music: false });
    let closed = false; __spawned[0].p.stdin.on("finish", () => closed = true);
    await fake.clipAudioStart(null, { music: true });
    await sleep(10);
    assert.ok(closed);
    fake.clipAudioStop();
});
await t("Stop während Start (Hash-Prüfung läuft noch) → kein Prozess, reason failed", async () => {
    __spawned = []; globalThis.__onSpawn = p => p.stderr.write("ready\n");
    const pending = fake.clipAudioStart(null, { music: false });
    fake.clipAudioStop();
    assert.deepEqual(await pending, { ok: false, reason: "failed" });
    assert.equal(__spawned.length, 0);
});
await t("zwei Starts kurz nacheinander → nur der zweite läuft", async () => {
    __spawned = [];
    const a = fake.clipAudioStart(null, { music: false }), b = fake.clipAudioStart(null, { music: true });
    assert.deepEqual(await a, { ok: false, reason: "failed" });
    assert.deepEqual(await b, { ok: true });
    assert.equal(__spawned.length, 1);
    assert.ok(!__spawned[0].args.join(" ").includes("spotify.exe"));
    fake.clipAudioStop();
});
await t("Read: nur ganze Stereo-Bilder, Rest bleibt; nach Ende null", async () => {
    __spawned = []; globalThis.__onSpawn = p => p.stderr.write("ready\n");
    await fake.clipAudioStart(null, { music: false });
    const p = __spawned[0].p;
    p.stdout.write(Buffer.alloc(8 * 10 + 3, 1)); await sleep(5);
    assert.equal(fake.clipAudioRead().length, 80);
    p.stdout.write(Buffer.alloc(5, 1)); await sleep(5);
    assert.equal(fake.clipAudioRead().length, 8);
    p.emit("exit", 0); await sleep(5);
    assert.equal(fake.clipAudioRead(), null); // Helfer läuft nicht mehr, nichts übrig
});
await t("Read: Puffer gekappt auf 2 s (768 000 Byte), Ältestes fällt weg", async () => {
    __spawned = []; globalThis.__onSpawn = p => p.stderr.write("ready\n");
    await fake.clipAudioStart(null, { music: false });
    const p = __spawned[0].p;
    for (let i = 0; i < 30; i++) { const b = Buffer.alloc(384000 / 10); b.writeFloatLE(i, 0); p.stdout.write(b); } // 3 s
    await sleep(20);
    const d = fake.clipAudioRead();
    assert.equal(d.length, 768000);
    assert.equal(Buffer.from(d.buffer, d.byteOffset, d.length).readFloatLE(0), 10); // die ersten 1 s (Stücke 0–9) sind weg
    fake.clipAudioStop();
});

// ---------- Teil 2: echter Helfer ----------
rmSync(join(appData, "VosStickerCorner"), { recursive: true, force: true }); // Teil 1 hat die exe schon geschrieben (gleiche Prüfung)
await t("Start schreibt exe nach %LOCALAPPDATA%\\VosStickerCorner\\bin\\vos-clip-audio-<sha8>.exe mit richtigem Hash", async () => {
    assert.ok(exePath.startsWith(join(appData, "VosStickerCorner", "bin")));
    assert.ok(exePath.endsWith("vos-clip-audio-" + CLIP_AUDIO_EXE_SHA256.slice(0, 8) + ".exe"));
    assert.ok(!existsSync(exePath));
    assert.deepEqual(await real.clipAudioStart(null, { music: false }), { ok: true });
    assert.equal(hashOf(exePath), CLIP_AUDIO_EXE_SHA256);
    assert.equal(helperPids().length, 1);
});
let readStats;
await t("Read liefert durchgehend PCM (auch bei Stille) und kappt bei 2 s", async () => {
    await sleep(500); real.clipAudioRead();          // Anlauf: der erste Schwung holt die Zeit seit dem Start nach
    await sleep(1000);
    const d = real.clipAudioRead();
    assert.equal(d.length % 8, 0);
    assert.ok(d.length > 384000 * 0.8 && d.length < 384000 * 1.2, "1 s ≈ 384000 Byte, war " + d.length);
    await sleep(3000);
    const c = real.clipAudioRead();
    assert.equal(c.length, 768000);
    readStats = { oneSecond: d.length, afterThree: c.length };
});
await t("Stop beendet den Prozess", async () => {
    real.clipAudioStop();
    await sleep(500);
    assert.deepEqual(helperPids(), []);
    assert.equal(real.clipAudioRead(), null);
});
await t("Manipulierte exe (ersetzbar) → vor dem Start neu geschrieben, Hash stimmt, läuft", async () => {
    writeFileSync(exePath, Buffer.from("MZ manipuliert"));
    assert.deepEqual(await real.clipAudioStart(null, { music: false }), { ok: true });
    assert.equal(hashOf(exePath), CLIP_AUDIO_EXE_SHA256);
    real.clipAudioStop(); await sleep(300);
});
const tone = [join(root, "tools/clipAudio/target/x86_64-pc-windows-msvc/release/clip-test-tone.exe"), join(root, "tools/clipAudio/target/release/clip-test-tone.exe")].find(f => existsSync(f));
await t("Manipulierte exe, die sich nicht ersetzen lässt (läuft gerade) → reason hash, kein Start", async () => {
    if (!tone) throw new Error("clip-test-tone.exe fehlt");
    copyFileSync(tone, exePath);                     // fremdes Programm unter dem Namen des Helfers …
    const blocker = spawn(exePath, ["--hz", "440", "--device", "default", "--secs", "30", "--amp-db", "-200"], { stdio: "ignore", windowsHide: true });
    await sleep(800);                                // … läuft und sperrt die Datei gegen Löschen/Ersetzen
    try {
        const before = helperPids().length;
        assert.deepEqual(await real.clipAudioStart(null, { music: false }), { ok: false, reason: "hash" });
        assert.equal(helperPids().length, before, "kein zusätzlicher Prozess gestartet");
        assert.notEqual(hashOf(exePath), CLIP_AUDIO_EXE_SHA256);
    } finally { blocker.kill(); await sleep(500); }
    assert.deepEqual(await real.clipAudioStart(null, { music: false }), { ok: true }); // danach heilt es sich selbst
    real.clipAudioStop(); await sleep(300);
});

// ---------- Teil 3: Ende-zu-Ende ----------
const table = [];
let lat = null;
if (e2e) await t("Ende-zu-Ende: Ton auf Nicht-Standard-Gerät kommt an, spotify.exe nur mit music=true", async () => {
    if (!tone) throw new Error("clip-test-tone.exe fehlt");
    const devices = execFileSync(tone, ["--list"], { encoding: "utf8" }).trim().split(/\r?\n/).map(l => JSON.parse(l));
    const def = devices.find(d => d.default), others = devices.filter(d => !d.default);
    const pick = others.find(d => /steam streaming/i.test(d.name)) ?? others.find(d => !/cable|voicemeeter/i.test(d.name)) ?? others[0];
    if (!pick) throw new Error("kein Nicht-Standard-Ausgabegerät");
    const tmp = mkdtempSync(join(tmpdir(), "vos-clip-e2e-"));
    const fakeSpotify = join(tmp, "spotify.exe"); copyFileSync(tone, fakeSpotify);
    // „Discord“ = eigener Node-Prozess mit clipNative; die Testtöne sind seine Geschwister (nicht in seinem Baum)
    const host = fork(join(here, "e2e-host.mjs"), [join(here, "out/native-real.mjs")], { serialization: "advanced", stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const msgs = []; let wake = null;
    host.on("message", m => { msgs.push(m); wake?.(); });
    const next = async () => { while (!msgs.length) await new Promise(r => wake = r); return msgs.shift(); };
    const ask = async m => { host.send(m); const r = await next(); if (!r.ok) throw new Error(r.error); return r.r; };
    await next(); // ready
    try {
        async function measure(music, withB = true) {
            const a = await startTone(tone, { hz: 440, device: pick.id, ampDb: -20, secs: 14 });
            const b = withB ? await startTone(fakeSpotify, { hz: 1000, device: pick.id, ampDb: -20, secs: 14 }) : null;
            try { return await ask({ cmd: "measure", music, ms: 5000 }); } finally { a.proc.kill(); b?.proc.kill(); await sleep(400); }
        }
        // Referenz ohne Ton B: was liegt sonst bei 1000 Hz (Call, andere Programme)? „raus“ heißt: B fügt nichts hinzu
        const ref = await measure(false, false), off = await measure(false), on = await measure(true);
        const spot = r => r.sources.filter(x => x.toLowerCase() === "spotify.exe").length;
        assert.equal(spot(off), 0, "music=false: spotify.exe aufgenommen: " + off.sources.join(", "));
        assert.ok(spot(on) >= 1, "music=true: spotify.exe fehlt: " + on.sources.join(", "));
        assert.ok(off.sources.includes("clip-test-tone.exe"), "Ton A (Nicht-Standard-Gerät) fehlt: " + off.sources.join(", "));
        // Ton-Umleiter nie aufgenommen, auch nicht mit music=true (vos capture.exe läuft beim Nutzer)
        for (const r of [ref, off, on]) assert.ok(!r.sources.some(x => REROUTE.includes(x.toLowerCase())), "Umleiter aufgenommen: " + r.sources.join(", "));
        assert.ok(off.start.ok && on.start.ok, "Start: " + JSON.stringify([off.start, on.start]));
        lat = await ask({ cmd: "latency", tone, device: pick.id, runs: 5 });
        table.push(
            { fall: "Referenz: music=false, ohne Ton B", a: ref.a, b: ref.b, expA: "drin", expB: "–", okA: ref.a > -30, okB: true, bytes: ref.bytesPerSec, rms: ref.rms, src: ref.sources },
            { fall: "music=false (Standard)", a: off.a, b: off.b, expA: "drin", expB: "raus", okA: off.a > -30, okB: off.b < on.b - 30, /* Rest = Grundrauschen anderer Programme (Referenz schwankt −61…−86); Beweis ist die Quellenliste oben */ bytes: off.bytesPerSec, rms: off.rms, src: off.sources },
            { fall: "music=true", a: on.a, b: on.b, expA: "drin", expB: "drin", okA: on.a > -30, okB: on.b > -30, bytes: on.bytesPerSec, rms: on.rms, src: on.sources },
        );
        console.log("Standardgerät: " + def?.name + " · Ton A und B auf: " + pick.name);
    } finally { host.send({ cmd: "exit" }); await new Promise(r => host.once("exit", r)); rmSync(tmp, { recursive: true, force: true }); }
    for (const r of table) { assert.ok(r.okA, r.fall + ": A " + r.a.toFixed(1)); assert.ok(r.okB, r.fall + ": B " + r.b.toFixed(1)); }
});

real.clipAudioStop(); fake.clipAudioStop();
await sleep(300);
const left = helperPids();
results.push((left.length ? "FAIL" : "OK  ") + " am Ende läuft kein Helfer mehr" + (left.length ? ": " + left : ""));
try { rmSync(appData, { recursive: true, force: true }); } catch { }

console.log(results.join("\n"));
if (readStats) console.log("\nRead: 1 s → " + readStats.oneSecond + " Byte (Soll 384000), 3 s ungelesen → " + readStats.afterThree + " Byte (Kappung 768000)");
if (table.length) {
    console.log("\n| Fall | A 440 Hz, Nicht-Standard-Gerät (dBFS) | erwartet | B 1000 Hz, spotify.exe (dBFS) | erwartet | Strom (Byte/s) | aufgenommene Programme |");
    console.log("|---|---|---|---|---|---|---|");
    for (const r of table) console.log("| " + r.fall + " | " + r.a.toFixed(1) + (r.okA ? " ✓" : " ✗") + " | " + r.expA + " | " + r.b.toFixed(1) + (r.okB ? " ✓" : " ✗") + " | " + r.expB + " | " + Math.round(r.bytes) + " | " + r.src.length + ", spotify.exe " + (r.src.some(x => x.toLowerCase() === "spotify.exe") ? "ja" : "nein") + ", Umleiter " + (r.src.filter(x => REROUTE.includes(x.toLowerCase())).join("/") || "keiner") + " |");
}
if (lat?.runs) {
    const ok = lat.runs.filter(Boolean), avg = k => Math.round(ok.reduce((s, x) => s + x[k], 0) / Math.max(ok.length, 1));
    console.log("\nVerzögerung Tonstart (Kind von „Discord“) → PCM im Renderer, ohne Worklet-Puffer, " + ok.length + " von " + lat.runs.length + " Läufen erkannt:");
    console.log("  je Lauf (ms): " + lat.runs.map(x => x ? Math.round(x.arrivalMs) : "–").join(", ") + " · Mittel " + avg("arrivalMs") + " ms, davon im Hauptprozess gewartet im Mittel " + avg("waitedInMainMs") + " ms");
}
process.exit(results.some(r => r.startsWith("FAIL")) ? 1 : 0);
