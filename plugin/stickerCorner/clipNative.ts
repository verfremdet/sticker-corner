/*
 * Clip-Knopf im Sticker Corner – Hauptprozess-Teil.
 * 1. Fenster-Quelle: die ID des eigenen Discord-Fensters für die Bildschirmaufnahme (ohne Auswahlfenster).
 * 2. Hotkey: global über Electron globalShortcut, auch wenn Discord im Hintergrund ist (Spiel läuft).
 * 3. Bauen: die Ringpuffer-Stücke (WebM aus dem MediaRecorder) zu einem MP4 zusammensetzen,
 *    auf die letzten N Sekunden kürzen, alle Stücke auf eine Größe bringen (Lanczos), H.264 + AAC.
 *    Zu groß ohne Nitro → danach im Renderer über VosCompressor (vcStart) verkleinern.
 */

import { spawn } from "child_process";
import { BrowserWindow, desktopCapturer, globalShortcut, IpcMainInvokeEvent, screen } from "electron";
import { mkdtemp, readFile, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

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
