/*
 * Sticker Corner – läuft im Hauptprozess von Discord.
 * 1. Erlaubt dem Plugin, Liste und Bilder vom Sticker-Server zu laden (Content-Security-Policy).
 * 2. Update-Knopf: holt das Plugin aus dem öffentlichen GitHub-Repo und baut Vencord neu.
 *    Quelle ist fest eingetragen (REPO) – es wird nie Code von woanders geladen.
 */

import { CspPolicies, ImageSrc } from "@main/csp";
import { execFile as cpExecFile } from "child_process";
import { IpcMainInvokeEvent } from "electron";
import { cp, rm, stat } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { promisify } from "util";

import * as Cap from "./captionsNative";
import * as Clip from "./clipNative";
import * as VFX from "./voiceFxNative";
import * as VC from "./vosCompressorNative";

// Nur diese beiden Adressen darf das Plugin laden – sonst nichts.
CspPolicies["stickers.verfremdet.com"] = ImageSrc;
CspPolicies["stickers.finalstate.de"] = ImageSrc;

const REPO = "https://github.com/verfremdet/sticker-corner";
const execFile = promisify(cpExecFile);

// Wie Vencords eigener Updater: dist/ liegt im Vencord-Quellordner
const VENCORD_DIR = join(__dirname, "..");
const PLUGIN_DIR = join(VENCORD_DIR, "src", "userplugins", "stickerCorner");
const REPO_DIR = join(VENCORD_DIR, "..", "sticker-corner");

// „Zu Sticker Corner hinzufügen“ und Auto-Klauen: Bild laden (nur Discord- und GIF-Anbieter-Adressen, max. 10 MB)
const MEDIA_HOSTS = /^(cdn\.discordapp\.com|media\.discordapp\.net|images-ext-\d+\.discordapp\.net|media\.tenor\.com|c\.tenor\.com|static\.klipy\.com|media\d*\.giphy\.com|i\.giphy\.com)$/;
const MEDIA_MAX = 10 * 1024 * 1024;

export async function fetchMedia(_: IpcMainInvokeEvent, url: string): Promise<{ data?: Uint8Array; type?: string; error?: "host" | "size" | "http"; }> {
    let u: URL;
    try { u = new URL(url); } catch { return { error: "host" }; }
    if (u.protocol !== "https:" || !MEDIA_HOSTS.test(u.hostname)) return { error: "host" };
    const res = await fetch(u);
    if (!res.ok) return { error: "http" };
    if (Number(res.headers.get("content-length") ?? 0) > MEDIA_MAX) return { error: "size" };
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length > MEDIA_MAX) return { error: "size" };
    return { data, type: (res.headers.get("content-type") ?? "").split(";")[0] };
}

// VosCompressor: zu große Videos/GIFs für Discord verkleinern (Logik in vosCompressorNative.ts)
export const vcCheck = (_: IpcMainInvokeEvent) => VC.vcCheck();
export const vcStart = (_: IpcMainInvokeEvent, input: Parameters<typeof VC.vcStart>[0]) => VC.vcStart(input);
export const vcStatus = (_: IpcMainInvokeEvent, id: string) => VC.vcStatus(id);
export const vcResult = (_: IpcMainInvokeEvent, id: string) => VC.vcResult(id);
export const vcCancel = (_: IpcMainInvokeEvent, id: string) => VC.vcCancel(id);
export const vcInstallFfmpeg = (_: IpcMainInvokeEvent) => VC.vcInstallFfmpeg();

// Clip-Knopf: letzte 30 s aus Call/Stream (Logik in clipNative.ts)
export const { clipSource, clipHotkeySet, clipHotkeyWait, clipBuild, clipRead, clipCleanup, clipAudioRead, clipAudioStop } = Clip;
// Ton-Helfer: nur der Schalter „Musik“ kommt vom Renderer, exe und Argumente sind fest (Hash-Prüfung vor jedem Start)
export const clipAudioStart = (e: IpcMainInvokeEvent, opts: { music: boolean; }) => Clip.clipAudioStart(e, { music: !!opts?.music });

// Live-Untertitel: Whisper lokal, Ton der anderen per Prozess-Loopback (Logik in captionsNative.ts)
export const captionsState = (_: IpcMainInvokeEvent) => Cap.captionsState();
export const captionsInstall = (e: IpcMainInvokeEvent, input: { model: Cap.ModelId; gpu: boolean; }) => Cap.captionsInstall(e, input);
export const captionsCancelInstall = (_: IpcMainInvokeEvent) => Cap.captionsCancelInstall();
export const captionsEngineStart = (e: IpcMainInvokeEvent, input: { model: Cap.ModelId; language: string; gpu: boolean; }) => Cap.captionsEngineStart(e, input);
export const captionsEngineStop = (_: IpcMainInvokeEvent) => Cap.captionsEngineStop();
export const captionsRemoteStart = (_: IpcMainInvokeEvent) => Cap.captionsRemoteStart();
export const captionsRemoteStop = (_: IpcMainInvokeEvent) => Cap.captionsRemoteStop();
export const captionsTranscribe = (e: IpcMainInvokeEvent, req: { pcm?: Float32Array; fromMs?: number; toMs?: number; language?: string; }) => Cap.captionsTranscribe(e, req);
export const captionsSummarize = (e: IpcMainInvokeEvent, input: { transcript: string; lang: "de" | "en"; }) => Cap.captionsSummarize(e, input);
export const captionsPing = (_: IpcMainInvokeEvent) => Cap.captionsPing();

// Stimmverzerrer: virtuelles Kabel installieren (Logik in voiceFxNative.ts)
export const vfxInstallCable = (_: IpcMainInvokeEvent) => VFX.vfxInstallCable();

const exists = (p: string) => stat(p).then(() => true, () => false);

/*
 * macOS/Linux: Aus dem Dock gestartet kennt Discord nur /usr/bin:/bin – node aus Homebrew, nvm
 * oder Volta wird dann nicht gefunden ("spawn node ENOENT"). Darum: PATH der Login-Shell holen
 * und die üblichen Ordner anhängen.
 */
let toolEnv: Promise<NodeJS.ProcessEnv> | undefined;
function getEnv() {
    return toolEnv ??= (async () => {
        if (process.platform === "win32") return process.env;
        let shellPath = "";
        try {
            const { stdout } = await execFile(process.env.SHELL || "/bin/zsh",
                ["-ilc", 'printf "\\n__SC__%s__SC__\\n" "$PATH"'], { timeout: 8000 });
            shellPath = /__SC__(.*?)__SC__/.exec(stdout)?.[1] ?? "";
        } catch { /* Shell antwortet nicht – die festen Ordner unten reichen meist */ }
        const home = homedir();
        const dirs = ["/opt/homebrew/bin", "/usr/local/bin", join(home, ".volta", "bin"), join(home, ".local", "bin"), "/usr/bin", "/bin"];
        return { ...process.env, PATH: [shellPath, process.env.PATH, ...dirs].filter(Boolean).join(":") };
    })();
}

const run = async (cmd: string, args: string[], cwd?: string) =>
    execFile(cmd, args, { cwd, windowsHide: true, env: await getEnv(), maxBuffer: 16 * 1024 * 1024 });
const git = (...args: string[]) => run("git", args, REPO_DIR);

export async function update(_: IpcMainInvokeEvent): Promise<{ ok: boolean; error?: string; }> {
    try {
        if (!await exists(PLUGIN_DIR))
            return { ok: false, error: "Diese Installation wurde nicht mit dem Sticker-Corner-Installer gemacht. Bitte den Installer nochmal ausführen." };

        // 1. Plugin-Code von GitHub holen (eigener Klon neben Vencord)
        if (await exists(join(REPO_DIR, ".git"))) {
            const origin = (await git("remote", "get-url", "origin")).stdout.trim().replace(/\.git$/, "");
            if (origin !== REPO) return { ok: false, error: `Unerwartete Quelle: ${origin}` };
            await git("fetch", "--depth", "1", "origin", "main");
            await git("reset", "--hard", "origin/main");
        } else {
            await run("git", ["clone", "--depth", "1", REPO, REPO_DIR]);
        }

        const source = join(REPO_DIR, "plugin", "stickerCorner");
        if (!await exists(join(source, "index.tsx"))) return { ok: false, error: "Plugin im Repo nicht gefunden" };

        // 2. Plugin austauschen
        await rm(PLUGIN_DIR, { recursive: true, force: true });
        await cp(source, PLUGIN_DIR, { recursive: true });

        // 3. Vencord neu bauen (wie Vencords Updater)
        const res = await run("node", ["scripts/build/build.mjs"], VENCORD_DIR);
        if (res.stderr.includes("Build failed")) return { ok: false, error: "Bauen fehlgeschlagen" };

        return { ok: true };
    } catch (e: any) {
        if (e?.code === "ENOENT")
            return { ok: false, error: `„${e.path ?? "git/node"}“ wurde nicht gefunden. Bitte den Installationsbefehl nochmal ausführen.` };
        return { ok: false, error: String(e?.message ?? e).slice(0, 300) };
    }
}
