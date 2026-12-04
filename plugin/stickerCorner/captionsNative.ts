/*
 * Live-Untertitel – Hauptprozess.
 * 1. Whisper lokal: whisper.cpp (MIT) als fertiges Paket von GitHub (Windows) bzw. Homebrew (Mac), Modell von
 *    Hugging Face. Quellen fest eingetragen, jede Datei mit SHA-256 geprüft, bevor sie benutzt wird.
 *    Windows: whisper-server.exe bleibt während des Calls geladen (Modell nur einmal laden), Anfragen über 127.0.0.1.
 *    Mac: Homebrew baut whisper.cpp ohne Server (WHISPER_BUILD_SERVER=OFF) → whisper-cli je Stück (Metal auf Apple Silicon).
 * 2. Ton der anderen (nur Windows): vos-clip-audio.exe (tools/clipAudio) nimmt per Prozess-Loopback nur Discords
 *    Prozessbaum auf (--others off) – egal auf welches Ausgabegerät Discord spielt. Discord spielt die eigene Stimme
 *    nicht ab, der Strom enthält also nur die anderen. 48 kHz Stereo → 16 kHz mono in einen 90-s-Puffer mit Uhrzeit.
 *    Der Renderer schickt nur Zeitfenster („Noah sprach 12:01:03,2–12:01:07,9“), der Ton verlässt den Hauptprozess nicht.
 * 3. Zusammenfassung: Ollama auf diesem PC (127.0.0.1:11434), falls installiert – sonst macht der Renderer eine
 *    Kurzfassung ohne KI.
 * Nichts davon geht an einen Server im Netz; heruntergeladen wird nur Programm und Modell (einmalig).
 */

import { ChildProcess, execFile as cpExecFile, spawn } from "child_process";
import { createHash } from "crypto";
import { createWriteStream, existsSync } from "fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "fs/promises";
import { createServer } from "net";
import { cpus, homedir, tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";

import { Decimator, normalize, PcmRing, rmsDb, SILENT_DB, wav16 } from "./captionsCore";
import { clipAudioEnsureExe } from "./clipNative";
import { env } from "./vosCompressorNative";

const execFile = promisify(cpExecFile);

// ---------- Quellen (fest, mit Prüfsumme) ----------

const WHISPER_TAG = "b5907"; // whisper.cpp 1.9.6, 20.11.2026
const GH = "https://github.com/ggml-org/whisper.cpp/releases/download/" + WHISPER_TAG + "/";

export type RuntimeId = "cpu" | "cuda" | "arm64";
const RUNTIMES: Record<RuntimeId, { file: string; sha256: string; bytes: number; }> = {
    cpu: { file: "whisper-bin-x64.zip", sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b", bytes: 9168428 },
    cuda: { file: "whisper-bin-win-cuda-12.4.0-x64.zip", sha256: "34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039", bytes: 735571214 },
    arm64: { file: "whisper-bin-win-cpu-arm64.zip", sha256: "4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd", bytes: 4379517 },
};

const HF = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/";
export type ModelId = "base" | "small" | "turbo";
export const MODELS: Record<ModelId, { file: string; sha256: string; bytes: number; }> = {
    base: { file: "ggml-base-q5_1.bin", sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898", bytes: 59707625 },
    small: { file: "ggml-small-q5_1.bin", sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb", bytes: 190085487 },
    turbo: { file: "ggml-large-v3-turbo-q5_0.bin", sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2", bytes: 574041195 },
};
const isModel = (m: any): m is ModelId => m === "base" || m === "small" || m === "turbo";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

export function baseDir() {
    if (IS_WIN) return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "VosStickerCorner", "whisper");
    if (IS_MAC) return join(homedir(), "Library", "Application Support", "VosStickerCorner", "whisper");
    return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "VosStickerCorner", "whisper");
}
const runtimeDir = (r: RuntimeId) => join(baseDir(), WHISPER_TAG + "-" + r);
const modelPath = (m: ModelId) => join(baseDir(), "models", MODELS[m].file);

/** Architektur von Windows (nicht von Discord: ein 32-bit-Discord auf 64-bit-Windows nimmt trotzdem das x64-Paket) */
function winArch(): "x64" | "arm64" {
    const a = (process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE || process.arch).toUpperCase();
    return a.includes("ARM64") ? "arm64" : "x64";
}
/** NVIDIA-Treiber mit CUDA da? (nvcuda.dll liegt nur mit NVIDIA-Treiber in System32) */
function hasNvidia() {
    if (!IS_WIN) return false;
    return existsSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "nvcuda.dll"));
}

/** whisper-server.exe im Paket-Ordner (liegt unter Release/) */
async function findInDir(dir: string, name: string, depth = 3): Promise<string | null> {
    try {
        for (const e of await readdir(dir, { withFileTypes: true })) {
            const p = join(dir, e.name);
            if (e.isFile() && e.name.toLowerCase() === name) return p;
            if (e.isDirectory() && depth > 0) { const f = await findInDir(p, name, depth - 1); if (f) return f; }
        }
    } catch { }
    return null;
}
const serverExe = (r: RuntimeId) => findInDir(runtimeDir(r), "whisper-server.exe");

/** Mac/Linux: whisper-cli aus Homebrew oder dem PATH */
async function findCli(): Promise<string | null> {
    const e = await env();
    const dirs = (e.PATH ?? "").split(":").concat(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]);
    for (const d of dirs) {
        if (!d) continue;
        for (const n of ["whisper-cli", "whisper-cpp"]) { const p = join(d, n); if (existsSync(p)) return p; }
    }
    return null;
}
async function findBrew(): Promise<string | null> {
    for (const p of ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]) if (existsSync(p)) return p;
    return null;
}

// ---------- Herunterladen ----------

async function download(url: string, dest: string, sha: string, bytes: number, onProgress: (p: number) => void, signal: AbortSignal) {
    await mkdir(join(dest, ".."), { recursive: true });
    const tmp = dest + ".part";
    const res = await fetch(url, { signal, redirect: "follow" });
    if (!res.ok || !res.body) throw new Error("download");
    const total = Number(res.headers.get("content-length")) || bytes;
    const hash = createHash("sha256");
    const out = createWriteStream(tmp);
    let got = 0;
    try {
        const reader = res.body.getReader();
        for (; ;) {
            const { done, value } = await reader.read();
            if (done) break;
            hash.update(value);
            got += value.length;
            if (!out.write(value)) await new Promise(r => out.once("drain", r));
            onProgress(Math.min(1, got / total));
        }
        await new Promise<void>((resolve, reject) => { out.once("error", reject); out.end(() => resolve()); });
    } catch (e) {
        out.destroy();
        await rm(tmp, { force: true }).catch(() => { });
        throw signal.aborted ? new Error("cancelled") : e;
    }
    if (hash.digest("hex") !== sha) {
        await rm(tmp, { force: true }).catch(() => { });
        throw new Error("hash");
    }
    await rm(dest, { force: true }).catch(() => { });
    await rename(tmp, dest);
}

async function unzip(zip: string, dir: string) {
    await rm(dir, { recursive: true, force: true }).catch(() => { });
    await mkdir(dir, { recursive: true });
    const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    try {
        // Windows 10 ab 1803 hat bsdtar, das ZIP kann – schneller als Expand-Archive bei 700 MB
        await execFile(tar, ["-xf", zip, "-C", dir], { windowsHide: true, timeout: 10 * 60_000 });
    } catch {
        const q = (s: string) => "'" + s.replace(/'/g, "''") + "'";
        await execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
            "Expand-Archive -LiteralPath " + q(zip) + " -DestinationPath " + q(dir) + " -Force"], { windowsHide: true, timeout: 15 * 60_000 });
    }
}

export interface InstallState { state: "running" | "done" | "error" | "cancelled"; step: "runtime" | "model" | "brew"; progress: number; error?: string; }
let job: (InstallState & { ctrl: AbortController; }) | null = null;

/**
 * Lädt, was fehlt: Laufzeit (Windows: Paket CPU/CUDA/ARM; Mac: brew install whisper-cpp) und das Modell.
 * Läuft im Hintergrund; den Stand holt der Renderer mit captionsState().job.
 */
export function captionsInstall(_: unknown, input: { model: ModelId; gpu: boolean; }): { ok: boolean; error?: string; } {
    if (job?.state === "running") return { ok: false, error: "busy" };
    if (!isModel(input?.model)) return { ok: false, error: "model" };
    const ctrl = new AbortController();
    const j = job = { state: "running", step: "runtime", progress: 0, ctrl } as InstallState & { ctrl: AbortController; };
    (async () => {
        if (IS_WIN) {
            const rt: RuntimeId = winArch() === "arm64" ? "arm64" : input.gpu && hasNvidia() ? "cuda" : "cpu";
            if (!await serverExe(rt)) {
                const r = RUNTIMES[rt];
                const zip = join(baseDir(), "dl", r.file);
                await download(GH + r.file, zip, r.sha256, r.bytes, p => { j.progress = p * 0.95; }, ctrl.signal);
                if (ctrl.signal.aborted) throw new Error("cancelled");
                j.progress = 0.97;
                await unzip(zip, runtimeDir(rt));
                await rm(zip, { force: true }).catch(() => { });
                if (!await serverExe(rt)) throw new Error("unpack");
            }
        } else if (!await findCli()) {
            if (!IS_MAC) throw new Error("platform");
            const brew = await findBrew();
            if (!brew) throw new Error("noBrew");
            j.step = "brew"; j.progress = 0.3;
            // Homebrew-Formel „whisper.cpp“ (früher whisper-cpp), baut whisper-cli mit Metal, aber ohne whisper-server
            await execFile(brew, ["install", "whisper.cpp"], { env: { ...(await env()), HOMEBREW_NO_AUTO_UPDATE: "1" }, timeout: 20 * 60_000, maxBuffer: 32 * 1024 * 1024 });
            if (!await findCli()) throw new Error("brewFailed");
        }
        j.step = "model"; j.progress = 0;
        const m = MODELS[input.model];
        if (!existsSync(modelPath(input.model))) {
            await download(HF + m.file, modelPath(input.model), m.sha256, m.bytes, p => { j.progress = p; }, ctrl.signal);
        }
        j.progress = 1;
        j.state = "done";
    })().catch((e: any) => {
        j.state = ctrl.signal.aborted ? "cancelled" : "error";
        j.error = ctrl.signal.aborted ? undefined : (["download", "hash", "unpack", "noBrew", "brewFailed", "platform"].includes(e?.message) ? e.message : "failed");
        if (!ctrl.signal.aborted) console.error("[StickerCorner] Untertitel: Installation:", e?.message ?? e);
    });
    return { ok: true };
}

export function captionsCancelInstall() {
    if (job?.state === "running") job.ctrl.abort();
}

// ---------- Whisper starten ----------

type Engine =
    | { kind: "server"; proc: ChildProcess; port: number; runtime: RuntimeId; model: ModelId; lang: string; }
    | { kind: "cli"; bin: string; model: ModelId; lang: string; };
let engine: Engine | null = null;
let starting: Promise<StartResult> | null = null;

export interface StartResult { ok: boolean; error?: "noRuntime" | "noModel" | "failed" | "platform"; gpu?: boolean; fellBack?: boolean; }

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const s = createServer();
        s.unref();
        s.on("error", reject);
        s.listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
    });
}

const threads = (rt: RuntimeId) => rt === "cuda" ? 4 : Math.max(2, Math.min(8, cpus().length - 2));
const langArg = (l: string) => /^(de|en|auto)$/.test(l) ? l : "auto";

/**
 * Argumente für whisper-server (b5907). Nur Schalter, die examples/server/server.cpp dieser Version kennt – ein
 * unbekannter Schalter beendet den Server sofort („error: unknown argument“, exit 0). Kein -nc: den Schalter gibt es
 * im Server nicht, no_context ist dort schon Standard (true). Geprüft in tests/captions/native.test.mjs.
 */
export function serverArgs(rt: RuntimeId, model: ModelId, lang: string, port: number): string[] {
    const args = ["-m", modelPath(model), "--host", "127.0.0.1", "--port", String(port), "-t", String(threads(rt)),
        "-l", langArg(lang), "-sns", "-nth", "0.6"];
    if (rt !== "cuda") args.push("-ng");
    return args;
}

/** Argumente für whisper-cli (Mac, je Stück) – nur Schalter aus examples/cli/cli.cpp */
export function cliArgs(model: ModelId, wavFile: string, lang: string): string[] {
    return ["-m", modelPath(model), "-f", wavFile, "-l", langArg(lang), "-nt", "-np", "-sns", "-nth", "0.6",
        "-t", String(Math.max(2, Math.min(8, cpus().length - 2)))];
}

/** whisper-server starten und warten, bis das Modell geladen ist (/health = ok). null = ging nicht */
async function startServer(rt: RuntimeId, model: ModelId, lang: string): Promise<Engine | null> {
    const exe = await serverExe(rt);
    if (!exe) return null;
    const port = await freePort();
    const args = serverArgs(rt, model, lang, port);
    let proc: ChildProcess;
    try {
        proc = spawn(exe, args, { cwd: join(exe, ".."), windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    } catch (e: any) {
        console.error("[StickerCorner] Untertitel: Whisper-Start:", e?.message ?? e);
        return null;
    }
    let tail = "", dead = false;
    proc.stderr!.on("data", d => { tail = (tail + d).slice(-4000); });
    proc.on("error", () => { dead = true; });
    proc.on("exit", () => { dead = true; if (engine?.kind === "server" && engine.proc === proc) engine = null; });
    const until = Date.now() + 120_000; // großes Modell auf langsamer Platte
    while (Date.now() < until && !dead) {
        await new Promise(r => setTimeout(r, 400));
        try {
            const r = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(2000) });
            if (r.ok) return { kind: "server", proc, port, runtime: rt, model, lang };
        } catch { }
    }
    console.error("[StickerCorner] Untertitel: whisper-server kam nicht hoch (" + rt + "):", tail.slice(-1500));
    try { proc.kill(); } catch { }
    return null;
}

export function captionsEngineStart(_: unknown, input: { model: ModelId; language: string; gpu: boolean; }): Promise<StartResult> {
    touch();
    return starting ??= (async (): Promise<StartResult> => {
        if (!isModel(input?.model)) return { ok: false, error: "noModel" };
        if (!existsSync(modelPath(input.model))) return { ok: false, error: "noModel" };
        const lang = langArg(input.language);
        if (IS_WIN) {
            const want: RuntimeId[] = winArch() === "arm64" ? ["arm64"] : input.gpu && hasNvidia() ? ["cuda", "cpu"] : ["cpu", "cuda"];
            const have: RuntimeId[] = [];
            for (const r of want) if (await serverExe(r)) have.push(r);
            if (!have.length) return { ok: false, error: "noRuntime" };
            if (engine?.kind === "server" && engine.model === input.model && engine.lang === lang && engine.runtime === have[0]) return { ok: true, gpu: engine.runtime === "cuda" };
            await captionsEngineStop();
            for (const r of have) {
                const e = await startServer(r, input.model, lang);
                if (e) { engine = e; return { ok: true, gpu: r === "cuda", fellBack: r !== have[0] }; }
            }
            return { ok: false, error: "failed" };
        }
        const bin = await findCli();
        if (!bin) return { ok: false, error: IS_MAC ? "noRuntime" : "platform" };
        engine = { kind: "cli", bin, model: input.model, lang };
        return { ok: true, gpu: IS_MAC && process.arch === "arm64" };
    })().finally(() => { starting = null; });
}

export async function captionsEngineStop() {
    const e = engine;
    engine = null;
    if (e?.kind === "server") { try { e.proc.kill(); } catch { } }
}

// ---------- Erkennen ----------

let queue: Promise<unknown> = Promise.resolve();
let lastUse = Date.now();
const touch = () => { lastUse = Date.now(); };

export interface TranscribeResult { text?: string; skipped?: "noAudio" | "silent"; error?: "noEngine" | "failed"; ms?: number; }

async function runServer(e: Extract<Engine, { kind: "server"; }>, wav: Uint8Array, lang: string): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([wav as BlobPart], { type: "audio/wav" }), "a.wav");
    form.append("response_format", "json");
    form.append("temperature", "0.0");
    form.append("temperature_inc", "0.2");
    form.append("no_timestamps", "true");
    form.append("suppress_nst", "true");
    form.append("language", langArg(lang));
    const r = await fetch("http://127.0.0.1:" + e.port + "/inference", { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
    const body = await r.text();
    if (!r.ok) throw new Error("http " + r.status + " " + body.slice(0, 200));
    try {
        const j = JSON.parse(body);
        if (typeof j.text === "string") return j.text;
        if (Array.isArray(j.segments)) return j.segments.map((s: any) => s.text ?? "").join(" ");
        if (j.error) throw new Error(String(j.error));
        return "";
    } catch (err) {
        if (err instanceof SyntaxError) return body; // response_format text
        throw err;
    }
}

async function runCli(e: Extract<Engine, { kind: "cli"; }>, wav: Uint8Array, lang: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "vos-cap-"));
    try {
        const f = join(dir, "a.wav");
        await writeFile(f, wav);
        const { stdout } = await execFile(e.bin, cliArgs(e.model, f, lang), { env: await env(), timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
        return stdout;
    } finally {
        rm(dir, { recursive: true, force: true }).catch(() => { });
    }
}

/**
 * Ein Stück erkennen. Ton: entweder mitgeschickt (eigenes Mikrofon, Mac) oder als Zeitfenster aus dem Puffer der
 * anderen (Windows). Zu leise → gar nicht erst an Whisper (sonst erfindet es Sätze). Anfragen laufen nacheinander.
 */
export async function captionsTranscribe(_: unknown, req: { pcm?: Float32Array; fromMs?: number; toMs?: number; language?: string; }): Promise<TranscribeResult> {
    touch();
    let pcm: Float32Array | null = null;
    if (req?.pcm instanceof Float32Array) pcm = req.pcm;
    else if (remote && typeof req?.fromMs === "number" && typeof req?.toMs === "number") pcm = remote.ring.slice(req.fromMs, req.toMs);
    if (!pcm || pcm.length < 1600) return { skipped: "noAudio" };
    if (pcm.length > 30 * 16000) pcm = pcm.subarray(pcm.length - 30 * 16000); // Whisper sieht höchstens 30 s
    if (rmsDb(pcm) < SILENT_DB) return { skipped: "silent" };
    const wav = wav16(normalize(pcm));
    const lang = req.language ?? engine?.lang ?? "auto";
    const run = async (): Promise<TranscribeResult> => {
        const e = engine;
        if (!e) return { error: "noEngine" };
        const t = Date.now();
        try {
            const text = e.kind === "server" ? await runServer(e, wav, lang) : await runCli(e, wav, lang);
            return { text: text.trim(), ms: Date.now() - t };
        } catch (err: any) {
            console.warn("[StickerCorner] Untertitel: Erkennung:", err?.message ?? err);
            return { error: "failed" };
        }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => { });
    return p;
}

// ---------- Ton der anderen (Windows, Prozess-Loopback) ----------

let remote: { proc: ChildProcess; ring: PcmRing; dec: Decimator; ready: boolean; error?: string; } | null = null;

export type RemoteReason = "platform" | "old" | "hash" | "failed";

export async function captionsRemoteStart(): Promise<{ ok: boolean; reason?: RemoteReason; }> {
    touch();
    if (!IS_WIN) return { ok: false, reason: "platform" };
    if (remote?.ready && remote.proc.exitCode == null) return { ok: true };
    captionsRemoteStop();
    // dieselbe exe wie der Clip-Ton (SHA-256 vor jedem Start geprüft, clipNative.ts)
    const exe = await clipAudioEnsureExe();
    if (!exe) return { ok: false, reason: "hash" };
    let proc: ChildProcess;
    try {
        proc = spawn(exe, ["--include-tree", String(process.pid), "--others", "off"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e: any) {
        console.error("[StickerCorner] Untertitel: Helfer-Start:", e?.message ?? e);
        return { ok: false, reason: "failed" };
    }
    const r = remote = { proc, ring: new PcmRing(90), dec: new Decimator(), ready: false } as NonNullable<typeof remote>;
    proc.stdin!.on("error", () => { });
    let rest: Buffer | null = null;
    proc.stdout!.on("data", (b: Buffer) => {
        if (remote !== r) return;
        const now = Date.now();
        if (rest) { b = Buffer.concat([rest, b]); rest = null; }
        const whole = b.length - (b.length % 8); // ganze Stereo-Bilder (2 × f32)
        if (whole < b.length) rest = Buffer.from(b.subarray(whole));
        if (!whole) return;
        const f32 = new Float32Array(whole / 4);
        Buffer.from(f32.buffer).set(b.subarray(0, whole));
        // Der Helfer liefert fest 100 ms hinter der Uhr (tools/clipAudio/README.md)
        r.ring.push(r.dec.process(f32), now - 100);
    });
    return new Promise(resolve => {
        let buf = "";
        const timer = setTimeout(() => { if (!r.ready) { captionsRemoteStop(); resolve({ ok: false, reason: "failed" }); } }, 8000);
        proc.stderr!.on("data", d => {
            buf += d;
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
                if (line === "ready" && !r.ready) { r.ready = true; clearTimeout(timer); resolve({ ok: true }); }
                else if (line.startsWith("error")) { r.error = line; console.warn("[StickerCorner] Untertitel-Ton:", line); }
            }
        });
        proc.on("error", () => { clearTimeout(timer); if (remote === r) remote = null; resolve({ ok: false, reason: "failed" }); });
        proc.on("exit", code => {
            clearTimeout(timer);
            if (remote === r) remote = null;
            if (!r.ready) resolve({ ok: false, reason: code === 2 ? "old" : "failed" });
        });
    });
}

export function captionsRemoteStop() {
    const r = remote;
    remote = null;
    if (!r) return;
    try { r.proc.stdin?.end(); } catch { }
    setTimeout(() => { try { if (r.proc.exitCode == null) r.proc.kill(); } catch { } }, 1500);
}

// ---------- Stand ----------

export async function captionsState() {
    touch();
    const runtimes: string[] = [];
    if (IS_WIN) { for (const r of ["cpu", "cuda", "arm64"] as RuntimeId[]) if (await serverExe(r)) runtimes.push(r); }
    else if (await findCli()) runtimes.push("cli");
    const models = {} as Record<ModelId, boolean>;
    for (const m of Object.keys(MODELS) as ModelId[]) models[m] = existsSync(modelPath(m));
    return {
        platform: process.platform as string,
        arch: IS_WIN ? winArch() : process.arch,
        nvidia: hasNvidia(),
        brew: IS_MAC ? !!(await findBrew()) : false,
        runtimes,
        models,
        sizes: { cpu: RUNTIMES.cpu.bytes, cuda: RUNTIMES.cuda.bytes, arm64: RUNTIMES.arm64.bytes, base: MODELS.base.bytes, small: MODELS.small.bytes, turbo: MODELS.turbo.bytes },
        job: job ? { state: job.state, step: job.step, progress: job.progress, error: job.error } : null,
        engine: engine ? { kind: engine.kind, model: engine.model, gpu: engine.kind === "server" ? engine.runtime === "cuda" : IS_MAC && process.arch === "arm64" } : null,
        remote: remote ? { ready: remote.ready, error: remote.error ?? null, bufferedMs: remote.ring.endMs } : null,
    };
}

// ---------- Zusammenfassung über Ollama (lokal) ----------

let OLLAMA = "http://127.0.0.1:11434";

/** Läuft dieses Ollama-Modell lokal? Cloud-Modelle heißen „name:tag-cloud“ bzw. „name:cloud“ oder tragen remote_host/remote_model */
export function isLocalModel(m: any): boolean {
    const name = String(m?.name ?? m?.model ?? "");
    if (!name) return false;
    if (/(^|[:\-])cloud$/i.test(name) || /-cloud(:|$)/i.test(name)) return false;
    if (m?.remote_host || m?.remote_model || m?.details?.remote_host) return false;
    return true;
}
const PREFER = [/qwen/i, /llama3|llama-3/i, /gemma/i, /mistral/i, /phi/i];

export async function captionsSummarize(_: unknown, input: { transcript: string; lang: "de" | "en"; }): Promise<{ text?: string; model?: string; error?: "noOllama" | "failed"; }> {
    touch();
    let models: string[] = [];
    try {
        const r = await fetch(OLLAMA + "/api/tags", { signal: AbortSignal.timeout(2500) });
        const j: any = await r.json();
        // Nur Modelle auf diesem PC: Ollama-Cloud-Modelle („…:120b-cloud“, mit remote_host/remote_model) schicken den Text an ollama.com
        models = (j?.models ?? []).filter((m: any) => isLocalModel(m)).map((m: any) => String(m.name)).filter((n: string) => !/embed|whisper|vision|llava/i.test(n));
    } catch { return { error: "noOllama" }; }
    if (!models.length) return { error: "noOllama" };
    const model = PREFER.map(re => models.find(n => re.test(n))).find(Boolean) ?? models[0];
    let t = String(input?.transcript ?? "");
    if (t.length > 24000) t = t.slice(0, 8000) + "\n…\n" + t.slice(-16000); // Anfang (Thema) und Ende (Ergebnis) behalten
    const sys = input?.lang === "de"
        ? "Du fasst Protokolle von Discord-Calls zusammen. Schreibe auf Deutsch 3 bis 6 kurze Stichpunkte: wichtigste Themen, Entscheidungen, offene Fragen und wer was erledigen will. Nur was im Protokoll steht, nichts erfinden. Keine Einleitung, kein Schlusssatz."
        : "You summarize transcripts of Discord calls. Write 3 to 6 short bullet points in English: main topics, decisions, open questions and who wants to do what. Only what is in the transcript, invent nothing. No intro, no closing line.";
    try {
        const r = await fetch(OLLAMA + "/api/chat", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model, stream: false, options: { temperature: 0.2 }, messages: [{ role: "system", content: sys }, { role: "user", content: t }] }),
            signal: AbortSignal.timeout(240_000),
        });
        const j: any = await r.json();
        const text = String(j?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        return text ? { text, model } : { error: "failed" };
    } catch (e: any) {
        console.warn("[StickerCorner] Untertitel: Ollama:", e?.message ?? e);
        return { error: "failed" };
    }
}

// ---------- Aufräumen ----------

/** Der Renderer meldet sich alle 30 s, solange Untertitel laufen (Renderer neu geladen → nach 3 min alles aus) */
export function captionsPing() { touch(); }

setInterval(() => {
    if ((engine || remote) && Date.now() - lastUse > 3 * 60_000) {
        captionsRemoteStop();
        void captionsEngineStop();
    }
}, 30_000).unref?.();

// whisper-server hängt nicht an stdin – beim Beenden von Discord ausdrücklich mit beenden
process.once("exit", () => {
    try { if (engine?.kind === "server") engine.proc.kill(); } catch { }
    try { remote?.proc.kill(); } catch { }
});

/** nur für Tests: Puffer der anderen direkt füllen */
export const _test = {
    setRemote(ring: PcmRing) { remote = { proc: { exitCode: 0, kill() { }, stdin: null } as any, ring, dec: new Decimator(), ready: true }; },
    setEngine(e: Engine | null) { engine = e; },
    setOllama(url: string) { OLLAMA = url; },
    download, modelPath, runtimeDir, baseDir, stat, serverExe,
};
