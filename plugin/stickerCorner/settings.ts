import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

// Wird von clip.tsx gesetzt (vermeidet einen Import-Kreis settings ↔ clip)
let clipHook: (key: string, value?: any) => void = () => { };
export function onClipSettingChanged(fn: typeof clipHook) { clipHook = fn; }
function clipSettingChanged(key: string, value?: any) { try { clipHook(key, value); } catch (e) { console.error("[StickerCorner] Clip-Einstellung:", e); } }

// Wird von voiceFx.tsx gesetzt (gleicher Grund): Knopf ausgeschaltet → laufenden Effekt beenden, Mikrofon zurück
let vfxHook: (on: boolean) => void = () => { };
export function onVoiceFxSettingChanged(fn: typeof vfxHook) { vfxHook = fn; }

// Wird von captions.tsx gesetzt (gleicher Grund): Knopf ausgeschaltet → laufende Untertitel beenden
let capHook: (on: boolean) => void = () => { };
export function onCaptionsSettingChanged(fn: typeof capHook) { capHook = fn; }

const MODS = new Set(["ctrl", "control", "alt", "option", "altgr", "shift", "cmd", "command", "cmdorctrl", "commandorcontrol", "meta", "super"]);
const KEY = /^([a-z0-9]|f([1-9]|1[0-9]|2[0-4])|space|tab|insert|delete|home|end|pageup|pagedown|up|down|left|right|plus|num[0-9]|numadd|numsub|nummult|numdiv|numdec|[,.\-=/;'`[\]\\])$/;

/**
 * Darf dieser Hotkey global angemeldet werden? Nur Modifier (nicht nur Umschalt) + Taste oder eine F-Taste allein –
 * sonst würde ein halb getipptes „F“ oder ein einzelner Buchstabe in allen Programmen verschluckt.
 */
export function validClipHotkey(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const parts = value.split("+").map(p => p.trim().toLowerCase());
    if (parts.some(p => !p)) return false;
    const key = parts.pop()!;
    if (!KEY.test(key) || MODS.has(key)) return false;
    if (parts.some(p => !MODS.has(p)) || new Set(parts).size !== parts.length) return false;
    return /^f([1-9]|1[0-9]|2[0-4])$/.test(key) || parts.some(p => p !== "shift");
}

export const settings = definePluginSettings({
    language: {
        type: OptionType.SELECT,
        description: "Language / Sprache",
        options: [
            { label: "Automatic (like Discord) / Automatisch (wie Discord)", value: "auto", default: true },
            { label: "English", value: "en" },
            { label: "Deutsch", value: "de" },
        ],
    },
    sendSize: {
        type: OptionType.SELECT,
        description: "Size of sent stickers / Größe gesendeter Sticker",
        options: [
            { label: "Sticker size (max. 224 px) / Sticker-Größe", value: "small", default: true },
            { label: "Original size / Originalgröße", value: "original" },
        ],
    },
    fitsBar: {
        type: OptionType.BOOLEAN,
        description: "✨ Fits right now above the message box / Passt gerade über dem Eingabefeld",
        default: true,
    },
    autoSteal: {
        type: OptionType.BOOLEAN,
        description: "Take GIFs/stickers you send through Discord's pickers into Sticker Corner by itself, never twice / Über Discords Fenster gesendete GIFs/Sticker von selbst in Sticker Corner übernehmen, nie doppelt",
        default: true,
    },
    stealFavorites: {
        type: OptionType.BOOLEAN,
        description: "Also take your favorite GIFs from Discord's GIF picker (and make them favorites here) / Auch deine Lieblings-GIFs aus Discords GIF-Fenster übernehmen (und hier zu Favoriten machen)",
        default: false,
    },
    compressor: {
        type: OptionType.SELECT,
        description: "VosCompressor: files too big for Discord without Nitro (over 20 MB) / Dateien, die ohne Nitro zu groß sind (über 20 MB)",
        options: [
            { label: "Ask: shrink with VosCompressor? / Fragen: mit VosCompressor verkleinern?", value: "ask", default: true },
            { label: "Always shrink automatically / Immer automatisch verkleinern", value: "auto" },
            { label: "Off (Discord's error) / Aus (Discords Fehlermeldung)", value: "off" },
        ],
    },
    clips: {
        type: OptionType.BOOLEAN,
        description: "🎬 Clip hotkey: saves the last seconds of the call/stream as a video into the message box (records the others' voices too) / Clip-Hotkey: speichert die letzten Sekunden aus Call/Stream als Video ins Eingabefeld (nimmt die Stimmen der anderen mit auf)",
        default: false,
        onChange: (on: boolean) => clipSettingChanged("clips", on),
    },
    clipHotkey: {
        type: OptionType.STRING,
        description: "Clip hotkey, works everywhere (e.g. Alt+Shift+C, F8) / Clip-Hotkey, geht überall (z. B. Alt+Shift+C, F8)",
        default: "Alt+Shift+C",
        // Vencord speichert nur gültige Werte – halb getippte Tasten kommen so nie beim Hotkey an
        isValid: (v: string) => validClipHotkey(v) || "Modifier + key (e.g. Alt+Shift+C) or an F key (e.g. F8) / Modifier + Taste (z. B. Alt+Shift+C) oder eine F-Taste (z. B. F8)",
        onChange: () => clipSettingChanged("clipHotkey"),
    },
    clipSeconds: {
        type: OptionType.SELECT,
        description: "Clip length / Clip-Länge",
        options: [
            { label: "15 s", value: 15 },
            { label: "30 s", value: 30, default: true },
            { label: "60 s", value: 60 },
        ],
        onChange: () => clipSettingChanged("clipSeconds"),
    },
    clipVideo: {
        type: OptionType.SELECT,
        description: "Clip picture / Clip-Bild",
        options: [
            { label: "Stream if one is open, otherwise your screen / Stream, wenn einer offen ist, sonst dein Bildschirm", value: "auto", default: true },
            { label: "Stream if one is open, otherwise the Discord window / Stream, wenn einer offen ist, sonst das Discord-Fenster", value: "window" },
        ],
        onChange: () => clipSettingChanged("clipVideo"),
    },
    clipMusic: {
        type: OptionType.BOOLEAN,
        description: "🎵 Music in clips (Spotify, Apple Music, TIDAL, Deezer …) – Windows only. Off: everything else on the PC is recorded, music apps are left out / Musik (Spotify u. ä.) im Clip – nur Windows. Aus: alles andere am PC wird aufgenommen, Musik-Programme bleiben draußen",
        default: false,
        onChange: () => clipSettingChanged("clipMusic"),
    },
    clipConsent: {
        type: OptionType.BOOLEAN,
        description: "Clip notice confirmed",
        default: false,
        hidden: true,
    },
    voiceFx: {
        type: OptionType.BOOLEAN,
        description: "🎙️ Voice changer button in the voice panel (deep, high, robot, radio – right-click to choose) / Stimmverzerrer-Knopf im Voice-Panel (tief, hoch, Roboter, Funkgerät – Rechtsklick zum Wählen)",
        default: true,
        onChange: (v: boolean) => { try { vfxHook(!!v); } catch (e) { console.error("[StickerCorner] Stimmverzerrer-Einstellung:", e); } },
    },
    vfxPreset: {
        type: OptionType.STRING,
        description: "Last voice changer effect",
        default: "deep",
        hidden: true,
    },
    vfxPrevInput: {
        type: OptionType.STRING,
        description: "Microphone before the voice changer (restored after a crash)",
        default: "",
        hidden: true,
    },
    captions: {
        type: OptionType.BOOLEAN,
        description: "📝 Live subtitles button in the voice panel – local Whisper, only people who agree with ✅ are transcribed / Live-Untertitel-Knopf im Voice-Panel – Whisper lokal, mitgeschrieben wird nur, wer mit ✅ zustimmt",
        default: true,
        onChange: (v: boolean) => { try { capHook(!!v); } catch (e) { console.error("[StickerCorner] Untertitel-Einstellung:", e); } },
    },
    captionsModel: {
        type: OptionType.SELECT,
        description: "Live subtitles: speech model (downloaded once) / Live-Untertitel: Sprachmodell (einmal heruntergeladen)",
        options: [
            { label: "Automatic: large-v3-turbo with graphics card, otherwise small / Automatisch: large-v3-turbo mit Grafikkarte, sonst small", value: "auto", default: true },
            { label: "base – fastest, less exact (60 MB) / am schnellsten, ungenauer", value: "base" },
            { label: "small – good on any PC (190 MB) / gut auf jedem PC", value: "small" },
            { label: "large-v3-turbo – best, needs a graphics card or Apple Silicon (574 MB) / am besten, braucht Grafikkarte oder Apple Silicon", value: "turbo" },
        ],
    },
    captionsLanguage: {
        type: OptionType.SELECT,
        description: "Live subtitles: language spoken in the call / Live-Untertitel: Sprache im Call",
        options: [
            { label: "Like Discord / Wie Discord", value: "discord", default: true },
            { label: "Detect automatically / Automatisch erkennen", value: "auto" },
            { label: "Deutsch", value: "de" },
            { label: "English", value: "en" },
        ],
    },
    captionsGpu: {
        type: OptionType.SELECT,
        description: "Live subtitles: computing / Live-Untertitel: Rechnen",
        options: [
            { label: "Graphics card if possible (NVIDIA: 736 MB package) / Grafikkarte, wenn möglich (NVIDIA: Paket 736 MB)", value: "auto", default: true },
            { label: "Processor only (9 MB package) / Nur Prozessor (Paket 9 MB)", value: "cpu" },
        ],
    },
    captionsSummary: {
        type: OptionType.SELECT,
        description: "Live subtitles: after the call / Live-Untertitel: nach dem Call",
        options: [
            { label: "Offer transcript and summary / Protokoll und Zusammenfassung anbieten", value: "ask", default: true },
            { label: "Nothing (transcript is discarded) / Nichts (Protokoll wird verworfen)", value: "off" },
        ],
    },
    captionsIntro: {
        type: OptionType.BOOLEAN,
        description: "Live subtitles explanation confirmed",
        default: false,
        hidden: true,
    },
    secretChat: {
        type: OptionType.BOOLEAN,
        description: "🔒 Secret chat: lock button in DMs – messages and attachments end-to-end encrypted between Sticker Corner users / Geheimchat: Schloss-Knopf in DMs – Nachrichten und Anhänge Ende-zu-Ende verschlüsselt zwischen Sticker-Corner-Nutzern",
        default: true,
    },
    sounds: {
        type: OptionType.BOOLEAN,
        description: "Sounds (slot machine, ticket helper) / Klänge",
        default: true,
    },
    soundVolume: {
        type: OptionType.SLIDER,
        description: "Sound volume / Lautstärke",
        markers: [0, 25, 50, 75, 100],
        default: 60,
        stickToMarkers: false,
    },
    serverUrl: {
        type: OptionType.STRING,
        description: "Sticker server address",
        default: "https://stickers.verfremdet.com",
        restartNeeded: true,
    },
});
