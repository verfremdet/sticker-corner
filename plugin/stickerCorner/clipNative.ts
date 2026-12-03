/*
 * Clip-Knopf im Sticker Corner – Hauptprozess-Teil.
 * 1. Fenster-Quelle: die ID des eigenen Discord-Fensters für die Bildschirmaufnahme (ohne Auswahlfenster).
 * 2. Hotkey: global über Electron globalShortcut, auch wenn Discord im Hintergrund ist (Spiel läuft).
 * 3. Ton (nur Windows): vos-clip-audio.exe nimmt Discords Prozessbaum und alle anderen Programme per Prozess-Loopback
 *    auf, egal auf welches Ausgabegerät sie spielen (Quelltext tools/clipAudio). Der Renderer holt das PCM mit clipAudioRead.
 * 4. Bauen: die Ringpuffer-Stücke (WebM aus dem MediaRecorder) zu einem MP4 zusammensetzen,
 *    auf die letzten N Sekunden kürzen, alle Stücke auf eine Größe bringen (Lanczos), H.264 + AAC.
 *    Zu groß ohne Nitro → danach im Renderer über VosCompressor (vcStart) verkleinern.
 */

import { ChildProcess, spawn } from "child_process";
import { createHash } from "crypto";
import { BrowserWindow, desktopCapturer, globalShortcut, IpcMainInvokeEvent, screen } from "electron";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";

import { CLIP_AUDIO_EXE_B64, CLIP_AUDIO_EXE_SHA256 } from "./clipAudioBin";
import { encoder, env, ffmpeg } from "./vosCompressorNative";

// ---- Fenster-Quelle ----

/** "window": das Discord-Fenster selbst; "screen": der Bildschirm, auf dem Discord liegt (zeigt das Spiel, auch wenn Discord im Hintergrund ist) */
export async function clipSource(e: IpcMainInvokeEvent, kind: "window" | "screen"): Promise<string | null> {
    try {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (kind === "window") return win?.getMediaSourceId() ?? null;
        const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
        const b = win?.getBounds();
        const display = b ? screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) }) : screen.getPrimaryDisplay();
        return (sources.find(s => s.display_id === String(display.id)) ?? sources[0])?.id ?? null;
    } catch (err) {
        console.error("[StickerCorner] Clip-Quelle:", err);
        return null;
    }
}

// ---- Hotkey ----

let accel: string | null = null;
let presses = 0;
let waiters: ((r: "press" | "stop") => void)[] = [];

/** Hotkey gedrückt (globalShortcut ruft das auf; exportiert für den Testlauf) */
export function clipHotkeyPressed() {
    presses++;
    const w = waiters;
    waiters = [];
    if (w.length) { presses = 0; w.forEach(r => r("press")); }
}

/** Hotkey (Electron-Schreibweise, z. B. "Alt+Shift+C") global anmelden. false = belegt oder ungültig. */
export function clipHotkeySet(_: IpcMainInvokeEvent, key: string | null): boolean {
    if (accel) { try { globalShortcut.unregister(accel); } catch { } accel = null; }
    if (!key) { const w = waiters; waiters = []; w.forEach(r => r("stop")); return true; }
    try {
        if (!globalShortcut.register(key, clipHotkeyPressed)) return false;
        accel = key;
        return true;
    } catch { return false; }
}

/** Wartet auf den nächsten Druck (Renderer ruft das in einer Schleife). "stop" = Hotkey abgemeldet. */
export function clipHotkeyWait(_: IpcMainInvokeEvent): Promise<"press" | "stop"> {
    if (!accel) return Promise.resolve("stop");
    if (presses > 0) { presses = 0; return Promise.resolve("press"); }
    return new Promise(r => waiters.push(r));
}

// ---- Clip bauen ----

export interface ClipSegment { data: Uint8Array; seconds: number; width: number; height: number; }
export interface ClipBuildResult { path?: string; size?: number; duration?: number; error?: string; }

let lastDir: string | null = null;

function qualityArgs(enc: string) {
    // Zwischenstufe in hoher Qualität: reicht sie unter das Limit, ist sie das Ergebnis, sonst verkleinert VosCompressor einmal
    switch (enc) {
        case "h264_nvenc": return ["-c:v", enc, "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "19", "-b:v", "0", "-maxrate", "16M", "-bufsize", "32M", "-pix_fmt", "yuv420p"];
        case "h264_qsv": return ["-c:v", enc, "-preset", "slow", "-global_quality", "20", "-pix_fmt", "nv12"];
        case "h264_amf": return ["-c:v", enc, "-quality", "quality", "-rc", "cqp", "-qp_i", "18", "-qp_p", "20", "-pix_fmt", "nv12"];
        case "h264_videotoolbox": return ["-c:v", enc, "-b:v", "10M", "-maxrate", "16M", "-allow_sw", "1", "-pix_fmt", "yuv420p"];
        default: return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"];
    }
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/**
 * Setzt die Stücke zusammen. seconds = Wanduhr-Länge jedes Stücks (der Renderer misst sie);
 * jedes Stück wird auf genau diese Länge gebracht (Bild verlängert / Ton mit Stille), damit Bild und Ton synchron bleiben.
 */
export async function clipBuild(_: IpcMainInvokeEvent, input: { segments: ClipSegment[]; length: number; fps?: number; }): Promise<ClipBuildResult> {
    const bin = await ffmpeg();
    if (!bin) return { error: "noFfmpeg" };
    const segs = input.segments.filter(s => s.data?.length > 0 && s.seconds > 0.2);
    if (!segs.length) return { error: "empty" };
    if (lastDir) { rm(lastDir, { recursive: true, force: true }).catch(() => { }); lastDir = null; }
    const dir = await mkdtemp(join(tmpdir(), "vos-clip-"));
    lastDir = dir;
    try {
        const files: string[] = [];
        for (let i = 0; i < segs.length; i++) {
            const f = join(dir, "seg-" + i + ".webm");
            await writeFile(f, segs[i].data);
            files.push(f);
        }
        // Ausgabegröße: das größte Stück (meist der Stream), höchstens 1920×1080, gerade Zahlen
        const big = segs.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
        let W = big.width || 1280, H = big.height || 720;
        const k = Math.min(1, 1920 / Math.max(W, H), 1080 / Math.min(W, H));
        W = even(W * k); H = even(H * k);
        const fps = input.fps ?? 30;
        const total = segs.reduce((s, x) => s + x.seconds, 0);
        const skip = Math.max(0, total - input.length);
        const duration = total - skip;

        const parts: string[] = [];
        segs.forEach((s, i) => {
            const d = s.seconds.toFixed(3);
            parts.push("[" + i + ":v:0]setpts=PTS-STARTPTS,scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease:flags=lanczos,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=" + fps
                + ",tpad=stop_mode=clone:stop_duration=" + d + ",trim=duration=" + d + ",setpts=PTS-STARTPTS[v" + i + "]");
            parts.push("[" + i + ":a:0]asetpts=PTS-STARTPTS,aresample=48000:async=1,aformat=channel_layouts=stereo,apad,atrim=duration=" + d + ",asetpts=PTS-STARTPTS[a" + i + "]");
        });
        parts.push(segs.map((_, i) => "[v" + i + "][a" + i + "]").join("") + "concat=n=" + segs.length + ":v=1:a=1[vc][ac]");
        parts.push("[vc]trim=start=" + skip.toFixed(3) + ",setpts=PTS-STARTPTS[vo]");
        parts.push("[ac]atrim=start=" + skip.toFixed(3) + ",asetpts=PTS-STARTPTS[ao]");
        const out = join(dir, "clip.mp4");
        const e = await env();
        const run = (enc: string) => new Promise<void>((resolve, reject) => {
            const args = ["-hide_banner", "-nostats", "-y", ...files.flatMap(f => ["-i", f]),
                "-filter_complex", parts.join(";"), "-map", "[vo]", "-map", "[ao]",
                ...qualityArgs(enc), "-r", String(fps), "-c:a", "aac", "-b:a", "192k", "-ac", "2", "-movflags", "+faststart", out];
            const child = spawn(bin, args, { windowsHide: true, env: e, stdio: ["ignore", "ignore", "pipe"] });
            let tail = "";
            child.stderr.on("data", d => { tail = (tail + d).slice(-3000); });
            child.on("error", reject);
            child.on("close", code => code === 0 ? resolve() : reject(Object.assign(new Error("ffmpeg failed"), { tail })));
        });
        const enc = await encoder(bin);
        try { await run(enc); } catch (err) {
            if (enc === "libx264") throw err;
            await run("libx264"); // Grafikkarte zickt – einmal ohne
        }
        const { size } = await stat(out);
        return { path: out, size, duration };
    } catch (err: any) {
        console.error("[StickerCorner] Clip:", err?.message, err?.tail ?? "");
        return { error: "failed" };
    }
}

/** Liest den zuletzt gebauten Clip. Kein Pfad vom Renderer: gelesen wird nur die eigene Ausgabe clip.mp4. */
export async function clipRead(_: IpcMainInvokeEvent): Promise<Uint8Array | null> {
    if (!lastDir) return null;
    try { return new Uint8Array(await readFile(join(lastDir, "clip.mp4"))); } catch { return null; }
}

export async function clipCleanup(_: IpcMainInvokeEvent) {
    if (lastDir) { await rm(lastDir, { recursive: true, force: true }).catch(() => { }); lastDir = null; }
}

// ---- Ton-Helfer vos-clip-audio.exe (nur Windows) ----
// Vertrag (tools/clipAudio/README.md): stdout = roh f32le, 48000 Hz, Stereo, durchgehend (auch Stille);
// stderr-Zeilen "ready" / "add <pid> <exe>" / "remove <pid>" / "error <text>"; Ende, wenn stdin zugeht; Exit 2 = Windows zu alt.

/**
 * Musik-Programme, die ohne Einstellung „Musik im Clip“ draußen bleiben (Exe-Name, Groß/Klein egal).
 * Spotify aus dem Microsoft Store heißt ebenfalls Spotify.exe. VLC bewusst nicht: spielt auch Videos.
 */
export const CLIP_MUSIC_EXES = [
    "spotify.exe", "itunes.exe", "applemusic.exe", "tidal.exe", "deezer.exe", "amazon music.exe",
    "foobar2000.exe", "musicbee.exe", "aimp.exe", "winamp.exe", "youtube music.exe", "youtube music desktop app.exe", "cider.exe",
];

/**
 * Ton-Umleiter: spielen den Ton anderer Programme (auch Spotify und Discord) noch einmal ab – aufgenommen gäbe das ein
 * Musik-Leck und doppelten Call-Ton. Darum IMMER draußen, egal wie „Musik im Clip“ steht. Der Helfer kann keine Platzhalter,
 * also jede Variante ausgeschrieben.
 */
export const CLIP_REROUTE_EXES = [
    "vos capture.exe",
    "steelseriessonar.exe", "steelseriesengine.exe", "steelseriesgg.exe",
    "voicemeeter.exe", "voicemeeterpro.exe", "voicemeeter8.exe", "voicemeeter8x64.exe", "voicemeeter_x64.exe", "voicemeeterpro_x64.exe",
    "audiorelay.exe", "obs64.exe", "nvidia broadcast.exe",
];

const AUDIO_BYTES_PER_SEC = 48000 * 2 * 4;
/** Höchstens 2 s puffern: liest der Renderer nicht (hängt), wird das Älteste verworfen statt endlos Speicher zu belegen */
const AUDIO_MAX_BYTES = AUDIO_BYTES_PER_SEC * 2;

export type ClipAudioReason = "mac" | "old" | "hash" | "failed";
export interface ClipAudioStartResult { ok: boolean; reason?: ClipAudioReason; }

let audioProc: ChildProcess | null = null;
/** zählt bei jedem Stopp hoch: ein Start, der noch auf die Hash-Prüfung wartet, startet dann nichts mehr (kein verwaister Helfer) */
let audioGen = 0;
let audioChunks: Buffer[] = [];
let audioBytes = 0;
/** Gerade aufgenommene Programme (aus den stderr-Zeilen "add"/"remove") – zur Fehlersuche und für den Test */
const audioSources = new Map<number, string>();
export const clipAudioSources = () => new Map(audioSources);

/** Ablage der exe; der Hash-Anfang im Namen trennt Versionen (eine laufende alte exe blockiert so nie das Schreiben der neuen) */
export function clipAudioExePath() {
    const base = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return join(base, "VosStickerCorner", "bin", "vos-clip-audio-" + CLIP_AUDIO_EXE_SHA256.slice(0, 8) + ".exe");
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
async function fileHash(p: string): Promise<string | null> {
    try { return sha256(await readFile(p)); } catch { return null; }
}

/**
 * Liefert den Pfad einer exe, deren SHA-256 genau CLIP_AUDIO_EXE_SHA256 ist – sonst null.
 * Geprüft wird vor JEDEM Start (die Datei liegt in einem Ordner, in den jedes Programm des Nutzers schreiben kann).
 * Falsch oder fehlend → aus dem Plugin neu schreiben (erst Temp-Datei, dann umbenennen) und noch einmal prüfen.
 */
export async function clipAudioEnsureExe(): Promise<string | null> {
    const exe = clipAudioExePath();
    if (await fileHash(exe) === CLIP_AUDIO_EXE_SHA256) return exe;
    const data = Buffer.from(CLIP_AUDIO_EXE_B64, "base64");
    if (sha256(data) !== CLIP_AUDIO_EXE_SHA256) { console.error("[StickerCorner] Clip-Ton: eingebaute exe passt nicht zum Hash"); return null; }
    const dir = join(exe, "..");
    try {
        await mkdir(dir, { recursive: true });
        const tmp = exe + ".tmp-" + process.pid;
        await writeFile(tmp, data);
        await unlink(exe).catch(() => { });
        await rename(tmp, exe);
    } catch (e: any) {
        console.error("[StickerCorner] Clip-Ton: exe schreiben:", e?.message ?? e);
    }
    if (await fileHash(exe) !== CLIP_AUDIO_EXE_SHA256) {
        console.error("[StickerCorner] Clip-Ton: Hash der exe stimmt nicht – Helfer wird nicht gestartet:", exe);
        return null;
    }
    // ältere Versionen aufräumen (laufen sie noch, schlägt das Löschen still fehl)
    readdir(dir).then(names => names.filter(n => /^vos-clip-audio-[0-9a-f]{8}\.exe(\.tmp-\d+)?$/.test(n) && join(dir, n) !== exe)
        .forEach(n => unlink(join(dir, n)).catch(() => { }))).catch(() => { });
    return exe;
}

/**
 * Startet den Ton-Helfer (ein laufender wird vorher beendet). Wartet auf "ready" (höchstens 8 s).
 * Ton-Umleiter (CLIP_REROUTE_EXES) bleiben immer draußen, bei music=false zusätzlich die Musik-Programme (CLIP_MUSIC_EXES). Fehlschlag → Renderer nimmt den alten Weg (Desktop-Loopback).
 */
export async function clipAudioStart(_: IpcMainInvokeEvent | null, opts: { music: boolean; }): Promise<ClipAudioStartResult> {
    if (process.platform !== "win32") return { ok: false, reason: "mac" };
    clipAudioStop();
    const gen = audioGen;
    const exe = await clipAudioEnsureExe();
    if (gen !== audioGen) return { ok: false, reason: "failed" }; // inzwischen gestoppt oder neu gestartet
    if (!exe) return { ok: false, reason: "hash" };
    const exclude = opts?.music ? CLIP_REROUTE_EXES : [...CLIP_REROUTE_EXES, ...CLIP_MUSIC_EXES];
    const args = ["--include-tree", String(process.pid), "--others", "on", "--exclude-exe", exclude.join(",")];
    let proc: ChildProcess;
    try {
        proc = spawn(exe, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e: any) {
        console.error("[StickerCorner] Clip-Ton: Start:", e?.message ?? e);
        return { ok: false, reason: "failed" };
    }
    audioProc = proc;
    audioChunks = []; audioBytes = 0; audioSources.clear();
    proc.stdin!.on("error", () => { });
    proc.stdout!.on("data", (b: Buffer) => {
        if (audioProc !== proc) return;
        audioChunks.push(b); audioBytes += b.length;
        // Überlauf: Ältestes verwerfen, in ganzen Stereo-Bildern (8 Byte), damit links/rechts nicht vertauschen
        let over = audioBytes - AUDIO_MAX_BYTES;
        if (over > 0) {
            over = Math.ceil(over / 8) * 8;
            while (over > 0 && audioChunks.length) {
                const c = audioChunks[0];
                if (c.length <= over) { audioChunks.shift(); audioBytes -= c.length; over -= c.length; }
                else { audioChunks[0] = c.subarray(over); audioBytes -= over; over = 0; }
            }
        }
    });
    let ready = false, err = "";
    const result = new Promise<ClipAudioStartResult>(resolve => {
        let buf = "";
        const timer = setTimeout(() => { if (!ready) { console.error("[StickerCorner] Clip-Ton: kein ready nach 8 s", err); stopProc(proc); resolve({ ok: false, reason: "failed" }); } }, 8000);
        proc.stderr!.on("data", d => {
            buf += d;
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
                if (line === "ready" && !ready) { ready = true; clearTimeout(timer); resolve({ ok: true }); }
                else if (line.startsWith("error")) { err = line; console.warn("[StickerCorner] Clip-Ton:", line); }
                else if (audioProc === proc) {
                    const m = /^(add|remove) (\d+)(?: (.+))?$/.exec(line);
                    if (m?.[1] === "add") audioSources.set(Number(m[2]), m[3] ?? "");
                    else if (m) audioSources.delete(Number(m[2]));
                }
            }
        });
        proc.on("error", e => { clearTimeout(timer); if (audioProc === proc) audioProc = null; console.error("[StickerCorner] Clip-Ton:", e?.message ?? e); resolve({ ok: false, reason: "failed" }); });
        proc.on("exit", code => {
            clearTimeout(timer);
            if (audioProc === proc) audioProc = null;
            if (!ready) resolve({ ok: false, reason: code === 2 ? "old" : "failed" });
            else if (code) console.warn("[StickerCorner] Clip-Ton: Helfer beendet mit Code", code, err);
        });
    });
    return result;
}

/**
 * Alles seit dem letzten Aufruf gesammelte PCM (f32le, 48 kHz, Stereo; höchstens 2 s), in ganzen Stereo-Bildern.
 * null = Helfer läuft nicht (beendet oder nie gestartet).
 */
export function clipAudioRead(_?: IpcMainInvokeEvent): Uint8Array | null {
    if (!audioProc && !audioBytes) return null;
    const all = audioChunks.length === 1 ? audioChunks[0] : Buffer.concat(audioChunks, audioBytes);
    const n = Math.floor(all.length / 8) * 8;
    const rest = all.subarray(n);
    audioChunks = rest.length ? [Buffer.from(rest)] : [];
    audioBytes = rest.length;
    // eigene Kopie: Buffer aus Node teilen sich sonst einen großen Speicherblock, IPC würde mehr als nötig kopieren
    return new Uint8Array(all.subarray(0, n));
}

function stopProc(p: ChildProcess) {
    try { p.stdin?.end(); } catch { }
    // Helfer endet nach stdin-Ende in wenigen ms (gemessen 2–4 ms); hängt er doch, nach 1 s hart beenden
    const t = setTimeout(() => { try { p.kill(); } catch { } }, 1000);
    p.once("exit", () => clearTimeout(t));
}

/** Helfer beenden und Puffer leeren. Endet Discord, geht stdin zu und der Helfer endet von selbst. */
export function clipAudioStop(_?: IpcMainInvokeEvent) {
    const p = audioProc;
    audioProc = null;
    audioGen++;
    audioChunks = []; audioBytes = 0; audioSources.clear();
    if (p) stopProc(p);
}
