/*
 * VosCompressor im Sticker Corner – Hauptprozess-Teil für Videos und GIFs.
 * Verfahren aus VosCompressor (app/engine.js): Datenrate aus Zielgröße und Länge, Grafikkarte wenn möglich,
 * danach echte Größe prüfen und notfalls mit kleinerer Datenrate neu – nie eine Datei über dem Limit abliefern.
 * Braucht ffmpeg (PATH, winget-Ordner oder Homebrew). Bilder macht der Renderer selbst (Canvas), ohne ffmpeg.
 */

import { ChildProcess, execFile as cpExecFile, spawn } from "child_process";
import { existsSync, readdirSync } from "fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";

const execFile = promisify(cpExecFile);

export type VcKind = "video" | "gif";
export interface VcStatus {
    state: "running" | "done" | "error" | "cancelled";
    progress: number;
    pass: number;
    error?: string;
    size?: number;
    name?: string;
}

interface Job extends VcStatus { dir: string; out?: string; child?: ChildProcess; cancelled?: boolean; }
const jobs = new Map<string, Job>();

let envPromise: Promise<NodeJS.ProcessEnv> | undefined;
/** macOS/Linux: aus dem Dock gestartet fehlt Homebrew im PATH – die üblichen Ordner anhängen */
export function env() {
    return envPromise ??= (async () => {
        if (process.platform === "win32") return process.env;
        const dirs = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"), "/usr/bin", "/bin"];
        return { ...process.env, PATH: [process.env.PATH, ...dirs].filter(Boolean).join(":") };
    })();
}

/** Wo ffmpeg liegen kann. winget trägt den PATH erst für neu gestartete Programme ein – darum die Ordner direkt. */
function candidates(): string[] {
    const list = ["ffmpeg"];
    if (process.platform === "win32") {
        const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
        list.push(join(local, "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
        const pkgs = join(local, "Microsoft", "WinGet", "Packages");
        try {
            for (const d of readdirSync(pkgs).filter(n => /ffmpeg/i.test(n))) {
                for (const sub of readdirSync(join(pkgs, d))) list.push(join(pkgs, d, sub, "bin", "ffmpeg.exe"));
            }
        } catch { /* kein winget-Ordner */ }
        list.push("C:\\ffmpeg\\bin\\ffmpeg.exe", join(process.env.ProgramFiles ?? "C:\\Program Files", "ffmpeg", "bin", "ffmpeg.exe"));
    } else {
        list.push("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg");
    }
    return list;
}

let ffmpegPromise: Promise<string | null> | undefined;
export function ffmpeg() {
    return ffmpegPromise ??= (async () => {
        for (const c of candidates()) {
            if (c !== "ffmpeg" && !existsSync(c)) continue;
            try {
                await execFile(c, ["-hide_banner", "-version"], { windowsHide: true, env: await env(), timeout: 15000 });
                return c;
            } catch { /* nächster */ }
        }
        return null;
    })();
}

async function works(bin: string, enc: string) {
    try {
        await execFile(bin, ["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "color=black:s=640x360:d=0.2:r=30", "-frames:v", "4", "-c:v", enc, "-f", "null", "-"],
            { windowsHide: true, env: await env(), timeout: 20000 });
        return true;
    } catch { return false; }
}

let encoderPromise: Promise<string> | undefined;
/** H.264, weil Discord das überall abspielt. Grafikkarte zuerst (wie VosCompressor), sonst libx264. */
export function encoder(bin: string) {
    return encoderPromise ??= (async () => {
        const gpu = process.platform === "darwin" ? ["h264_videotoolbox"] : ["h264_nvenc", "h264_qsv", "h264_amf"];
        for (const e of gpu) if (await works(bin, e)) return e;
        return "libx264";
    })();
}

function encoderArgs(enc: string, bps: number, long: boolean) {
    const b = String(Math.round(bps)), max = String(Math.round(bps * 1.5)), buf = String(Math.round(bps * 2));
    switch (enc) {
        case "h264_nvenc": return ["-c:v", enc, "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-b:v", b, "-maxrate", max, "-bufsize", buf, "-multipass", "fullres", "-spatial-aq", "1", "-bf", "3", "-pix_fmt", "yuv420p"];
        case "h264_qsv": return ["-c:v", enc, "-preset", "slow", "-b:v", b, "-maxrate", max, "-bufsize", buf, "-pix_fmt", "nv12"];
        case "h264_amf": return ["-c:v", enc, "-quality", "quality", "-rc", "vbr_peak", "-b:v", b, "-maxrate", max, "-bufsize", buf, "-pix_fmt", "nv12"];
        case "h264_videotoolbox": return ["-c:v", enc, "-b:v", b, "-maxrate", max, "-allow_sw", "1", "-pix_fmt", "yuv420p"];
        default: return ["-c:v", "libx264", "-preset", long ? "fast" : "medium", "-b:v", b, "-maxrate", max, "-bufsize", buf, "-pix_fmt", "yuv420p"];
    }
}

interface Info { duration: number; width: number; height: number; fps: number; audio: boolean; }

/** Liest Länge, Größe, Bildrate und Ton aus „ffmpeg -i“ (kein ffprobe nötig) */
async function probe(bin: string, file: string): Promise<Info> {
    let text = "";
    try { await execFile(bin, ["-hide_banner", "-i", file], { windowsHide: true, env: await env(), timeout: 30000 }); } catch (e: any) { text = String(e?.stderr ?? ""); }
    const d = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(text);
    const v = /Stream #[^\n]*Video:[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(text);
    const f = /Stream #[^\n]*Video:[^\n]*?([\d.]+) (?:fps|tbr)/.exec(text);
    const rot = /rotation of (-?[\d.]+)/.exec(text);
    if (!d || !v) throw new Error("unreadable");
    let width = +v[1], height = +v[2];
    if (rot && Math.abs(Math.round(+rot[1])) % 180 === 90) [width, height] = [height, width];
    return { duration: +d[1] * 3600 + +d[2] * 60 + +d[3], width, height, fps: f ? +f[1] : 30, audio: /Stream #[^\n]*Audio:/.test(text) };
}

/** Läuft ffmpeg und meldet den Fortschritt (0–1) über -progress */
function runFfmpeg(job: Job, bin: string, args: string[], duration: number, e: NodeJS.ProcessEnv) {
    return new Promise<void>((resolve, reject) => {
        const child = spawn(bin, ["-hide_banner", "-nostats", "-y", ...args.slice(0, -1), "-progress", "pipe:1", args[args.length - 1]], { windowsHide: true, env: e, stdio: ["ignore", "pipe", "pipe"] });
        job.child = child;
        let tail = "", buf = "";
        child.stderr.on("data", d => { tail = (tail + d).slice(-3000); });
        child.stdout.on("data", d => {
            buf += d;
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? "";
            for (const l of lines) {
                const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
                if (m && duration > 0) job.progress = Math.min(0.99, +m[1] / 1e6 / duration);
            }
        });
        child.on("error", reject);
        child.on("close", code => {
            job.child = undefined;
            if (job.cancelled) reject(new Error("cancelled"));
            else if (code === 0) resolve();
            else reject(Object.assign(new Error("ffmpeg failed"), { tail }));
        });
    });
}

const HEIGHTS = [2160, 1440, 1080, 720, 540, 480, 360, 240];

/** Höchste Auflösung, bei der die Datenrate noch für ein sauberes Bild reicht (Bits pro Pixel ≥ 0,05) */
function pickSize(info: Info, bps: number, fps: number) {
    const short = Math.min(info.width, info.height);
    for (const h of [short, ...HEIGHTS.filter(x => x < short)]) {
        const scale = h / short;
        const w = info.width * scale, hh = info.height * scale;
        if (bps / (w * hh * fps) >= 0.05 || h === 240) return h === short ? null : scale;
    }
    return null;
}

async function encodeVideo(job: Job, bin: string, src: string, target: number) {
    const e = await env();
    const info = await probe(bin, src);
    if (!(info.duration > 0)) throw new Error("unreadable");
    let enc = await encoder(bin);
    const total = target * 8 / info.duration;
    const audioBps = !info.audio ? 0 : total > 1_500_000 ? 128_000 : total > 500_000 ? 96_000 : 64_000;
    let margin = 0.94;
    for (let pass = 1; pass <= 4; pass++) {
        job.pass = pass;
        job.progress = 0;
        const bps = total * margin - audioBps;
        if (bps < 60_000) throw new Error("tooLong");
        const fps = Math.min(info.fps || 30, bps < 1_500_000 ? 30 : 60);
        const scale = pickSize(info, bps, fps);
        const filters: string[] = [];
        if (scale) filters.push(info.width >= info.height ? "scale=-2:" + (Math.round(info.height * scale / 2) * 2) : "scale=" + (Math.round(info.width * scale / 2) * 2) + ":-2");
        if (info.fps > fps + 1) filters.push("fps=" + fps);
        const out = join(job.dir, "out-" + pass + ".mp4");
        const args = ["-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", ...(filters.length ? ["-vf", filters.join(",")] : []),
            ...encoderArgs(enc, bps, info.duration > 300), ...(info.audio ? ["-c:a", "aac", "-b:a", String(audioBps), "-ac", "2"] : ["-an"]),
            "-movflags", "+faststart", out];
        try {
            await runFfmpeg(job, bin, args, info.duration, e);
        } catch (err: any) {
            if (job.cancelled || enc === "libx264") throw err;
            enc = "libx264"; // Grafikkarte zickt (Treiber, Format) – einmal ohne versuchen
            encoderPromise = Promise.resolve(enc);
            pass--;
            continue;
        }
        const size = (await stat(out)).size;
        if (size <= target) { job.out = out; job.size = size; return; }
        margin *= (target / size) * 0.96;
        await rm(out, { force: true });
    }
    throw new Error("stillTooBig");
}

async function encodeGif(job: Job, bin: string, src: string, target: number, srcSize: number) {
    const e = await env();
    const info = await probe(bin, src).catch(() => ({ duration: 0 } as Info));
    let factor = Math.min(0.95, Math.sqrt(target / srcSize) * 0.95);
    for (let pass = 1; pass <= 6; pass++) {
        job.pass = pass;
        job.progress = 0;
        const out = join(job.dir, "out-" + pass + ".gif");
        const fps = factor < 0.45 ? "fps=15," : "";
        const vf = fps + "scale=trunc(iw*" + factor.toFixed(3) + "/2)*2:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4";
        await runFfmpeg(job, bin, ["-i", src, "-filter_complex", vf, "-loop", "0", out], info.duration, e);
        const size = (await stat(out)).size;
        if (size <= target) { job.out = out; job.size = size; return; }
        factor *= Math.sqrt(target / size) * 0.93;
        await rm(out, { force: true });
    }
    throw new Error("stillTooBig");
}

// ---- Schnittstelle für den Renderer (über native.ts) ----

export async function vcCheck() {
    return { ffmpeg: !!(await ffmpeg()), platform: process.platform };
}

/** Startet einen Auftrag. path: Datei auf der Platte (Ziehen/Auswählen), sonst data (Einfügen) */
export async function vcStart(input: { path?: string; data?: Uint8Array; name: string; kind: VcKind; target: number; }): Promise<{ id?: string; error?: string; }> {
    const bin = await ffmpeg();
    if (!bin) return { error: "noFfmpeg" };
    if (!(input.target > 100_000)) return { error: "target" };
    const dir = await mkdtemp(join(tmpdir(), "vos-compressor-"));
    const id = Math.random().toString(36).slice(2, 10);
    const job: Job = { state: "running", progress: 0, pass: 1, dir };
    jobs.set(id, job);
    (async () => {
        let src = input.path;
        if (!src || !(await stat(src).then(s => s.isFile(), () => false))) {
            if (!input.data) throw new Error("noInput");
            src = join(dir, "in" + (/\.\w{1,5}$/.exec(input.name)?.[0] ?? ""));
            await writeFile(src, input.data);
        }
        const srcSize = (await stat(src)).size;
        if (input.kind === "gif") await encodeGif(job, bin, src, input.target, srcSize);
        else await encodeVideo(job, bin, src, input.target);
        job.progress = 1;
        job.name = input.name.replace(/\.[^.]+$/, "") + (input.kind === "gif" ? ".gif" : ".mp4");
        job.state = "done";
    })().catch((err: any) => {
        job.state = job.cancelled ? "cancelled" : "error";
        job.error = job.cancelled ? undefined : (["tooLong", "stillTooBig", "unreadable", "noInput"].includes(err?.message) ? err.message : "failed");
        if (!job.cancelled) console.error("[StickerCorner] VosCompressor:", err?.message, err?.tail ?? "");
        rm(dir, { recursive: true, force: true }).catch(() => { });
    });
    return { id };
}

export function vcStatus(id: string): VcStatus | null {
    const j = jobs.get(id);
    if (!j) return null;
    return { state: j.state, progress: j.progress, pass: j.pass, error: j.error, size: j.size, name: j.name };
}

/** Holt das fertige Ergebnis ab und räumt den Auftrag weg */
export async function vcResult(id: string): Promise<Uint8Array | null> {
    const j = jobs.get(id);
    if (!j?.out || j.state !== "done") return null;
    const data = new Uint8Array(await readFile(j.out));
    jobs.delete(id);
    await rm(j.dir, { recursive: true, force: true }).catch(() => { });
    return data;
}

export function vcCancel(id: string) {
    const j = jobs.get(id);
    if (!j) return;
    j.cancelled = true;
    j.child?.kill();
    if (j.state !== "running") { jobs.delete(id); rm(j.dir, { recursive: true, force: true }).catch(() => { }); }
}

/** Windows: ffmpeg einmalig über winget (Microsoft) installieren, etwa 1–2 Minuten */
export async function vcInstallFfmpeg(): Promise<{ ok: boolean; error?: string; }> {
    if (process.platform !== "win32") return { ok: false, error: "platform" };
    try {
        await execFile("winget", ["install", "-e", "--id", "Gyan.FFmpeg", "--silent", "--accept-source-agreements", "--accept-package-agreements"],
            { windowsHide: true, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    } catch (e: any) {
        // winget meldet „schon installiert“ mit Exit ≠ 0 – danach zählt nur, ob ffmpeg jetzt da ist
        if (e?.code === "ENOENT") return { ok: false, error: "noWinget" };
    }
    ffmpegPromise = undefined;
    encoderPromise = undefined;
    return (await ffmpeg()) ? { ok: true } : { ok: false, error: "failed" };
}
