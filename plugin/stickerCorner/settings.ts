import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

// Wird von clip.tsx gesetzt (vermeidet einen Import-Kreis settings ↔ clip)
let clipHook: (key: string, value?: any) => void = () => { };
export function onClipSettingChanged(fn: typeof clipHook) { clipHook = fn; }
function clipSettingChanged(key: string, value?: any) { try { clipHook(key, value); } catch (e) { console.error("[StickerCorner] Clip-Einstellung:", e); } }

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
    clipConsent: {
        type: OptionType.BOOLEAN,
        description: "Clip notice confirmed",
        default: false,
        hidden: true,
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
