/*
 * VosCompressor im Sticker Corner
 * Ohne Nitro lehnt Discord Dateien über 20 MB ab. Stattdessen fragt Sticker Corner:
 * „Mit VosCompressor verkleinern?“ – Bilder macht der Renderer (Canvas), Videos und GIFs ffmpeg im Hauptprozess.
 * Danach gehen die kleinen Dateien ganz normal in Discords Upload (wie vorher ausgewählt).
 */

import { PluginNative } from "@utils/types";
import { RenderModalProps } from "@vencord/discord-types";
import { filters, mapMangledModuleLazy } from "@webpack";
import { Modal, openModal, showToast, UploadHandler, useEffect, useRef, useState, UserStore } from "@webpack/common";

import { lang } from "./i18n";
import { settings } from "./settings";
import { cl } from "./StickerCorner";
import { compressImage } from "./vosCompressorImage";

const Native = VencordNative.pluginHelpers.StickerCorner as PluginNative<typeof import("./native")>;

// Discords eigene Grenze je Server (Boost-Stufen); ohne Nitro mindestens 20 MiB
const SizeLimits = mapMangledModuleLazy('location:"uploadSumTooLarge"', {
    maxUpload: filters.byCode(".getUserMaxFileSize("),
});
const BASE_LIMIT = 0x1400000;

export function limitFor(guildId: string | null | undefined) {
    try { return Math.max(BASE_LIMIT, SizeLimits.maxUpload(guildId ?? null) || 0); } catch { return BASE_LIMIT; }
}

const de = () => lang() === "de";
const mb = (b: number) => (b / 1024 / 1024).toLocaleString(de() ? "de-DE" : "en-US", { maximumFractionDigits: b < 100 * 1024 * 1024 ? 1 : 0 }) + " MB";
const TXT = {
    title: () => de() ? "Zu groß für Discord" : "Too big for Discord",
    intro: (limit: string) => de()
        ? "Ohne Nitro gehen bei Discord höchstens " + limit + " pro Datei. VosCompressor macht sie passend klein, das Original bleibt unverändert."
        : "Without Nitro, Discord allows at most " + limit + " per file. VosCompressor shrinks it to fit, your original stays untouched.",
    shrink: () => de() ? "Mit VosCompressor verkleinern" : "Shrink with VosCompressor",
    cancel: () => de() ? "Abbrechen" : "Cancel",
    close: () => de() ? "Schließen" : "Close",
    always: () => de() ? "Nicht mehr fragen, immer automatisch verkleinern" : "Don't ask again, always shrink automatically",
    working: () => de() ? "Wird verkleinert …" : "Shrinking …",
    pass: (n: number) => de() ? "Durchgang " + n + ": noch etwas kleiner" : "Pass " + n + ": a bit smaller",
    waiting: () => de() ? "wartet" : "waiting",
    done: (a: string, b: string) => de() ? "VosCompressor: " + a + " → " + b : "VosCompressor: " + a + " → " + b,
    needFfmpeg: () => de()
        ? "Für Videos und GIFs braucht VosCompressor ffmpeg (kostenlos). Einmal installieren dauert etwa 1–2 Minuten."
        : "For videos and GIFs VosCompressor needs ffmpeg (free). Installing it once takes about 1–2 minutes.",
    needFfmpegMac: () => de()
        ? "Für Videos und GIFs braucht VosCompressor ffmpeg. Im Terminal: brew install ffmpeg – danach nochmal hochladen."
        : "For videos and GIFs VosCompressor needs ffmpeg. In Terminal: brew install ffmpeg – then upload again.",
    install: () => de() ? "ffmpeg installieren" : "Install ffmpeg",
    installing: () => de() ? "ffmpeg wird installiert … (etwa 1–2 Minuten)" : "Installing ffmpeg … (about 1–2 minutes)",
    errors: {
        tooLong: () => de() ? "Das Video ist zu lang für diese Größe. Schneide es kürzer (etwa unter 10 Minuten)." : "The video is too long for this size. Trim it (roughly under 10 minutes).",
        stillTooBig: () => de() ? "Ging nicht klein genug, ohne dass es unbrauchbar aussieht." : "Couldn't get it small enough without ruining it.",
        unreadable: () => de() ? "Die Datei ließ sich nicht lesen." : "Couldn't read the file.",
        noWinget: () => de() ? "winget fehlt. Installiere ffmpeg von ffmpeg.org und lade nochmal hoch." : "winget is missing. Install ffmpeg from ffmpeg.org and upload again.",
        failed: () => de() ? "Verkleinern hat nicht geklappt." : "Shrinking didn't work.",
    } as Record<string, () => string>,
};

type Kind = "image" | "video" | "gif";
function kindOf(f: File): Kind | null {
    const t = f.type.toLowerCase(), n = f.name.toLowerCase();
    if (t === "image/gif" || n.endsWith(".gif")) return "gif";
    if (t.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv|avi|wmv|flv|ts|mts|m2ts)$/.test(n)) return "video";
    if (/^image\/(jpeg|png|webp|bmp|avif)$/.test(t) || /\.(jpe?g|png|webp|bmp|avif)$/.test(n)) return "image";
    return null;
}

interface Item { file: File; kind: Kind; big: boolean; progress: number; pass: number; out?: File; }

function filePath(f: File): string | undefined {
    try {
        const p = (f as any).path || (window as any).DiscordNative?.fileManager?.getPathForFile?.(f);
        return typeof p === "string" && p ? p : undefined;
    } catch { return undefined; }
}

const VosIcon = () => (
    <svg className={cl("vc-icon")} viewBox="0 0 512 512" aria-hidden="true">
        <defs>
            <linearGradient id="vc-sc-vc-t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#1a1a20" /><stop offset="1" stopColor="#0b0b0e" /></linearGradient>
            <linearGradient id="vc-sc-vc-v" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#c4baff" /><stop offset="1" stopColor="#8e7cff" /></linearGradient>
        </defs>
        <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#vc-sc-vc-t)" />
        <polygon fill="url(#vc-sc-vc-v)" points="92,140 150,140 216,256 150,372 92,372 158,256" />
        <polygon fill="url(#vc-sc-vc-v)" points="420,140 362,140 296,256 362,372 420,372 354,256" />
        <rect x="238" y="172" width="36" height="168" rx="18" fill="#ededf2" />
    </svg>
);

type Phase = "ask" | "work" | "ffmpeg" | "installing" | "error";

function CompressModal({ files, limit, upload, auto, modalProps }: {
    files: File[]; limit: number; upload(files: File[]): void; auto: boolean; modalProps: RenderModalProps;
}) {
    const target = Math.floor(limit * 0.98);
    const [items, setItems] = useState<Item[]>(() => files.map(file => ({ file, kind: kindOf(file)!, big: file.size > limit, progress: 0, pass: 1 })));
    const [phase, setPhase] = useState<Phase>("ask");
    const [error, setError] = useState("");
    const [always, setAlways] = useState(false);
    const jobs = useRef(new Set<string>());
    const alive = useRef(true);

    // Fenster zu (X, Esc, Abbrechen) → laufende ffmpeg-Aufträge stoppen
    useEffect(() => () => { alive.current = false; for (const id of jobs.current) Native.vcCancel(id); }, []);
    useEffect(() => { if (auto) start(); }, []);

    const patch = (i: number, p: Partial<Item>) => setItems(list => list.map((it, k) => k === i ? { ...it, ...p } : it));

    async function shrinkOne(it: Item, i: number): Promise<File> {
        if (it.kind === "image") return compressImage(it.file, target, p => patch(i, { progress: p }));
        const path = filePath(it.file);
        const res = await Native.vcStart({ path, data: path ? undefined : new Uint8Array(await it.file.arrayBuffer()), name: it.file.name, kind: it.kind, target });
        if (!res.id) throw new Error(res.error ?? "failed");
        jobs.current.add(res.id);
        while (alive.current) {
            await new Promise(r => setTimeout(r, 400));
            const s = await Native.vcStatus(res.id);
            if (!s) throw new Error("failed");
            patch(i, { progress: s.progress, pass: s.pass });
            if (s.state === "done") {
                const data = await Native.vcResult(res.id);
                jobs.current.delete(res.id);
                if (!data) throw new Error("failed");
                return new File([new Uint8Array(data)], s.name ?? it.file.name, { type: it.kind === "gif" ? "image/gif" : "video/mp4" });
            }
            if (s.state !== "running") { jobs.current.delete(res.id); throw new Error(s.error ?? "failed"); }
        }
        throw new Error("cancelled");
    }

    async function start() {
        if (always) settings.store.compressor = "auto";
        if (items.some(it => it.big && it.kind !== "image") && !(await Native.vcCheck()).ffmpeg) { setPhase("ffmpeg"); return; }
        setPhase("work");
        try {
            const out: File[] = [];
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (!it.big) { out.push(it.file); continue; }
                const f = await shrinkOne(it, i);
                if (f.size > limit) throw new Error("stillTooBig"); // nie etwas über dem Limit abgeben
                patch(i, { progress: 1, out: f });
                out.push(f);
            }
            if (!alive.current) return;
            const before = items.filter(it => it.big).reduce((s, it) => s + it.file.size, 0);
            const after = out.reduce((s, f, i) => s + (items[i].big ? f.size : 0), 0);
            showToast({ text: TXT.done(mb(before), mb(after)), variant: "success" } as any);
            modalProps.onClose();
            upload(out);
        } catch (e: any) {
            if (!alive.current || e?.message === "cancelled") return;
            console.error("[StickerCorner] VosCompressor:", e);
            setError((TXT.errors[e?.message] ?? TXT.errors.failed)());
            setPhase("error");
        }
    }

    async function install() {
        setPhase("installing");
        const r = await Native.vcInstallFfmpeg();
        if (!alive.current) return;
        if (r.ok) start();
        else { setError((TXT.errors[r.error ?? "failed"] ?? TXT.errors.failed)()); setPhase("error"); }
    }

    const mac = navigator.platform.toLowerCase().includes("mac");
    const actions =
        phase === "ask" ? [
            { text: TXT.cancel(), variant: "secondary", onClick: () => modalProps.onClose() },
            { text: TXT.shrink(), variant: "primary", onClick: start },
        ] : phase === "ffmpeg" && !mac ? [
            { text: TXT.cancel(), variant: "secondary", onClick: () => modalProps.onClose() },
            { text: TXT.install(), variant: "primary", onClick: install },
        ] : phase === "work" || phase === "installing" ? [
            { text: TXT.cancel(), variant: "secondary", onClick: () => modalProps.onClose() },
        ] : [
            { text: TXT.close(), variant: "primary", onClick: () => modalProps.onClose() },
        ];

    return (
        <Modal {...modalProps} title={TXT.title()} actions={actions as any}>
            <div className={cl("vc-body")}>
                <div className={cl("vc-brand")}><VosIcon /><span>VosCompressor</span></div>
                <div className={cl("vc-files")}>
                    {items.filter(it => it.big).map(it => {
                        const i = items.indexOf(it);
                        const running = phase === "work" && !it.out;
                        return (
                            <div key={i} className={cl("vc-file")}>
                                <div className={cl("vc-row")}>
                                    <span className={cl("vc-name")} title={it.file.name}>{it.file.name}</span>
                                    <span className={cl("vc-size")}>
                                        {mb(it.file.size)} → {it.out ? mb(it.out.size) : "≤ " + mb(limit)}
                                    </span>
                                </div>
                                {phase === "work" && (
                                    <>
                                        <div className={cl("vc-bar")}><div className={cl("vc-fill")} style={{ width: Math.round((it.out ? 1 : it.progress) * 100) + "%" }} /></div>
                                        {running && it.pass > 1 && <div className={cl("vc-note")}>{TXT.pass(it.pass)}</div>}
                                    </>
                                )}
                            </div>
                        );
                    })}
                </div>
                {phase === "ask" && (
                    <>
                        <div className={cl("vc-text")}>{TXT.intro(mb(limit))}</div>
                        <label className={cl("vc-check")}>
                            <input type="checkbox" checked={always} onChange={e => setAlways(e.currentTarget.checked)} />
                            {TXT.always()}
                        </label>
                    </>
                )}
                {phase === "ffmpeg" && <div className={cl("vc-text")}>{mac ? TXT.needFfmpegMac() : TXT.needFfmpeg()}</div>}
                {phase === "installing" && <div className={cl("vc-text")}>{TXT.installing()}</div>}
                {phase === "error" && <div className={cl("vc-error")}>{error}</div>}
            </div>
        </Modal>
    );
}

/**
 * Aus dem Patch in Discords promptToUpload: true = wir übernehmen (Fenster offen), false = Discord macht weiter wie immer.
 * args sind die Original-Argumente (files, channel, draftType, options).
 */
export function handleTooLarge(files: File[], args: IArguments): boolean {
    try {
        const mode = settings.store.compressor;
        if (mode === "off") return false;
        if (UserStore.getCurrentUser()?.premiumType) return false; // nur ohne Nitro
        const [, channel, draftType, options] = Array.from(args);
        const limit = limitFor(channel?.getGuildId?.() ?? channel?.guild_id);
        const list = Array.from(files);
        const big = list.filter(f => f.size > limit);
        // nur wenn eine Datei zu groß ist (nicht die Gesamtsumme) und wir jede davon verkleinern können
        if (!big.length || big.some(f => !kindOf(f))) return false;
        openModal(props => (
            <CompressModal
                files={list}
                limit={limit}
                auto={mode === "auto"}
                upload={out => (UploadHandler.promptToUpload as any)(out, channel, draftType, options)}
                modalProps={props}
            />
        ));
        return true;
    } catch (e) {
        console.error("[StickerCorner] VosCompressor:", e);
        return false;
    }
}
