/*
 * Live-Untertitel im Call (Knopf im Voice-Panel, neben dem Stimmverzerrer)
 *
 * Ablauf: Klick → (einmal) Erklärung → Whisper laden, falls es fehlt → Hinweis-Nachricht in den Chat des Calls
 * („wer einverstanden ist, reagiert mit ✅“) → Untertitel laufen, aber NUR für Leute mit ✅.
 *  - Ton der anderen: Windows über den Prozess-Loopback-Helfer im Hauptprozess (nur Discords Ton), Mac über ein
 *    Loopback-Gerät (BlackHole), falls eingerichtet. Eigene Stimme: dein Mikrofon (dasselbe Gerät wie in Discord).
 *  - Wer spricht: Discords „spricht“ (SpeakingStore) je Person. Spricht jemand ohne ✅ in ein Stück hinein, wird das
 *    ganze Stück verworfen (sein Ton steckt darin). ❌ von irgendwem oder eine gelöschte Hinweis-Nachricht beendet alles.
 *    Wer sein ✅ zurücknimmt, fliegt auch rückwirkend aus dem Protokoll.
 *  - Anzeige: unter dem Bild der Person im Call (Discords Video-Kachel), sonst als Leiste unten.
 *  - Nach dem Call: Protokoll + Kurzfassung (Ollama lokal, sonst Kernsätze) – nur im Speicher, bis du es verwirfst.
 */

import { copyToClipboard } from "@utils/clipboard";
import { PluginNative } from "@utils/types";
import { RenderModalProps } from "@vencord/discord-types";
import { findComponentByCodeLazy, findStoreLazy } from "@webpack";
import {
    ChannelStore, ContextMenuApi, DraftType, FluxDispatcher, GuildMemberStore, Menu, Modal, openModal, React, RestAPI,
    SelectedChannelStore, UploadHandler, UserStore, VoiceStateStore
} from "@webpack/common";

import { cleanText, Job, Line, PcmRing, Segmenter, summarize, Summary, transcriptText } from "./captionsCore";
import { lang } from "./i18n";
import { closeNotice, notice, NoticeOpts, Tone } from "./notice";
import { secretMode, sealText } from "./secretChat";
import { onCaptionsSettingChanged, settings } from "./settings";
import { cl } from "./StickerCorner";

const Native = VencordNative.pluginHelpers.StickerCorner as PluginNative<typeof import("./native")>;
const SpeakingStore = findStoreLazy("SpeakingStore");
const MediaEngineStore = findStoreLazy("MediaEngineStore");
const PanelButton = findComponentByCodeLazy("tooltipPositionKey", "positionKeyStemOverride");

type ModelId = "base" | "small" | "turbo";
type State = Awaited<ReturnType<typeof Native.captionsState>>;

const de = () => lang() === "de";
const isMac = () => navigator.platform.toLowerCase().includes("mac");
const isWin = () => navigator.platform.toLowerCase().startsWith("win");
const mb = (b: number) => Math.round(b / 1e6).toLocaleString(de() ? "de-DE" : "en-US") + " MB";
const YES = "✅", NO = "❌";
const MODEL_NAME: Record<ModelId, string> = { base: "base", small: "small", turbo: "large-v3-turbo" };

const TXT = {
    name: () => de() ? "Live-Untertitel" : "Live subtitles",
    tipOff: () => de() ? "Live-Untertitel starten (Whisper lokal, nur mit Zustimmung) · Rechtsklick: mehr" : "Start live subtitles (local Whisper, only with consent) · Right-click: more",
    tipOn: () => de() ? "Live-Untertitel laufen · Klick: beenden · Rechtsklick: mehr" : "Live subtitles are on · Click: stop · Right-click: more",
    error: () => de() ? "Untertitel gehen nicht" : "Subtitles didn't work",
    notInCall: () => de() ? "Du bist in keinem Call." : "You're not in a call.",
    web: () => de() ? "Live-Untertitel gehen nur in der Discord-App (Windows und Mac), nicht im Browser." : "Live subtitles only work in the Discord app (Windows and Mac), not in the browser.",
    linux: () => de() ? "Auf Linux gehen Live-Untertitel noch nicht." : "Live subtitles don't work on Linux yet.",
    // Erklärung beim ersten Mal
    introTitle: () => de() ? "Live-Untertitel – so funktioniert es" : "Live subtitles – how it works",
    intro1: () => de()
        ? "Whisper (Spracherkennung von OpenAI, als whisper.cpp) läuft auf deinem PC. Ton und Text gehen an keinen Server. Einmalig werden Programm und Sprachmodell heruntergeladen (GitHub, Hugging Face, Prüfsumme wird geprüft)."
        : "Whisper (OpenAI's speech recognition, as whisper.cpp) runs on your computer. Sound and text go to no server. The program and a speech model are downloaded once (GitHub, Hugging Face, checksum verified).",
    intro2: () => de()
        ? "Beim Start schreibt Sticker Corner einen Hinweis in den Chat des Calls und setzt dein eigenes ✅. Von den anderen wird nur mitgeschrieben, wer mit ✅ reagiert. Spricht jemand ohne ✅ dazwischen, fällt diese Stelle ganz weg. Ein ❌ von irgendwem beendet die Untertitel für alle."
        : "When you start, Sticker Corner posts a notice in the call's chat and adds your own ✅. Of the others, only people who react with ✅ are transcribed. If someone without ✅ talks over it, that part is dropped completely. A ❌ from anyone stops the subtitles for everyone.",
    intro3: () => de()
        ? "Die Untertitel erscheinen unter dem Bild der Person. Nach dem Call kannst du das Protokoll ansehen und zusammenfassen lassen. Es bleibt nur im Speicher von Discord, bis du es verwirfst oder Discord schließt."
        : "Subtitles appear under the person's tile. After the call you can view the transcript and get a summary. It only stays in Discord's memory until you discard it or close Discord.",
    introLaw: () => de()
        ? "Gespräche ohne Einverständnis aufzuzeichnen ist in Deutschland strafbar (§ 201 StGB). Darum läuft nichts ohne ✅."
        : "Recording conversations without consent is illegal in many countries. That's why nothing runs without ✅.",
    cancel: () => de() ? "Abbrechen" : "Cancel",
    understood: () => de() ? "Verstanden, weiter" : "Got it, continue",
    // Laden
    needWhisper: () => de() ? "Untertitel brauchen Whisper" : "Subtitles need Whisper",
    needText: (what: string, total: string, mins: string) => de()
        ? "Einmalig herunterladen: " + what + " – zusammen etwa " + total + ", dauert " + mins + ". Danach geht alles ohne Internet."
        : "One-time download: " + what + " – about " + total + " in total, takes " + mins + ". After that everything works offline.",
    needMac: () => de()
        ? "Auf dem Mac kommt Whisper über Homebrew (brew install whisper.cpp, etwa 2–5 Minuten), dazu das Sprachmodell."
        : "On the Mac, Whisper comes from Homebrew (brew install whisper.cpp, about 2–5 minutes), plus the speech model.",
    noBrew: () => de()
        ? "Dafür fehlt Homebrew. Installiere es von brew.sh (etwa 5 Minuten) und klick dann nochmal auf den Untertitel-Knopf."
        : "This needs Homebrew. Install it from brew.sh (about 5 minutes), then click the subtitles button again.",
    download: () => de() ? "Herunterladen" : "Download",
    loading: (what: string) => de() ? what + " wird geladen …" : "Downloading " + what + " …",
    brewing: () => de() ? "Homebrew installiert whisper.cpp … (etwa 2–5 Minuten, ohne Fortschrittsanzeige)" : "Homebrew is installing whisper.cpp … (about 2–5 minutes, no progress shown)",
    stopDownload: () => de() ? "Abbrechen" : "Cancel",
    loadFailed: (why: string) => de() ? "Laden hat nicht geklappt (" + why + "). Prüf die Internetverbindung und klick nochmal auf den Knopf." : "Download failed (" + why + "). Check your internet connection and click the button again.",
    hashFailed: () => de() ? "Die heruntergeladene Datei hatte nicht die erwartete Prüfsumme und wurde gelöscht. Nichts davon wurde gestartet." : "The downloaded file didn't have the expected checksum and was deleted. Nothing from it was started.",
    // Start
    starting: () => de() ? "Whisper startet" : "Whisper is starting",
    startingText: (m: string, gpu: boolean) => de() ? "Modell " + m + (gpu ? " auf der Grafikkarte" : " auf dem Prozessor") + " wird geladen (bis zu 30 s)." : "Loading model " + m + (gpu ? " on the graphics card" : " on the processor") + " (up to 30 s).",
    startFailed: () => de() ? "Whisper ließ sich nicht starten. Details stehen in der Konsole (Strg+Umschalt+I)." : "Whisper couldn't be started. Details are in the console (Ctrl+Shift+I).",
    gpuFellBack: () => de() ? "Die Grafikkarte ging nicht (Treiber zu alt?), Whisper läuft auf dem Prozessor." : "The graphics card didn't work (driver too old?), Whisper runs on the processor.",
    noRemoteWinOld: () => de() ? "Windows ist zu alt für den Ton der anderen (ab Windows 10 2004). Mitgeschrieben wird nur deine Stimme." : "Windows is too old for the others' sound (needs Windows 10 2004). Only your voice is transcribed.",
    noRemote: () => de() ? "Den Ton der anderen konnte Sticker Corner nicht abgreifen. Mitgeschrieben wird nur deine Stimme." : "Sticker Corner couldn't get the others' sound. Only your voice is transcribed.",
    noRemoteMac: () => de()
        ? "Auf dem Mac braucht der Ton der anderen BlackHole: brew install blackhole-2ch, dann in „Audio-MIDI-Setup“ ein Multi-Ausgabegerät aus deinen Kopfhörern und BlackHole anlegen und in Discord als Ausgabe wählen. Bis dahin wird nur deine Stimme mitgeschrieben."
        : "On the Mac the others' sound needs BlackHole: brew install blackhole-2ch, then create a multi-output device from your headphones and BlackHole in “Audio MIDI Setup” and pick it as output in Discord. Until then only your voice is transcribed.",
    noMic: () => de() ? "Kein Zugriff auf dein Mikrofon – deine eigene Stimme wird nicht mitgeschrieben." : "No access to your microphone – your own voice isn't transcribed.",
    // Zustimmung
    ask: (me: string) => de()
        ? "📝 **Live-Untertitel** – <@" + me + "> möchte diesen Call mitschreiben. Whisper läuft dafür auf dem PC von <@" + me + ">, Ton und Text gehen an keinen Server.\n" +
        "Mitgeschrieben wird nur, wer mit " + YES + " reagiert. Wer nicht reagiert, wird nicht mitgeschrieben. " + NO + " beendet es für alle."
        : "📝 **Live subtitles** – <@" + me + "> would like to transcribe this call. Whisper runs on <@" + me + ">'s computer, sound and text go to no server.\n" +
        "Only people who react with " + YES + " are transcribed. If you don't react, you're not transcribed. " + NO + " stops it for everyone.",
    askEnded: (t: string) => de() ? "\n**Beendet um " + t + ".**" : "\n**Stopped at " + t + ".**",
    noPost: () => de()
        ? "Der Hinweis ließ sich nicht in den Chat des Calls schreiben (kein Schreibrecht?). Ohne sichtbaren Hinweis starten die Untertitel nicht."
        : "The notice couldn't be posted in the call's chat (no permission to write?). Without a visible notice the subtitles don't start.",
    secretBlocked: () => de()
        ? "Im Geheimchat fehlt noch ein Schlüssel – der Hinweis kann nicht verschlüsselt gesendet werden. Ohne Hinweis starten die Untertitel nicht."
        : "A key is still missing in the secret chat – the notice can't be sent encrypted. Without a notice the subtitles don't start.",
    // Laufend
    running: () => de() ? "Untertitel laufen" : "Subtitles are on",
    statusCount: (n: number, of: number) => de() ? n + " von " + of + " einverstanden" : n + " of " + of + " agreed",
    waitingFor: (names: string) => de() ? "Ohne " + YES + " (nicht mitgeschrieben): " + names : "Without " + YES + " (not transcribed): " + names,
    onlyYou: () => de() ? "nur deine Stimme" : "only your voice",
    engineLabel: (m: string, gpu: boolean) => "Whisper " + m + (gpu ? (de() ? " · Grafikkarte" : " · GPU") : (de() ? " · Prozessor" : " · CPU")),
    stop: () => de() ? "Beenden" : "Stop",
    objected: (who: string) => de() ? who + " hat mit " + NO + " widersprochen. Die Untertitel sind für alle beendet." : who + " objected with " + NO + ". Subtitles are stopped for everyone.",
    deleted: () => de() ? "Der Hinweis im Chat wurde gelöscht. Ohne sichtbaren Hinweis laufen keine Untertitel – beendet." : "The notice in the chat was deleted. Without a visible notice there are no subtitles – stopped.",
    withdrawnAfter: (who: string) => de() ? who + " hat " + YES + " zurückgenommen – ist aus dem Protokoll entfernt." : who + " took back " + YES + " – removed from the transcript.",
    withdrawn: (who: string) => de() ? who + " hat " + YES + " zurückgenommen – wird nicht mehr mitgeschrieben und ist aus dem Protokoll entfernt." : who + " took back " + YES + " – no longer transcribed and removed from the transcript.",
    stopped: () => de() ? "Untertitel beendet" : "Subtitles stopped",
    finishing: () => de() ? "Die letzten Sätze der vorigen Runde werden noch erkannt (höchstens 15 s), dann geht es los." : "The last sentences of the previous round are still being recognized (at most 15 s), then it starts.",
    // Protokoll
    ready: () => de() ? "Call-Protokoll bereit" : "Call transcript ready",
    readyText: (n: number, min: number, who: number) => de()
        ? n + (n === 1 ? " Satz von " : " Sätze von ") + who + (who === 1 ? " Person" : " Personen") + ", " + min + " min. Bleibt nur hier im Speicher."
        : n + (n === 1 ? " sentence from " : " sentences from ") + who + (who === 1 ? " person" : " people") + ", " + min + " min. Only kept here in memory.",
    open: () => de() ? "Ansehen und zusammenfassen" : "View and summarize",
    lastTranscript: () => de() ? "Letztes Protokoll ansehen" : "View last transcript",
    modalTitle: () => de() ? "Call-Protokoll" : "Call transcript",
    summaryHead: () => de() ? "Kurzfassung" : "Summary",
    summaryOllama: (m: string) => de() ? "lokal mit Ollama (" + m + ")" : "locally with Ollama (" + m + ")",
    summaryPlain: () => de() ? "Kernsätze, ohne KI (für eine echte Zusammenfassung Ollama installieren)" : "key sentences, without AI (install Ollama for a real summary)",
    summarizing: () => de() ? "Ollama fasst zusammen … (bis zu 1 Minute)" : "Ollama is summarizing … (up to 1 minute)",
    speakers: () => de() ? "Redeanteile" : "Speaking time",
    topics: () => de() ? "Themen" : "Topics",
    transcript: () => de() ? "Protokoll" : "Transcript",
    copy: () => de() ? "Kopieren" : "Copy",
    copied: () => de() ? "Kopiert" : "Copied",
    toChat: () => de() ? "Als Datei ins Eingabefeld" : "As a file into the message box",
    discard: () => de() ? "Verwerfen" : "Discard",
    close: () => de() ? "Schließen" : "Close",
    noChannel: () => de() ? "Öffne zuerst den Chat, in den das Protokoll soll." : "Open the chat the transcript should go to first.",
};

const note = (title: string, text: string, tone: Tone, opts?: NoticeOpts) => notice("📝 " + title, text, tone, opts);

// ---------- Einstellungen ----------

const language = (): string => {
    const v = settings.store.captionsLanguage;
    if (v === "de" || v === "en" || v === "auto") return v;
    return de() ? "de" : "en"; // „wie Discord“
};
const wantGpu = () => settings.store.captionsGpu !== "cpu";

function pickModel(st: State): ModelId {
    const v = settings.store.captionsModel;
    if (v === "base" || v === "small" || v === "turbo") return v;
    // automatisch: mit Grafikkarte (NVIDIA oder Apple Silicon) das große, sonst small – base ist für Deutsch zu ungenau
    const gpu = (st.platform === "win32" && st.nvidia && wantGpu() && st.arch !== "arm64") || (st.platform === "darwin" && st.arch === "arm64");
    return gpu ? "turbo" : "small";
}

// ---------- Namen ----------

function nameOf(userId: string, guildId?: string | null): string {
    try {
        const nick = guildId ? GuildMemberStore.getNick(guildId, userId) : null;
        const u: any = UserStore.getUser(userId);
        return nick || u?.globalName || u?.username || "?";
    } catch { return "?"; }
}

// ---------- Ton aufnehmen (Renderer: Mikrofon, Mac-Loopback-Gerät) ----------

let workletUrl: string | null = null;
function getWorkletUrl() {
    const code = "registerProcessor('sc-cap', class extends AudioWorkletProcessor {\n"
        + "  constructor() { super(); this.b = new Float32Array(1600); this.n = 0; }\n"
        + "  process(inputs) {\n"
        + "    const ch = inputs[0]; if (!ch || !ch[0]) return true;\n"
        + "    const a = ch[0], b = ch[1];\n"
        + "    for (let k = 0; k < a.length; k++) {\n"
        + "      this.b[this.n++] = b ? (a[k] + b[k]) * 0.5 : a[k];\n"
        + "      if (this.n === 1600) { this.port.postMessage(this.b, [this.b.buffer]); this.b = new Float32Array(1600); this.n = 0; }\n"
        + "    }\n"
        + "    return true;\n"
        + "  }\n"
        + "});\n";
    return workletUrl ??= URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
}

interface Capture { ctx: AudioContext; stream: MediaStream; ring: PcmRing; label: string; }

async function capture(stream: MediaStream): Promise<Capture> {
    const ctx = new AudioContext({ sampleRate: 16000 }); // Chrome rechnet das Gerät selbst auf 16 kHz um
    try {
        await ctx.audioWorklet.addModule(getWorkletUrl());
        const node = new AudioWorkletNode(ctx, "sc-cap", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
        const ring = new PcmRing(90);
        node.port.onmessage = e => { if (e.data instanceof Float32Array) ring.push(e.data, Date.now()); };
        const mute = ctx.createGain();
        mute.gain.value = 0; // nur damit der Knoten läuft – nichts wird hörbar
        ctx.createMediaStreamSource(stream).connect(node).connect(mute).connect(ctx.destination);
        await ctx.resume();
        return { ctx, stream, ring, label: stream.getAudioTracks()[0]?.label ?? "" };
    } catch (e) {
        ctx.close().catch(() => { });
        throw e;
    }
}

function release(c: Capture | null) {
    if (!c) return;
    c.stream.getTracks().forEach(t => t.stop());
    c.ctx.close().catch(() => { });
}

/** Dein Mikrofon – das Gerät, das Discord nutzt (wie beim Clip) */
async function openMic(): Promise<Capture | null> {
    let deviceId: string | undefined;
    try {
        const id = MediaEngineStore.getInputDeviceId?.();
        const name = MediaEngineStore.getInputDevices?.()?.[id]?.name;
        if (name) deviceId = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === "audioinput" && d.label && (d.label === name || d.label.includes(name) || name.includes(d.label)))?.deviceId;
    } catch { }
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) };
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio }); } catch {
        try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return null; }
    }
    try { return await capture(stream); } catch (e) {
        console.error("[StickerCorner] Untertitel: Mikrofon:", e);
        stream.getTracks().forEach(t => t.stop());
        return null;
    }
}

/** Mac: Discords Ausgabe über ein Loopback-Gerät (BlackHole), falls der Nutzer es eingerichtet hat */
async function openLoopbackDevice(): Promise<Capture | null> {
    try {
        // Nimmt Discord das Gerät selbst als Mikrofon (Stimmverzerrer auf dem Mac), steckt darin deine Stimme, nicht die der anderen
        let discordIn = "";
        try { const id = MediaEngineStore.getInputDeviceId?.(); discordIn = MediaEngineStore.getInputDevices?.()?.[id]?.name ?? ""; } catch { }
        const dev = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === "audioinput" && /BlackHole|Loopback Audio|Soundflower/i.test(d.label)
            && !(discordIn && (d.label === discordIn || d.label.includes(discordIn) || discordIn.includes(d.label))));
        if (!dev) return null;
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: dev.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
        return await capture(stream);
    } catch (e) {
        console.warn("[StickerCorner] Untertitel: Loopback-Gerät:", e);
        return null;
    }
}

// ---------- Sitzung ----------

interface Live { uttId: number; text: string; final: boolean; at: number; }

interface Session {
    channelId: string;
    guildId: string | null;
    selfId: string;
    msgId: string | null;
    secret: boolean;
    consent: Set<string>;
    seg: Segmenter;
    lines: (Line & { uttId: number; })[];
    live: Map<string, Live>;
    finals: Set<number>;
    mic: Capture | null;
    loop: Capture | null;
    remote: "native" | "device" | null;
    engine: { model: string; gpu: boolean; };
    started: number;
    timers: ReturnType<typeof setInterval>[];
}

let session: Session | null = null;
/** beim Beenden: letzte Stücke werden noch erkannt, die Sitzung ist aber schon zu */
let draining: Session | null = null;
/** läuft gerade ein Beenden (bis zu 15 s Nachlauf)? Ein neuer Start wartet darauf, sonst beendet das alte Beenden
 *  danach Whisper und Ton-Helfer der neuen Sitzung */
let stopping: Promise<void> | null = null;
let busy = false;
let gen = 0;
let last: { lines: Line[]; started: number; channelName: string; msgId: string | null; selfId: string; guildId: string | null; } | null = null;
/** ✅ nach dem Ende zurückgenommen (Hinweis-ID → Personen): auch ein schon offenes Protokoll-Fenster blendet sie aus */
const revoked = new Map<string, Set<string>>();
let revokedRev = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(f => f());
export const captionsActive = () => !!session;

/** Leute im Call (ohne dich) */
function others(s: Session): string[] {
    try { return Object.keys(VoiceStateStore.getVoiceStatesForChannel(s.channelId) ?? {}).filter(id => id !== s.selfId); } catch { return []; }
}

// ---- Erkennen: eine Anfrage nach der anderen, Endstücke vor Zwischenständen ----

const pending: Job[] = [];
let pumping = false;

function enqueue(jobs: Job[]) {
    for (const j of jobs) {
        if (j.kind === "interim") {
            // nur der neueste Zwischenstand je Person zählt
            const i = pending.findIndex(p => p.kind === "interim" && p.userId === j.userId);
            if (i >= 0) pending.splice(i, 1);
            pending.push(j);
        } else {
            const i = pending.findIndex(p => p.kind === "interim");
            pending.splice(i < 0 ? pending.length : i, 0, j);
            for (let k = pending.length - 1; k >= 0; k--) if (pending[k].kind === "interim" && pending[k].uttId === j.uttId) pending.splice(k, 1);
        }
    }
    void pump();
}

async function pump() {
    if (pumping) return;
    pumping = true;
    try {
        while (pending.length) {
            const s = session ?? draining;
            const j = pending.shift()!;
            if (!s) { pending.length = 0; break; }
            if (j.kind === "interim" && s.finals.has(j.uttId)) continue;
            let req: { pcm?: Float32Array; fromMs?: number; toMs?: number; language: string; } | null = null;
            if (j.source === "self") { const pcm = s.mic?.ring.slice(j.fromMs, j.toMs); if (pcm) req = { pcm, language: language() }; }
            else if (s.remote === "device") { const pcm = s.loop?.ring.slice(j.fromMs, j.toMs); if (pcm) req = { pcm, language: language() }; }
            else if (s.remote === "native") req = { fromMs: j.fromMs, toMs: j.toMs, language: language() };
            if (!req) continue;
            const res = await Native.captionsTranscribe(req).catch(() => ({ error: "failed" } as const));
            if ((session ?? draining) !== s) break;
            // Zustimmung während der Erkennung zurückgenommen → nicht anzeigen
            if (!s.consent.has(j.userId)) continue;
            const text = cleanText((res as any).text ?? "");
            if (j.kind === "final") {
                s.finals.add(j.uttId);
                const cur = s.live.get(j.userId);
                if (text) {
                    s.lines.push({ uttId: j.uttId, userId: j.userId, name: nameOf(j.userId, s.guildId), startMs: j.fromMs, endMs: j.toMs, text });
                    s.live.set(j.userId, { uttId: j.uttId, text, final: true, at: Date.now() });
                } else if (cur?.uttId === j.uttId) s.live.delete(j.userId);
            } else if (text && !s.finals.has(j.uttId)) {
                s.live.set(j.userId, { uttId: j.uttId, text, final: false, at: Date.now() });
            }
            render();
        }
    } finally { pumping = false; }
}

// ---- Wer spricht ----

function readSpeaking() {
    const s = session;
    if (!s) return;
    const now = Date.now();
    const inCall = new Set([s.selfId, ...others(s)]);
    for (const id of inCall) {
        let on = false;
        try { on = !!SpeakingStore.isSpeaking?.(id); } catch { }
        s.seg.speaking(id, on, now);
    }
    // Wer den Call verlassen hat (auch mitten im Satz), spricht nicht mehr – sonst gälte er für immer als „an“
    for (const id of s.seg.speakingIds()) if (!inCall.has(id)) s.seg.speaking(id, false, now);
}

function tick() {
    const s = session;
    if (!s) return;
    if (SelectedChannelStore.getVoiceChannelId() !== s.channelId) { void stopCaptions("left"); return; }
    readSpeaking();
    enqueue(s.seg.tick(Date.now()));
}

// ---- Zustimmung über Reaktionen ----

const emojiPath = (e: string) => encodeURIComponent(e);

async function reactionUsers(s: Session, emoji: string): Promise<string[] | null> {
    try {
        const r: any = await RestAPI.get({ url: "/channels/" + s.channelId + "/messages/" + s.msgId + "/reactions/" + emojiPath(emoji), query: { limit: 100 } });
        return (r?.body ?? []).map((u: any) => String(u.id));
    } catch (e: any) {
        if (e?.status === 404) return []; // noch keine Reaktion
        return null;
    }
}

function setConsent(s: Session, ids: Iterable<string>) {
    const next = new Set(ids);
    // Wer startet, stimmt zu – auch wenn das eigene ✅ in der Abfrage (noch) fehlt; Beenden geht über den Knopf
    next.add(s.selfId);
    for (const id of s.consent) {
        if (next.has(id)) continue;
        // ✅ zurückgenommen → nicht mehr mitschreiben, rückwirkend aus dem Protokoll
        s.seg.forget(id);
        s.live.delete(id);
        const before = s.lines.length;
        s.lines = s.lines.filter(l => l.userId !== id);
        if (id !== s.selfId && before !== s.lines.length) note(TXT.running(), TXT.withdrawn(nameOf(id, s.guildId)), "info", { ms: 8000 });
    }
    s.consent = next;
    emit();
    renderStatus();
}

async function pollConsent() {
    const s = session;
    if (!s?.msgId) return;
    const [yes, no] = await Promise.all([reactionUsers(s, YES), reactionUsers(s, NO)]);
    if (session !== s) return;
    if (no?.length) { void stopCaptions("objected", no[0]); return; }
    if (yes) setConsent(s, yes);
}

/**
 * ✅ zurückgenommen, nachdem die Runde schon zu ist (im Nachlauf oder nach dem Call): rückwirkend aus dem, was noch
 * erkannt wird, und aus dem fertigen Protokoll. ids = null: alle ✅ entfernt (außer deinem).
 */
function withdrawEnded(msgId: string, ids: string[] | null) {
    const d = draining;
    if (d?.msgId === msgId) setConsent(d, ids ? [...d.consent].filter(x => !ids.includes(x)) : [d.selfId]);
    const l = last;
    if (l?.msgId !== msgId) return;
    const gone = (id: string) => id !== l.selfId && (!ids || ids.includes(id));
    const who = [...new Set(l.lines.map(x => x.userId).filter(gone))];
    if (!who.length) return;
    const set = revoked.get(msgId) ?? new Set<string>();
    who.forEach(id => set.add(id));
    revoked.set(msgId, set);
    revokedRev++;
    const kept = l.lines.filter(x => !gone(x.userId));
    last = kept.length ? { ...l, lines: kept } : null;
    for (const id of who) note(TXT.stopped(), TXT.withdrawnAfter(nameOf(id, l.guildId)), "info", { ms: 8000 });
    emit();
}

function onReaction(a: any) {
    const s = session;
    if (!s?.msgId || a?.messageId !== s.msgId) {
        // Runde schon zu: Zurücknehmen gilt weiter (Widerspruch ❌ hat nichts mehr zu beenden)
        const mid = a?.messageId ? String(a.messageId) : "";
        if (!mid || (draining?.msgId !== mid && last?.msgId !== mid)) return;
        const uid = String(a?.userId ?? "");
        if (a.type === "MESSAGE_REACTION_REMOVE" && a?.emoji?.name === YES && uid) withdrawEnded(mid, [uid]);
        else if (a.type === "MESSAGE_REACTION_REMOVE_ALL" || (a.type === "MESSAGE_REACTION_REMOVE_EMOJI" && a?.emoji?.name === YES)) withdrawEnded(mid, null);
        return;
    }
    const emoji = a?.emoji?.name;
    const uid = String(a?.userId ?? "");
    if (a.type === "MESSAGE_REACTION_ADD") {
        if (emoji === NO) { void stopCaptions("objected", uid); return; }
        if (emoji === YES && uid) setConsent(s, [...s.consent, uid]);
    } else if (a.type === "MESSAGE_REACTION_REMOVE") {
        if (emoji === YES && uid) setConsent(s, [...s.consent].filter(x => x !== uid));
    } else {
        void pollConsent(); // alle Reaktionen entfernt o. Ä.
    }
}

function onDelete(a: any) {
    const s = session;
    if (!s?.msgId) return;
    const ids: string[] = a?.type === "MESSAGE_DELETE_BULK" ? (a.ids ?? []) : [a?.id];
    if (ids.includes(s.msgId)) void stopCaptions("deleted");
}

/** Text so senden, wie der Chat es verlangt: im Geheimchat verschlüsselt, sonst offen. null = darf nicht */
async function outgoing(channelId: string, text: string): Promise<string | null> {
    const ch: any = ChannelStore.getChannel(channelId);
    if (ch && (ch.type === 1 || ch.type === 3)) {
        const mode = await secretMode(channelId);
        if (mode === "block") return null;
        if (mode === "secret") return await sealText(channelId, text);
    }
    return text;
}

async function postNotice(s: Session): Promise<"ok" | "secret" | "failed"> {
    const content = await outgoing(s.channelId, TXT.ask(s.selfId)).catch(() => null);
    if (content == null) return "secret";
    try {
        const r: any = await RestAPI.post({ url: "/channels/" + s.channelId + "/messages", body: { content, flags: 4 /* keine Link-Vorschau */ } });
        const id = r?.body?.id;
        if (!id) return "failed";
        s.msgId = String(id);
        s.secret = content !== TXT.ask(s.selfId);
        // dein eigenes ✅ – sichtbar, dass du mitgeschrieben wirst, und die Vorlage zum Draufklicken für die anderen
        await RestAPI.put({ url: "/channels/" + s.channelId + "/messages/" + s.msgId + "/reactions/" + emojiPath(YES) + "/@me" }).catch(() => { });
        return "ok";
    } catch (e) {
        console.error("[StickerCorner] Untertitel: Hinweis senden:", e);
        return "failed";
    }
}

async function markEnded(s: Session) {
    if (!s.msgId) return;
    const t = new Date();
    const text = TXT.ask(s.selfId) + TXT.askEnded(String(t.getHours()).padStart(2, "0") + ":" + String(t.getMinutes()).padStart(2, "0"));
    try {
        const content = s.secret ? await sealText(s.channelId, text) : text;
        if (content) await RestAPI.patch({ url: "/channels/" + s.channelId + "/messages/" + s.msgId, body: { content } });
    } catch (e) { console.warn("[StickerCorner] Untertitel: Hinweis als beendet markieren:", e); }
}

// ---------- Start ----------

function IntroModal({ modalProps, done }: { modalProps: RenderModalProps; done(ok: boolean): void; }) {
    return (
        <Modal {...modalProps} title={TXT.introTitle()} actions={[
            { text: TXT.cancel(), variant: "secondary", onClick: () => { done(false); modalProps.onClose(); } },
            { text: TXT.understood(), variant: "primary", onClick: () => { done(true); modalProps.onClose(); } },
        ] as any}>
            <div className={cl("clip-consent")}>
                <p>{TXT.intro1()}</p>
                <p>{TXT.intro2()}</p>
                <p>{TXT.intro3()}</p>
                <p className={cl("clip-consent-law")}>{TXT.introLaw()}</p>
            </div>
        </Modal>
    );
}

function askIntro(): Promise<boolean> {
    return new Promise(resolve => {
        let answered = false;
        openModal(props => (
            <IntroModal modalProps={{ ...props, onClose: () => { if (!answered) resolve(false); answered = true; props.onClose(); } }} done={ok => {
                if (answered) return;
                answered = true;
                if (ok) settings.store.captionsIntro = true;
                resolve(ok);
            }} />
        ));
    });
}

const minutesFor = (bytes: number) => {
    // grob mit 50 Mbit/s gerechnet, mindestens 1 Minute
    const m = Math.max(1, Math.round(bytes / (6.25e6 * 60)));
    const hi = Math.max(m + 1, m * 3);
    return de() ? "etwa " + m + "–" + hi + " Minuten" : "about " + m + "–" + hi + " minutes";
};

/**
 * Fehlt Programm oder Modell? Ohne approved nur die Meldung mit „Herunterladen“ zeigen (der Knopf startet neu mit
 * approved) – so hängt nichts, wenn die Meldung einfach weggeklickt wird. true = alles da
 */
async function ensureInstalled(st: State, model: ModelId, my: number, approved: boolean): Promise<boolean> {
    const win = st.platform === "win32";
    const runtime = win ? (st.arch === "arm64" ? "arm64" : st.nvidia && wantGpu() ? "cuda" : "cpu") : "cli";
    const hasRuntime = st.runtimes.includes(runtime);
    const hasModel = st.models[model];
    if (hasRuntime && hasModel) return true;
    if (!win && st.platform !== "darwin") { note(TXT.error(), TXT.linux(), "error", { ms: 9000 }); return false; }
    if (!win && !hasRuntime && !st.brew) { note(TXT.needWhisper(), TXT.needMac() + " " + TXT.noBrew(), "error", { ms: 20000 }); return false; }

    const parts: string[] = [];
    let total = 0;
    if (!hasRuntime && win) {
        const b = (st.sizes as any)[runtime] as number;
        total += b;
        parts.push((runtime === "cuda" ? (de() ? "Whisper für NVIDIA-Grafikkarten " : "Whisper for NVIDIA graphics cards ") : "Whisper ") + mb(b));
    }
    if (!hasModel) { total += st.sizes[model]; parts.push((de() ? "Sprachmodell " : "speech model ") + MODEL_NAME[model] + " " + mb(st.sizes[model])); }
    const text = (!win && !hasRuntime ? TXT.needMac() + " " : "") + TXT.needText(parts.join(" + "), mb(total), minutesFor(total));

    if (!approved) {
        note(TXT.needWhisper(), text, "info", { action: { label: TXT.download(), run: () => void startCaptions(true) } });
        return false;
    }
    if (my !== gen) return false;

    const r = await Native.captionsInstall({ model, gpu: wantGpu() });
    if (!r.ok && r.error !== "busy") { note(TXT.error(), TXT.loadFailed(r.error ?? "?"), "error", { ms: 12000 }); return false; }
    for (; ;) {
        await new Promise(res => setTimeout(res, 500));
        if (my !== gen) { Native.captionsCancelInstall(); return false; }
        const j = (await Native.captionsState()).job;
        if (!j) return false;
        if (j.state === "running") {
            const what = j.step === "brew" ? "" : j.step === "runtime" ? "Whisper" : (de() ? "Sprachmodell " : "speech model ") + MODEL_NAME[model];
            note(TXT.needWhisper(), j.step === "brew" ? TXT.brewing() : TXT.loading(what), "work", {
                progress: j.step === "brew" ? 0.3 : j.progress,
                action: { label: TXT.stopDownload(), run: () => { Native.captionsCancelInstall(); } },
            });
            continue;
        }
        if (j.state === "done") return true;
        if (j.state === "cancelled") { closeNotice(); return false; }
        const why = j.error ?? "failed";
        note(TXT.error(), why === "hash" ? TXT.hashFailed() : why === "noBrew" ? TXT.noBrew() : TXT.loadFailed(why), "error", { ms: 15000 });
        return false;
    }
}

export async function startCaptions(approved = false) {
    if (session || busy) return;
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (!channelId) { note(TXT.error(), TXT.notInCall(), "error", { ms: 6000 }); return; }
    if (!IS_DISCORD_DESKTOP) { note(TXT.error(), TXT.web(), "error", { ms: 9000 }); return; }
    if (!isWin() && !isMac()) { note(TXT.error(), TXT.linux(), "error", { ms: 9000 }); return; }
    busy = true;
    emit();
    const my = ++gen;
    let mic: Capture | null = null, loop: Capture | null = null, remote: Session["remote"] = null;
    let ok = false;
    try {
        // Vorige Sitzung wird noch zu Ende erkannt: abwarten, bis sie Whisper und Ton freigegeben hat
        if (stopping) {
            note(TXT.starting(), TXT.finishing(), "work");
            await stopping;
            if (my !== gen || SelectedChannelStore.getVoiceChannelId() !== channelId) return;
        }
        if (!settings.store.captionsIntro && !await askIntro()) return;
        let st = await Native.captionsState();
        const model = pickModel(st);
        if (!await ensureInstalled(st, model, my, approved)) return;
        if (my !== gen || SelectedChannelStore.getVoiceChannelId() !== channelId) return;

        st = await Native.captionsState();
        const gpuGuess = (st.platform === "win32" && st.nvidia && wantGpu() && st.runtimes.includes("cuda")) || (st.platform === "darwin" && st.arch === "arm64");
        note(TXT.starting(), TXT.startingText(MODEL_NAME[model], gpuGuess), "work", { progress: 0.5 });
        const eng = await Native.captionsEngineStart({ model, language: language(), gpu: wantGpu() });
        if (!eng.ok) {
            const msg = eng.error === "noRuntime" || eng.error === "noModel" ? TXT.loadFailed(eng.error) : TXT.startFailed();
            note(TXT.error(), msg, "error", { ms: 12000 });
            return;
        }
        if (my !== gen || SelectedChannelStore.getVoiceChannelId() !== channelId) { void Native.captionsEngineStop(); return; }

        const hints: string[] = [];
        if (eng.fellBack) hints.push(TXT.gpuFellBack());
        if (isWin()) {
            const r = await Native.captionsRemoteStart().catch(() => ({ ok: false, reason: "failed" } as const));
            if (r.ok) remote = "native";
            else hints.push(r.reason === "old" ? TXT.noRemoteWinOld() : TXT.noRemote());
        } else {
            loop = await openLoopbackDevice();
            if (loop) remote = "device"; else hints.push(TXT.noRemoteMac());
        }
        mic = await openMic();
        if (!mic) hints.push(TXT.noMic());
        if (my !== gen || SelectedChannelStore.getVoiceChannelId() !== channelId) return;

        const selfId = UserStore.getCurrentUser()?.id;
        const ch: any = ChannelStore.getChannel(channelId);
        if (!selfId || !ch) return;
        const s: Session = {
            channelId, guildId: ch.guild_id ?? null, selfId, msgId: null, secret: false,
            consent: new Set([selfId]), seg: null as any, lines: [], live: new Map(), finals: new Set(),
            mic, loop, remote, engine: { model: MODEL_NAME[model], gpu: !!eng.gpu }, started: Date.now(), timers: [],
        };
        s.seg = new Segmenter(selfId, id => s.consent.has(id), remote === "device" ? { latencyMs: 60 } : {});

        // Ohne sichtbaren Hinweis im Chat startet nichts
        const posted = await postNotice(s);
        if (posted !== "ok") { note(TXT.error(), posted === "secret" ? TXT.secretBlocked() : TXT.noPost(), "error", { ms: 15000 }); return; }
        if (my !== gen || SelectedChannelStore.getVoiceChannelId() !== channelId) { void markEnded(s); return; }

        session = s;
        ok = true;
        s.timers.push(setInterval(tick, 200));
        s.timers.push(setInterval(() => void pollConsent(), 15_000));
        s.timers.push(setInterval(() => { Native.captionsPing().catch(() => { }); }, 30_000));
        s.timers.push(setInterval(render, 250));
        SpeakingStore.addChangeListener?.(readSpeaking);
        void pollConsent();
        emit();
        renderStatus();
        note(TXT.running(), [TXT.engineLabel(s.engine.model, s.engine.gpu), ...hints].join(". ") + ".", hints.length ? "info" : "ok", { ms: hints.length ? 15000 : 6000 });
    } catch (e) {
        console.error("[StickerCorner] Untertitel:", e);
        note(TXT.error(), TXT.startFailed(), "error", { ms: 9000 });
    } finally {
        busy = false;
        if (!ok) {
            release(mic); release(loop);
            if (remote === "native") Native.captionsRemoteStop().catch(() => { });
            if (!session) Native.captionsEngineStop().catch(() => { });
        }
        emit();
    }
}

// ---------- Ende ----------

type StopWhy = "user" | "left" | "objected" | "deleted" | "setting" | "plugin";

export function stopCaptions(why: StopWhy = "user", who?: string): Promise<void> {
    const s = session;
    if (!s) {
        gen++; // bricht einen laufenden Start ab
        if (why === "plugin") draining = null; // Plugin aus: Nachlauf nicht mehr abwarten
        emit();
        return stopping ?? Promise.resolve();
    }
    const p: Promise<void> = finish(s, why, who).finally(() => { if (stopping === p) stopping = null; emit(); });
    stopping = p;
    return p;
}

async function finish(s: Session, why: StopWhy, who?: string) {
    session = null;
    draining = null;
    gen++;
    s.timers.forEach(clearInterval);
    SpeakingStore.removeChangeListener?.(readSpeaking);
    clearOverlay();
    // Laufendes noch abschließen (nicht bei Widerspruch: dann wird ab sofort nichts mehr erkannt)
    const tail = why === "objected" || why === "deleted" ? [] : s.seg.flush(Date.now());
    pending.length = 0;
    if (tail.length && why !== "plugin") {
        draining = s;
        enqueue(tail);
        const until = Date.now() + 15_000;
        while ((pending.length || pumping) && Date.now() < until && draining === s) await new Promise(r => setTimeout(r, 200));
        if (draining === s) draining = null;
        pending.length = 0;
    }
    release(s.mic); release(s.loop);
    if (s.remote === "native") Native.captionsRemoteStop().catch(() => { });
    Native.captionsEngineStop().catch(() => { });
    void markEnded(s);
    emit();

    if (why === "objected") note(TXT.stopped(), TXT.objected(who ? nameOf(who, s.guildId) : "?"), "info", { ms: 12000 });
    else if (why === "deleted") note(TXT.stopped(), TXT.deleted(), "info", { ms: 12000 });
    else if (why === "plugin") return;

    const lines = s.lines.filter(l => s.consent.has(l.userId)).map(({ uttId, ...l }) => l).sort((a, b) => a.startMs - b.startMs);
    if (!lines.length) { if (why === "user" || why === "left" || why === "setting") note(TXT.stopped(), "", "info", { ms: 4000 }); return; }
    const ch: any = ChannelStore.getChannel(s.channelId);
    last = { lines, started: s.started, channelName: ch?.name || (de() ? "Call" : "call"), msgId: s.msgId, selfId: s.selfId, guildId: s.guildId };
    if (settings.store.captionsSummary === "off") { note(TXT.stopped(), "", "info", { ms: 4000 }); return; }
    const sum = summarize(lines);
    const people = new Set(lines.map(l => l.userId)).size;
    note(TXT.ready(), TXT.readyText(lines.length, sum.minutes, people), "ok", { action: { label: TXT.open(), run: () => { closeNotice(); openTranscript(); } } });
}

// ---------- Anzeige im Call ----------

let overlay: HTMLDivElement | null = null;
let statusEl: HTMLDivElement | null = null;
const boxes = new Map<string, HTMLDivElement>();
const SHOW_MS = 7000;

function clearOverlay() {
    overlay?.remove(); overlay = null;
    statusEl?.remove(); statusEl = null;
    boxes.clear();
}

/** Discords Video-Kachel der Person im Call (Kamera oder Avatar); nur sichtbare */
function tileOf(userId: string): DOMRect | null {
    const el = document.querySelector('[data-selenium-video-tile="' + CSS.escape(userId) + '"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 80 || r.height < 50 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return null;
    return r;
}

const clip = (t: string, n = 160) => t.length > n ? "… " + t.slice(t.length - n).replace(/^\S*\s/, "") : t;

function render() {
    const s = session;
    if (!s) { clearOverlay(); return; }
    overlay ??= Object.assign(document.createElement("div"), { className: cl("cap-layer") });
    if (!overlay.isConnected) document.body.appendChild(overlay);
    const now = Date.now();
    const shown = new Set<string>();
    const floating: [string, Live][] = [];
    for (const [uid, l] of s.live) {
        if (l.final && now - l.at > SHOW_MS) { s.live.delete(uid); continue; }
        if (!l.final && now - l.at > SHOW_MS * 2) { s.live.delete(uid); continue; }
        const r = tileOf(uid);
        if (!r) { floating.push([uid, l]); continue; }
        shown.add(uid);
        let box = boxes.get(uid);
        if (!box) { box = document.createElement("div"); boxes.set(uid, box); overlay.appendChild(box); }
        box.className = cl("cap-box") + (l.final ? "" : " " + cl("cap-interim"));
        box.textContent = clip(l.text);
        const w = Math.min(r.width - 24, 560);
        box.style.width = w + "px";
        box.style.left = Math.round(r.left + (r.width - w) / 2) + "px";
        box.style.top = "";
        box.style.bottom = Math.round(innerHeight - r.bottom + Math.min(44, r.height * 0.18)) + "px";
    }
    // Ohne sichtbare Kachel (Call-Ansicht zu, Chat offen): Leiste unten mit Namen
    if (floating.length) {
        shown.add("_bar");
        let bar = boxes.get("_bar");
        if (!bar) { bar = document.createElement("div"); boxes.set("_bar", bar); overlay.appendChild(bar); }
        bar.className = cl("cap-bar");
        bar.replaceChildren(...floating.slice(-3).map(([uid, l]) => {
            const row = document.createElement("div");
            row.className = cl("cap-row") + (l.final ? "" : " " + cl("cap-interim"));
            const n = document.createElement("span");
            n.className = cl("cap-name");
            n.textContent = nameOf(uid, s.guildId);
            const t = document.createElement("span");
            t.textContent = clip(l.text, 200);
            row.append(n, t);
            return row;
        }));
    }
    for (const [k, b] of boxes) if (!shown.has(k)) { b.remove(); boxes.delete(k); }
}

/** Sichtbarer Hinweis für dich: läuft, wer zugestimmt hat, wer nicht mitgeschrieben wird, Beenden */
function renderStatus() {
    const s = session;
    if (!s) { statusEl?.remove(); statusEl = null; return; }
    if (!statusEl) {
        statusEl = document.createElement("div");
        statusEl.className = cl("cap-status");
        statusEl.setAttribute("role", "status");
    }
    if (!statusEl.isConnected) document.body.appendChild(statusEl);
    const all = [s.selfId, ...others(s)];
    const agreed = all.filter(id => s.consent.has(id));
    const missing = all.filter(id => !s.consent.has(id)).map(id => nameOf(id, s.guildId));
    const bar = document.createElement("div");
    bar.className = cl("clip-note-bar");
    const body = document.createElement("div");
    body.className = cl("cap-status-body");
    const head = document.createElement("div");
    head.className = cl("clip-note-title");
    head.textContent = "📝 " + TXT.running() + " · " + TXT.statusCount(agreed.length, all.length);
    const sub = document.createElement("div");
    sub.className = cl("clip-note-text");
    sub.textContent = TXT.engineLabel(s.engine.model, s.engine.gpu) + (s.remote ? "" : " · " + TXT.onlyYou()) + (missing.length ? " · " + TXT.waitingFor(missing.join(", ")) : "");
    body.append(head, sub);
    const b = document.createElement("button");
    b.className = cl("cap-stop");
    b.textContent = TXT.stop();
    b.onclick = () => void stopCaptions("user");
    statusEl.replaceChildren(bar, body, b);
}

// ---------- Protokoll + Zusammenfassung ----------

function TranscriptModal({ modalProps, data: initial }: { modalProps: RenderModalProps; data: NonNullable<typeof last>; }) {
    // nimmt jemand sein ✅ zurück, während das Fenster offen ist, verschwindet er sofort auch hier
    const [, force] = React.useReducer((x: number) => x + 1, 0);
    React.useEffect(() => { listeners.add(force); return () => void listeners.delete(force); }, []);
    const rev = revokedRev;
    const data = React.useMemo(() => {
        const out = initial.msgId ? revoked.get(initial.msgId) : null;
        return out?.size ? { ...initial, lines: initial.lines.filter(l => !out.has(l.userId)) } : initial;
    }, [initial, rev]);
    const sum: Summary = React.useMemo(() => summarize(data.lines), [data]);
    const text = React.useMemo(() => transcriptText(data.lines), [data]);
    const [ai, setAi] = React.useState<{ text?: string; model?: string; busy: boolean; }>({ busy: true });
    const [copied, setCopied] = React.useState(false);
    React.useEffect(() => {
        let alive = true;
        Native.captionsSummarize({ transcript: text, lang: de() ? "de" : "en" })
            .then(r => { if (alive) setAi({ text: r.text, model: r.model, busy: false }); })
            .catch(() => { if (alive) setAi({ busy: false }); });
        return () => { alive = false; };
    }, [text]);
    const full = () => {
        const head = (de() ? "Call-Protokoll" : "Call transcript") + " · " + data.channelName + " · " + new Date(data.started).toLocaleString(de() ? "de-DE" : "en-US");
        const summary = ai.text ?? sum.points.map(p => "- " + p).join("\n");
        return head + "\n\n" + TXT.summaryHead() + ":\n" + summary + "\n\n" + TXT.transcript() + ":\n" + text + "\n";
    };
    const toChat = () => {
        const id = SelectedChannelStore.getChannelId();
        const ch = id ? ChannelStore.getChannel(id) : null;
        if (!ch) { note(TXT.error(), TXT.noChannel(), "error", { ms: 6000 }); return; }
        const d = new Date(data.started), p = (n: number) => String(n).padStart(2, "0");
        const f = new File([full()], "call-" + d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "_" + p(d.getHours()) + "-" + p(d.getMinutes()) + ".txt", { type: "text/plain" });
        UploadHandler.promptToUpload([f], ch, DraftType.ChannelMessage);
        modalProps.onClose();
    };
    return (
        <Modal {...modalProps} title={TXT.modalTitle() + " · " + data.channelName} actions={[
            { text: TXT.discard(), variant: "secondary", onClick: () => { last = null; emit(); modalProps.onClose(); } },
            { text: copied ? TXT.copied() : TXT.copy(), variant: "secondary", onClick: () => { void copyToClipboard(full()).then(() => setCopied(true)); } },
            { text: TXT.toChat(), variant: "primary", onClick: toChat },
        ] as any}>
            <div className={cl("cap-modal")}>
                <div className={cl("cap-sec-head")}>{TXT.summaryHead()} <span className={cl("cap-muted")}>· {ai.busy ? TXT.summarizing() : ai.text ? TXT.summaryOllama(ai.model ?? "") : TXT.summaryPlain()}</span></div>
                {ai.text
                    ? <div className={cl("cap-summary")}>{ai.text}</div>
                    : <ul className={cl("cap-points")}>{sum.points.map((p, i) => <li key={i}>{p}</li>)}</ul>}
                <div className={cl("cap-facts")}>
                    <div><span className={cl("cap-muted")}>{TXT.speakers()}:</span> {sum.speakers.map(x => x.name + " " + Math.round(x.share * 100) + " %").join(" · ")} · {sum.minutes} min</div>
                    {sum.topics.length > 0 && <div><span className={cl("cap-muted")}>{TXT.topics()}:</span> {sum.topics.join(", ")}</div>}
                </div>
                <div className={cl("cap-sec-head")}>{TXT.transcript()}</div>
                <div className={cl("cap-transcript")}>
                    {data.lines.map((l, i) => (
                        <div key={i} className={cl("cap-line")}>
                            <span className={cl("cap-time")}>{new Date(l.startMs).toLocaleTimeString(de() ? "de-DE" : "en-US", { hour: "2-digit", minute: "2-digit" })}</span>
                            <span className={cl("cap-name")}>{l.name}</span>
                            <span>{l.text}</span>
                        </div>
                    ))}
                </div>
            </div>
        </Modal>
    );
}

export function openTranscript() {
    const data = last;
    if (!data) return;
    openModal(props => <TranscriptModal modalProps={props} data={data} />);
}

// ---------- Knopf im Voice-Panel ----------

function CaptionsIcon({ width = 20, height = 20, className }: { width?: number; height?: number; className?: string; }) {
    // Bildschirm mit zwei Untertitel-Zeilen – eigenes Zeichen, nicht animiert
    return (
        <svg width={width} height={height} viewBox="0 0 24 24" className={className} aria-hidden="true">
            <path fill="currentColor" fillRule="evenodd" d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm0 2v12h16V6H4Z" />
            <path fill="currentColor" d="M6 12h7v2H6zM15 12h3v2h-3zM6 15h4v2H6zM12 15h6v2h-6z" />
        </svg>
    );
}

function openMenu(e: React.MouseEvent) {
    e.preventDefault();
    ContextMenuApi.openContextMenu(e, () => (
        <Menu.Menu navId="sc-captions" onClose={ContextMenuApi.closeContextMenu} aria-label={TXT.name()}>
            <Menu.MenuItem id="sc-cap-toggle" label={session ? TXT.stop() : TXT.name()} action={() => session ? void stopCaptions("user") : void startCaptions()} />
            <Menu.MenuItem id="sc-cap-last" label={TXT.lastTranscript()} disabled={!last} action={openTranscript} />
        </Menu.Menu>
    ));
}

export function CaptionsButton() {
    const [, force] = React.useReducer((x: number) => x + 1, 0);
    React.useEffect(() => { listeners.add(force); return () => void listeners.delete(force); }, []);
    const { captions } = settings.use(["captions"]);
    if (!captions) return null;
    const on = !!session;
    const tip = on ? TXT.tipOn() : TXT.tipOff();
    return (
        <PanelButton
            tooltipText={tip}
            aria-label={tip}
            aria-checked={on}
            role="switch"
            icon={CaptionsIcon}
            iconForeground={on ? cl("vfx-on") : undefined}
            className={on ? cl("vfx-button-on") : undefined}
            onClick={() => on ? void stopCaptions("user") : void startCaptions()}
            onContextMenu={openMenu}
        />
    );
}

// ---------- Start/Stopp des Plugins ----------

const onVoice = () => { if (session && SelectedChannelStore.getVoiceChannelId() !== session.channelId) void stopCaptions("left"); };
const onVoiceStates = () => { if (session) renderStatus(); };

export function startCaptionsFeature() {
    FluxDispatcher.subscribe("MESSAGE_REACTION_ADD", onReaction);
    FluxDispatcher.subscribe("MESSAGE_REACTION_REMOVE", onReaction);
    FluxDispatcher.subscribe("MESSAGE_REACTION_REMOVE_ALL", onReaction);
    FluxDispatcher.subscribe("MESSAGE_REACTION_REMOVE_EMOJI", onReaction);
    FluxDispatcher.subscribe("MESSAGE_DELETE", onDelete);
    FluxDispatcher.subscribe("MESSAGE_DELETE_BULK", onDelete);
    SelectedChannelStore.addChangeListener?.(onVoice);
    VoiceStateStore.addChangeListener?.(onVoiceStates);
    onCaptionsSettingChanged(on => { if (!on && session) void stopCaptions("setting"); });
}

export function stopCaptionsFeature() {
    FluxDispatcher.unsubscribe("MESSAGE_REACTION_ADD", onReaction);
    FluxDispatcher.unsubscribe("MESSAGE_REACTION_REMOVE", onReaction);
    FluxDispatcher.unsubscribe("MESSAGE_REACTION_REMOVE_ALL", onReaction);
    FluxDispatcher.unsubscribe("MESSAGE_REACTION_REMOVE_EMOJI", onReaction);
    FluxDispatcher.unsubscribe("MESSAGE_DELETE", onDelete);
    FluxDispatcher.unsubscribe("MESSAGE_DELETE_BULK", onDelete);
    SelectedChannelStore.removeChangeListener?.(onVoice);
    VoiceStateStore.removeChangeListener?.(onVoiceStates);
    onCaptionsSettingChanged(() => { });
    void stopCaptions("plugin");
    last = null;
}

/** nur für Tests */
export const _test = { get session() { return session; }, get last() { return last; }, render, renderStatus, tick, pollConsent, pending, dispatch: (a: any) => FluxDispatcher.dispatch(a) };
