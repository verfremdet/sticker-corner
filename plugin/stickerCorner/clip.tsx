/*
 * Clip-Knopf im Sticker Corner
 * Solange du in einem Call bist (und Clips an sind), hält ein Ringpuffer die letzten Sekunden bereit:
 *  - Bild: der größte sichtbare Stream bzw. die Kamera (Discords <video> mit MediaStream), sonst dein Bildschirm
 *    oder das Discord-Fenster (Einstellung)
 *  - Ton: der Ton des PCs (Windows-Loopback, enthält die Stimmen im Call) + dein Mikrofon, nur wenn Discord dich
 *    gerade sprechen lässt (SpeakingStore, also auch Push-to-Talk und Stummschaltung richtig)
 * Hotkey → Stücke zu MP4 zusammensetzen (clipNative.ts, ffmpeg) → ohne Nitro zu groß: VosCompressor (vcStart)
 * → fertig als Anhang ins Eingabefeld (Discords promptToUpload), gesendet wird erst mit Enter.
 */

import { PluginNative } from "@utils/types";
import { RenderModalProps } from "@vencord/discord-types";
import { findStoreLazy } from "@webpack";
import { ChannelStore, DraftType, Modal, openModal, SelectedChannelStore, UploadHandler, UserStore } from "@webpack/common";

import { ClipRing } from "./clipRing";
import { lang } from "./i18n";
import { onClipSettingChanged, settings, validClipHotkey } from "./settings";
import { cl } from "./StickerCorner";
import { limitFor } from "./vosCompressor";

const Native = VencordNative.pluginHelpers.StickerCorner as PluginNative<typeof import("./native")>;
const SpeakingStore = findStoreLazy("SpeakingStore");
const MediaEngineStore = findStoreLazy("MediaEngineStore");

const de = () => lang() === "de";
const isMac = () => navigator.platform.toLowerCase().includes("mac");
const mb = (b: number) => (b / 1024 / 1024).toLocaleString(de() ? "de-DE" : "en-US", { maximumFractionDigits: 1 }) + " MB";
const seconds = () => Number(settings.store.clipSeconds) || 30;
const hotkey = () => (settings.store.clipHotkey || "Alt+Shift+C").trim();

const TXT = {
    running: () => de() ? "Clip-Puffer läuft" : "Clip buffer is running",
    runningText: () => de()
        ? hotkey() + " speichert die letzten " + seconds() + " s. Die Stimmen der anderen im Call sind mit drin – teile Clips nur, wenn alle einverstanden sind."
        : hotkey() + " saves the last " + seconds() + " s. The others' voices in the call are included – only share clips if everyone agrees.",
    saving: () => de() ? "Clip wird gespeichert" : "Saving clip",
    building: () => de() ? "Stücke zusammensetzen …" : "Putting the pieces together …",
    shrinking: (l: string) => de() ? "VosCompressor macht ihn kleiner als " + l + " …" : "VosCompressor is shrinking it below " + l + " …",
    done: () => de() ? "Clip liegt im Eingabefeld" : "Clip is in the message box",
    doneText: (s: number, size: string, where: string) => de()
        ? s + " s · " + size + " · " + where + ". Mit Enter senden, mit dem X am Anhang verwerfen."
        : s + " s · " + size + " · " + where + ". Press Enter to send, or remove it with the X on the attachment.",
    error: () => de() ? "Clip ging nicht" : "Clip didn't work",
    notInCall: () => de() ? "Du bist in keinem Call. Der Clip-Puffer läuft nur in Calls." : "You're not in a call. The clip buffer only runs in calls.",
    tooEarly: () => de() ? "Der Puffer hat gerade erst angefangen. In ein paar Sekunden nochmal." : "The buffer only just started. Try again in a few seconds.",
    noChannel: () => de() ? "Öffne einen Chat, in den der Clip soll, und drück den Hotkey nochmal." : "Open the chat the clip should go to and press the hotkey again.",
    failed: () => de() ? "Zusammensetzen hat nicht geklappt. Details stehen in der Konsole (Strg+Umschalt+I)." : "Putting it together failed. Details are in the console (Ctrl+Shift+I).",
    stillTooBig: () => de() ? "Ging nicht klein genug für Discord." : "Couldn't get it small enough for Discord.",
    needFfmpeg: () => de() ? "Clips brauchen ffmpeg" : "Clips need ffmpeg",
    needFfmpegText: () => isMac()
        ? (de() ? "Im Terminal: brew install ffmpeg – danach den Hotkey nochmal drücken." : "In Terminal: brew install ffmpeg – then press the hotkey again.")
        : (de() ? "Kostenlos, einmal installieren dauert etwa 1–2 Minuten." : "Free, installing it once takes about 1–2 minutes."),
    install: () => de() ? "ffmpeg installieren" : "Install ffmpeg",
    installing: () => de() ? "ffmpeg wird installiert … (etwa 1–2 Minuten)" : "Installing ffmpeg … (about 1–2 minutes)",
    installed: () => de() ? "ffmpeg ist da. Clips gehen jetzt." : "ffmpeg is ready. Clips work now.",
    hotkeyTaken: (k: string) => de()
        ? k + " ist schon von einem anderen Programm belegt. Der Hotkey geht jetzt nur, solange Discord vorne ist. Nimm in den Einstellungen eine andere Taste (z. B. F8)."
        : k + " is already taken by another program. The hotkey now only works while Discord is in front. Pick another key in the settings (e.g. F8).",
    noSystemAudio: () => de()
        ? "Den Ton des PCs (Stimmen im Call) lässt " + (isMac() ? "macOS" : "das System") + " hier nicht mitschneiden. Clips haben Bild und dein Mikrofon."
        : (isMac() ? "macOS" : "The system") + " doesn't allow recording the computer's sound (voices in the call) here. Clips have the picture and your microphone.",
    consentTitle: () => de() ? "Clips nehmen andere mit auf" : "Clips record other people too",
    consent: () => de()
        ? "Solange du in einem Call bist, hält Sticker Corner die letzten " + seconds() + " Sekunden bereit: das Bild (Stream oder Bildschirm), den Ton des PCs mit den Stimmen der anderen und dein Mikrofon, wenn du sprichst. Gespeichert wird nur, wenn du den Hotkey drückst. Beim Verlassen oder Wechseln des Calls wird der Puffer gelöscht."
        : "While you're in a call, Sticker Corner keeps the last " + seconds() + " seconds ready: the picture (stream or screen), the computer's sound with the others' voices and your microphone while you talk. Nothing is saved until you press the hotkey. Leaving or switching the call deletes the buffer.",
    consentLaw: () => de()
        ? "Nimm nur auf und teile nur, wenn alle im Call einverstanden sind. Heimliches Aufnehmen fremder Gespräche ist in Deutschland strafbar (§ 201 StGB)."
        : "Only record and share if everyone in the call agrees. Secretly recording other people's conversations is illegal in many countries.",
    cancel: () => de() ? "Abbrechen" : "Cancel",
    confirm: () => de() ? "Verstanden, einschalten" : "Got it, turn on",
};

// ---------- Meldung: eckig, Hintergrund wie Discord, Status als Leiste links, ganzer Text ----------

type Tone = "work" | "ok" | "error" | "info";
let noteEl: HTMLDivElement | null = null;
let noteTimer: ReturnType<typeof setTimeout> | null = null;

function closeNote() {
    if (noteTimer) clearTimeout(noteTimer);
    noteTimer = null;
    noteEl?.remove();
    noteEl = null;
}

function note(title: string, text: string, tone: Tone, opts: { progress?: number; ms?: number; action?: { label: string; run(): void; }; } = {}) {
    if (!noteEl) {
        noteEl = document.createElement("div");
        noteEl.className = cl("clip-note");
        noteEl.setAttribute("role", "status");
        document.body.appendChild(noteEl);
    }
    const el = noteEl;
    el.dataset.tone = tone;
    el.replaceChildren();
    const bar = document.createElement("div");
    bar.className = cl("clip-note-bar");
    const body = document.createElement("div");
    body.className = cl("clip-note-body");
    const head = document.createElement("div");
    head.className = cl("clip-note-title");
    head.textContent = "Clip · " + title;
    body.appendChild(head);
    if (text) {
        const p = document.createElement("div");
        p.className = cl("clip-note-text");
        p.textContent = text;
        body.appendChild(p);
    }
    if (opts.progress != null) {
        const track = document.createElement("div");
        track.className = cl("clip-note-track");
        const fill = document.createElement("div");
        fill.className = cl("clip-note-fill");
        fill.style.width = Math.round(Math.max(0, Math.min(1, opts.progress)) * 100) + "%";
        track.appendChild(fill);
        body.appendChild(track);
    }
    if (opts.action) {
        const b = document.createElement("button");
        b.className = cl("clip-note-button");
        b.textContent = opts.action.label;
        b.onclick = ev => { ev.stopPropagation(); opts.action!.run(); };
        body.appendChild(b);
    }
    const x = document.createElement("button");
    x.className = cl("clip-note-close");
    x.setAttribute("aria-label", de() ? "Schließen" : "Close");
    x.textContent = "✕";
    x.onclick = closeNote;
    el.append(bar, body, x);
    if (noteTimer) clearTimeout(noteTimer);
    noteTimer = opts.ms ? setTimeout(closeNote, opts.ms) : null;
}

// ---------- Aufnahme ----------

interface Rig {
    /** Voice-Kanal, für den dieser Puffer läuft – wechselt der Call, wird alles verworfen */
    channelId: string;
    ring: ClipRing;
    ctx: AudioContext;
    dest: MediaStreamAudioDestinationNode;
    capture: MediaStream | null;
    mic: MediaStream | null;
    placeholder: MediaStream | null;
    stopGate(): void;
}

let rig: Rig | null = null;
let starting = false;
/** zählt bei jedem stopRig() hoch: ein noch laufendes startRig() bricht dann ab, statt einen alten Puffer anzulegen */
let rigGen = 0;
let busy = false;
let warnedAudio = false;
let warnedFfmpeg = false;

/** Bildschirm/Fenster + Ton des PCs. Windows: Loopback geht nur zusammen mit einer Bildquelle. */
async function openCapture(): Promise<MediaStream | null> {
    const id = await Native.clipSource(settings.store.clipVideo === "window" ? "window" : "screen");
    if (!id) return null;
    const video = { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: id, maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30 } };
    // macOS: Desktop-Ton über diesen alten Weg gibt es dort nicht, und die Anfrage kann den Renderer beenden
    // (electron/electron#47512, „bad IPC“) – try/catch hilft dann nicht. Darum auf dem Mac nur Bild anfragen.
    if (!isMac()) {
        try {
            return await navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: "desktop" } }, video } as any);
        } catch (e) {
            console.warn("[StickerCorner] Clip: Ton des PCs nicht verfügbar, nur Bild:", e);
        }
    }
    try { return await navigator.mediaDevices.getUserMedia({ audio: false, video } as any); } catch (e) {
        console.warn("[StickerCorner] Clip: Bildschirm nicht verfügbar:", e);
        return null;
    }
}

/** Dein Mikrofon – möglichst das Gerät, das Discord nutzt */
async function openMic(): Promise<MediaStream | null> {
    let deviceId: string | undefined;
    try {
        const id = MediaEngineStore.getInputDeviceId?.();
        const name = MediaEngineStore.getInputDevices?.()?.[id]?.name;
        if (name) deviceId = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === "audioinput" && d.label && (d.label === name || d.label.includes(name) || name.includes(d.label)))?.deviceId;
    } catch { }
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) };
    try { return await navigator.mediaDevices.getUserMedia({ audio }); } catch {
        try { return await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return null; }
    }
}

/** Ruhiges Standbild, wenn es gar keine Bildquelle gibt (z. B. Mac ohne Bildschirmfreigabe) */
function makePlaceholder(): MediaStream {
    const c = document.createElement("canvas");
    c.width = 1280; c.height = 720;
    const g = c.getContext("2d")!;
    const draw = () => {
        g.fillStyle = "#111214"; g.fillRect(0, 0, c.width, c.height);
        g.fillStyle = "#8e7cff"; g.fillRect(0, 0, 12, c.height);
        g.fillStyle = "#f2f3f5"; g.font = "600 44px sans-serif"; g.fillText("Sticker Corner · Clip", 80, 340);
        g.fillStyle = "#b5bac1"; g.font = "28px sans-serif";
        const ch = ChannelStore.getChannel(SelectedChannelStore.getVoiceChannelId() ?? "");
        g.fillText(ch?.name ? "🔊 " + ch.name : "Call", 80, 400);
    };
    draw();
    const s = c.captureStream(5);
    const t = setInterval(draw, 1000); // hält den Stream am Laufen
    s.getVideoTracks()[0]?.addEventListener("ended", () => clearInterval(t));
    return s;
}

/** Größter sichtbarer Stream/Kamera in Discord (mind. 15 % des Fensters) */
function visibleStreamTrack(): MediaStreamTrack | null {
    if (document.hidden) return null;
    const min = window.innerWidth * window.innerHeight * 0.15;
    let best: MediaStreamTrack | null = null, area = min;
    for (const v of Array.from(document.querySelectorAll<HTMLVideoElement>(".media-engine-video video, video"))) {
        const src = v.srcObject;
        if (!(src instanceof MediaStream)) continue;
        const t = src.getVideoTracks()[0];
        if (!t || t.readyState !== "live") continue;
        const r = v.getBoundingClientRect();
        const a = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
        if (a > area) { area = a; best = t; }
    }
    return best;
}

function videoTrack(r: Rig): MediaStreamTrack {
    const s = visibleStreamTrack();
    if (s) return s;
    const c = r.capture?.getVideoTracks()[0];
    if (c && c.readyState === "live") return c;
    r.placeholder ??= makePlaceholder();
    return r.placeholder.getVideoTracks()[0];
}

async function startRig(channelId: string) {
    if (rig || starting) return;
    starting = true;
    const gen = rigGen;
    // Während der awaits kann der Call verlassen/gewechselt oder Clips ausgeschaltet werden → dann nichts anlegen
    const stale = () => gen !== rigGen || wantedChannel() !== channelId;
    let ctx: AudioContext | null = null, capture: MediaStream | null = null, mic: MediaStream | null = null;
    let aborted = false;
    try {
        const check = await Native.vcCheck();
        if (stale()) { aborted = true; return; }
        if (!check.ffmpeg && !warnedFfmpeg) { warnedFfmpeg = true; askFfmpeg(); }

        ctx = new AudioContext({ sampleRate: 48000 });
        const dest = ctx.createMediaStreamDestination();
        [capture, mic] = await Promise.all([openCapture(), openMic()]);
        if (stale()) { aborted = true; return; }

        const sys = capture?.getAudioTracks()[0];
        if (sys) ctx.createMediaStreamSource(new MediaStream([sys])).connect(dest);

        // Mikrofon: 0,25 s verzögert, damit der Anfang nicht fehlt, wenn Discords „spricht“ etwas später kommt
        let stopGate = () => { };
        if (mic) {
            const src = ctx.createMediaStreamSource(mic);
            const delay = ctx.createDelay(1);
            delay.delayTime.value = 0.25;
            const gate = ctx.createGain();
            gate.gain.value = 0;
            src.connect(delay).connect(gate).connect(dest);
            const c = ctx;
            let closeT: ReturnType<typeof setTimeout> | null = null;
            const update = () => {
                let on = true;
                try {
                    const me = UserStore.getCurrentUser()?.id;
                    on = !MediaEngineStore.isSelfMute?.() && !MediaEngineStore.isSelfDeaf?.() && (SpeakingStore.isSpeaking?.(me) ?? true);
                } catch { }
                if (on) {
                    if (closeT) { clearTimeout(closeT); closeT = null; }
                    gate.gain.setTargetAtTime(1, c.currentTime, 0.01);
                } else if (!closeT) {
                    closeT = setTimeout(() => { closeT = null; gate.gain.setTargetAtTime(0, c.currentTime, 0.08); }, 300);
                }
            };
            update();
            SpeakingStore.addChangeListener?.(update);
            MediaEngineStore.addChangeListener?.(update);
            stopGate = () => { SpeakingStore.removeChangeListener?.(update); MediaEngineStore.removeChangeListener?.(update); if (closeT) clearTimeout(closeT); };
        }

        const audio = dest.stream.getAudioTracks()[0];
        const r: Rig = { channelId, ctx, dest, capture, mic, placeholder: null, stopGate, ring: null as any };
        r.ring = new ClipRing({
            getStream: () => new MediaStream([videoTrack(r), audio]),
            keepMs: seconds() * 1000 + 1000,
            pieceMs: 5000,
            videoBitsPerSecond: 8_000_000,
            audioBitsPerSecond: 160_000,
        });
        r.ring.start();
        rig = r;

        if (!sys && !warnedAudio) { warnedAudio = true; note(TXT.running(), TXT.runningText() + " " + TXT.noSystemAudio(), "info", { ms: 12000 }); }
        else note(TXT.running(), TXT.runningText(), "info", { ms: 7000 });
    } catch (e) {
        aborted = true;
        console.error("[StickerCorner] Clip-Puffer:", e);
    } finally {
        starting = false;
        if (aborted) {
            for (const s of [capture, mic]) s?.getTracks().forEach(t => t.stop());
            ctx?.close().catch(() => { });
            if (gen !== rigGen) setTimeout(tick, 0); // neuer Stand (z. B. anderer Call): gleich neu prüfen
        }
    }
}

function stopRig() {
    rigGen++;
    const r = rig;
    rig = null;
    if (!r) return;
    r.ring.stop();
    r.stopGate();
    for (const s of [r.capture, r.mic, r.placeholder]) s?.getTracks().forEach(t => t.stop());
    r.ctx.close().catch(() => { });
}

// ---------- Speichern ----------

function targetChannel() {
    const id = SelectedChannelStore.getChannelId() ?? SelectedChannelStore.getVoiceChannelId();
    return id ? ChannelStore.getChannel(id) : null;
}

async function shrink(path: string, target: number, onProgress: (p: number) => void): Promise<Uint8Array> {
    const res = await Native.vcStart({ path, name: "clip.mp4", kind: "video", target });
    if (!res.id) throw new Error(res.error ?? "failed");
    try {
        for (; ;) {
            await new Promise(r => setTimeout(r, 400));
            const s = await Native.vcStatus(res.id);
            if (!s) throw new Error("failed");
            onProgress(s.progress);
            if (s.state === "done") {
                const data = await Native.vcResult(res.id);
                if (!data) throw new Error("failed");
                return new Uint8Array(data);
            }
            if (s.state !== "running") throw new Error(s.error ?? "failed");
        }
    } catch (e) { Native.vcCancel(res.id); throw e; }
}

const stamp = () => {
    const d = new Date(), p = (n: number) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "_" + p(d.getHours()) + "-" + p(d.getMinutes()) + "-" + p(d.getSeconds());
};

export async function saveClip() {
    if (busy) return;
    tick(); // Call gewechselt? Dann zuerst den alten Puffer verwerfen, nie Stimmen aus dem vorigen Call speichern
    if (!rig) { note(TXT.error(), starting ? TXT.tooEarly() : TXT.notInCall(), "error", { ms: 6000 }); return; }
    const r = rig;
    busy = true;
    try {
        const len = seconds();
        note(TXT.saving(), TXT.building(), "work", { progress: 0.05 });
        const pieces = await r.ring.flush();
        if (rig !== r) throw new Error("notInCall"); // während des Abschließens Call verlassen/gewechselt
        const segs = await Promise.all(pieces.map(async p => ({ data: new Uint8Array(await p.blob.arrayBuffer()), seconds: (p.end - p.start) / 1000, width: p.width, height: p.height })));
        let total = segs.reduce((s, x) => s + x.seconds, 0);
        while (segs.length > 1 && total - segs[0].seconds >= len) total -= segs.shift()!.seconds;
        if (total < 1) throw new Error("tooEarly");
        note(TXT.saving(), TXT.building(), "work", { progress: 0.25 });

        const channel = targetChannel();
        if (!channel) throw new Error("noChannel");
        const res = await Native.clipBuild({ segments: segs, length: len });
        if (res.error === "noFfmpeg") { askFfmpeg(); return; }
        if (res.error || !res.path) throw new Error(res.error ?? "failed");

        const limit = limitFor(channel.getGuildId?.() ?? channel.guild_id);
        const target = Math.floor(limit * 0.98);
        let data: Uint8Array | null;
        if ((res.size ?? 0) > target) {
            note(TXT.saving(), TXT.shrinking(mb(limit)), "work", { progress: 0.5 });
            data = await shrink(res.path, target, p => note(TXT.saving(), TXT.shrinking(mb(limit)), "work", { progress: 0.5 + p * 0.5 }));
        } else {
            data = await Native.clipRead();
        }
        if (!data?.length) throw new Error("failed");
        if (data.length > limit) throw new Error("stillTooBig");

        const file = new File([data as BlobPart], "clip_" + stamp() + ".mp4", { type: "video/mp4" });
        UploadHandler.promptToUpload([file], channel, DraftType.ChannelMessage);
        const where = channel.name ? "#" + channel.name : (de() ? "dieser Chat" : "this chat");
        note(TXT.done(), TXT.doneText(Math.round(res.duration ?? len), mb(file.size), where), "ok", { ms: 9000 });
    } catch (e: any) {
        console.error("[StickerCorner] Clip:", e);
        const key = e?.message as keyof typeof TXT;
        const msg = ["notInCall", "tooEarly", "noChannel", "stillTooBig"].includes(key) ? (TXT[key] as () => string)() : TXT.failed();
        note(TXT.error(), msg, "error", { ms: 9000 });
    } finally {
        busy = false;
        Native.clipCleanup().catch(() => { });
    }
}

function askFfmpeg() {
    if (isMac()) { note(TXT.needFfmpeg(), TXT.needFfmpegText(), "error", { ms: 15000 }); return; }
    note(TXT.needFfmpeg(), TXT.needFfmpegText(), "error", {
        action: {
            label: TXT.install(),
            async run() {
                note(TXT.needFfmpeg(), TXT.installing(), "work", { progress: 0.1 });
                const r = await Native.vcInstallFfmpeg();
                if (r.ok) note(TXT.installed(), "", "ok", { ms: 6000 });
                else note(TXT.error(), TXT.failed(), "error", { ms: 9000 });
            }
        }
    });
}

// ---------- Hotkey ----------

let hotkeyGen = 0;
let localKey: ((e: KeyboardEvent) => void) | null = null;

/** Electron-Schreibweise (z. B. "Alt+Shift+C", "CmdOrCtrl+F8") gegen einen Tastendruck in Discord prüfen */
function matches(accel: string, e: KeyboardEvent) {
    const parts = accel.split("+").map(p => p.trim().toLowerCase()).filter(Boolean);
    const key = parts.pop();
    if (!key) return false;
    const has = (...names: string[]) => parts.some(p => names.includes(p));
    const either = has("cmdorctrl", "commandorcontrol");
    const ctrl = has("ctrl", "control") || (either && !isMac());
    const meta = has("meta", "super", "cmd", "command") || (either && isMac());
    const alt = has("alt", "option", "altgr");
    const shift = has("shift");
    if (e.ctrlKey !== ctrl || e.metaKey !== meta || e.altKey !== alt || e.shiftKey !== shift) return false;
    const code = e.code.toLowerCase();
    return e.key.toLowerCase() === key || code === "key" + key || code === "digit" + key || (key === "space" && code === "space");
}

async function hotkeyLoop() {
    const gen = ++hotkeyGen;
    if (localKey) { document.removeEventListener("keydown", localKey, true); localKey = null; }
    if (!settings.store.clips || !settings.store.clipConsent) { await Native.clipHotkeySet(null); return; }
    const key = hotkey();
    if (!validClipHotkey(key)) {
        // ungültig (alter gespeicherter Wert): nichts global anmelden, keine einzelne Taste systemweit schlucken
        await Native.clipHotkeySet(null);
        return;
    }
    const ok = await Native.clipHotkeySet(key).catch(() => false);
    if (gen !== hotkeyGen) return;
    if (!ok) {
        // belegt oder ungültig → nur innerhalb von Discord
        localKey = e => { if (matches(key, e)) { e.preventDefault(); e.stopPropagation(); saveClip(); } };
        document.addEventListener("keydown", localKey, true);
        note(TXT.error(), TXT.hotkeyTaken(key), "error", { ms: 12000 });
        return;
    }
    while (gen === hotkeyGen) {
        const r = await Native.clipHotkeyWait().catch(() => "stop" as const);
        if (r !== "press" || gen !== hotkeyGen) break;
        saveClip();
    }
}

// ---------- Einverständnis ----------

function ConsentModal({ modalProps, done }: { modalProps: RenderModalProps; done(ok: boolean): void; }) {
    return (
        <Modal {...modalProps} title={TXT.consentTitle()} actions={[
            { text: TXT.cancel(), variant: "secondary", onClick: () => { done(false); modalProps.onClose(); } },
            { text: TXT.confirm(), variant: "primary", onClick: () => { done(true); modalProps.onClose(); } },
        ] as any}>
            <div className={cl("clip-consent")}>
                <p>{TXT.consent()}</p>
                <p className={cl("clip-consent-law")}>{TXT.consentLaw()}</p>
            </div>
        </Modal>
    );
}

function askConsent() {
    let answered = false;
    openModal(props => (
        <ConsentModal modalProps={{ ...props, onClose: () => { if (!answered) settings.store.clips = false; props.onClose(); } }} done={ok => {
            answered = true;
            if (ok) settings.store.clipConsent = true;
            else settings.store.clips = false;
            refresh();
        }} />
    ));
}

// ---------- Start/Stopp ----------

let watch: ReturnType<typeof setInterval> | null = null;

let hotkeyDebounce: ReturnType<typeof setTimeout> | null = null;

/** Voice-Kanal, in dem der Puffer laufen soll (null = keiner: aus, ohne Einverständnis oder in keinem Call) */
function wantedChannel(): string | null {
    if (!settings.store.clips || !settings.store.clipConsent) return null;
    return SelectedChannelStore.getVoiceChannelId() ?? null;
}

function tick() {
    const want = wantedChannel();
    // anderer Call als der, für den der Puffer läuft → verwerfen (sonst landen Stimmen aus Call A im Clip aus Call B)
    if (rig && rig.channelId !== want) stopRig();
    if (want && !rig) startRig(want);
}

function refresh() {
    stopRig(); // neue Quelle gilt sofort; tick startet neu, wenn nötig
    hotkeyLoop();
    tick();
}

const onVoiceChange = () => tick();

export function startClips() {
    onClipSettingChanged((key, value) => {
        if (key === "clips" && value === true && !settings.store.clipConsent) { askConsent(); return; }
        if (key === "clipHotkey") {
            // nur den Hotkey neu anmelden, Puffer behalten; kurz warten, bis fertig getippt ist (F1 auf dem Weg zu F12)
            if (hotkeyDebounce) clearTimeout(hotkeyDebounce);
            hotkeyDebounce = setTimeout(() => { hotkeyDebounce = null; hotkeyLoop(); }, 1200);
            return;
        }
        if (key === "clipSeconds") { rig?.ring.setKeepMs(seconds() * 1000 + 1000); return; } // Länge gilt beim nächsten Speichern
        refresh();
    });
    hotkeyLoop();
    SelectedChannelStore.addChangeListener?.(onVoiceChange); // Call-Wechsel sofort, nicht erst beim nächsten Takt
    watch = setInterval(tick, 1500);
    tick();
}

export function stopClips() {
    if (watch) clearInterval(watch);
    watch = null;
    if (hotkeyDebounce) clearTimeout(hotkeyDebounce);
    hotkeyDebounce = null;
    SelectedChannelStore.removeChangeListener?.(onVoiceChange);
    hotkeyGen++;
    if (localKey) { document.removeEventListener("keydown", localKey, true); localKey = null; }
    Native.clipHotkeySet(null).catch(() => { });
    stopRig();
    closeNote();
}
