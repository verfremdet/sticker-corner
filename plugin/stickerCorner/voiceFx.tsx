/*
 * Stimmverzerrer im Call (Knopf im Voice-Panel unten links, neben der Rauschunterdrückung)
 *
 * Warum ein virtuelles Kabel: Die Discord-App nimmt das Mikrofon nativ ab (discord_voice), nicht über den
 * Browser-Teil – ein Patch von getUserMedia käme dort nie an. Darum:
 *   echtes Mikrofon → WebAudio (AudioWorklet, voiceFxDsp.js) → virtuelles Kabel (VB-CABLE / BlackHole)
 *   → Discord nimmt den Kabel-Ausgang als Mikrofon. Aus = Discord wieder direkt auf dem echten Mikrofon.
 * Das vorige Mikrofon steht in den Einstellungen (vfxPrevInput): Stürzt Discord ab, während der Effekt an ist,
 * stellt der nächste Start es von selbst zurück – niemand bleibt stumm auf dem Kabel hängen.
 *
 * Falle Discord-Geräteliste: Vor der ersten Geräte-Meldung (und kurz bei jedem Geräte-Wechsel) hält der
 * MediaEngineStore nur einen Platzhalter { default: „No Input Devices“, disabled: true }, und getInputDeviceId()
 * liefert dann „default“, obwohl Discord eigentlich auf dem Kabel steht. Entschieden wird darum erst, wenn ein
 * echtes (nicht disabled) Gerät in der Liste steht.
 */

import { findComponentByCodeLazy, findStoreLazy } from "@webpack";
import { ContextMenuApi, FluxDispatcher, Menu, React, SelectedChannelStore } from "@webpack/common";

import { lang } from "./i18n";
import { notice, Tone } from "./notice";
import { onVoiceFxSettingChanged, settings } from "./settings";
import { cl } from "./StickerCorner";
// Rohtext der Klang-Datei (ohne Minify) – genau dieser Text läuft im Worklet und im Hörtest
import dspSource from "file://voiceFxDsp.js";

const Native = VencordNative.pluginHelpers.StickerCorner as { vfxInstallCable(): Promise<{ ok: boolean; already?: boolean; error?: string; }>; };
const MediaEngineStore = findStoreLazy("MediaEngineStore");
/** Discords Knopf im Voice-Panel (wie Rauschunterdrückung / Trennen) */
const PanelButton = findComponentByCodeLazy("tooltipPositionKey", "positionKeyStemOverride");

export type Effect = "deep" | "high" | "robot" | "radio";
export const EFFECTS: Effect[] = ["deep", "high", "robot", "radio"];

const de = () => lang() === "de";
const isMac = () => navigator.platform.toLowerCase().includes("mac");
const isWin = () => navigator.platform.toLowerCase().startsWith("win");

const TXT = {
    name: () => de() ? "Stimmverzerrer" : "Voice changer",
    effect: (e: Effect) => ({
        deep: de() ? "Tief" : "Deep",
        high: de() ? "Hoch" : "High",
        robot: de() ? "Roboter" : "Robot",
        radio: de() ? "Funkgerät" : "Radio",
    })[e],
    off: () => de() ? "Aus" : "Off",
    tipOff: (e: Effect) => de() ? "Stimmverzerrer einschalten (" + TXT.effect(e) + ") · Rechtsklick: Effekt wählen" : "Turn on voice changer (" + TXT.effect(e) + ") · Right-click: choose effect",
    tipOn: (e: Effect) => de() ? "Stimmverzerrer: " + TXT.effect(e) + " · Klick: aus · Rechtsklick: Effekt wählen" : "Voice changer: " + TXT.effect(e) + " · Click: off · Right-click: choose effect",
    on: (e: Effect) => (de() ? "Stimmverzerrer an · " : "Voice changer on · ") + TXT.effect(e),
    onText: () => de()
        ? "Die anderen hören jetzt die verzerrte Stimme. Ein Klick auf den Knopf schaltet zurück auf dein Mikrofon. Klingt es abgehackt, stell die Rauschunterdrückung (Knopf daneben) auf Standard."
        : "The others now hear the changed voice. One click on the button switches back to your microphone. If it sounds choppy, set noise suppression (button next to it) to Standard.",
    offTitle: () => de() ? "Stimmverzerrer aus" : "Voice changer off",
    offText: () => de() ? "Discord nimmt wieder direkt dein Mikrofon." : "Discord uses your microphone directly again.",
    error: () => de() ? "Stimmverzerrer ging nicht" : "Voice changer didn't work",
    noMic: () => de() ? "Kein Zugriff auf dein Mikrofon. Prüfe in Discord unter Sprache & Video, ob es ausgewählt ist." : "No access to your microphone. Check in Discord under Voice & Video that it is selected.",
    noRealMic: () => de() ? "Außer dem virtuellen Kabel ist kein Mikrofon angeschlossen. Steck dein Mikrofon an und versuch es nochmal." : "Apart from the virtual cable there is no microphone connected. Plug in your microphone and try again.",
    micUsed: (label: string) => de() ? "Mikrofon: „" + label + "“." : "Microphone: “" + label + "”.",
    micSubstitute: (want: string, got: string) => de()
        ? "Dein Discord-Mikrofon „" + want + "“ war nicht zu finden – genommen wird „" + got + "“. Stimmt das nicht, schalte aus, wähl in Discord unter Sprache & Video dein Mikrofon und schalte wieder an."
        : "Your Discord microphone “" + want + "” wasn't found – using “" + got + "” instead. If that's wrong, turn it off, pick your microphone in Discord under Voice & Video and turn it on again.",
    micDefaultCable: (got: string) => de()
        ? "Windows hat das virtuelle Kabel als Standard-Mikrofon – genommen wird darum „" + got + "“."
        : "Windows has the virtual cable as default microphone – using “" + got + "” instead.",
    notReady: () => de() ? "Discord lädt die Audiogeräte noch. Versuch es in ein paar Sekunden nochmal." : "Discord is still loading the audio devices. Try again in a few seconds.",
    cableGone: () => de() ? "Das virtuelle Kabel ist verschwunden. Discord nimmt wieder dein Mikrofon." : "The virtual cable disappeared. Discord uses your microphone again.",
    failed: () => de() ? "Der Ton ließ sich nicht umleiten. Details stehen in der Konsole (Strg+Umschalt+I)." : "Couldn't route the sound. Details are in the console (Ctrl+Shift+I).",
    web: () => de() ? "Der Stimmverzerrer geht nur in der Discord-App (Windows und Mac), nicht im Browser." : "The voice changer only works in the Discord app (Windows and Mac), not in the browser.",
    linux: () => de() ? "Auf Linux geht der Stimmverzerrer noch nicht." : "The voice changer doesn't work on Linux yet.",
    needCable: () => de() ? "Stimmverzerrer braucht ein virtuelles Kabel" : "Voice changer needs a virtual cable",
    needCableWin: () => de()
        ? "Discord nimmt das Mikrofon direkt ab. Damit der Effekt ankommt, läuft deine Stimme über VB-CABLE (kostenlos, von VB-Audio). Installieren dauert etwa 1 Minute, Windows fragt nach Admin-Rechten."
        : "Discord takes the microphone directly. For the effect to reach it, your voice runs through VB-CABLE (free, by VB-Audio). Installing takes about 1 minute, Windows asks for admin rights.",
    needCableMac: () => de()
        ? "Discord nimmt das Mikrofon direkt ab. Damit der Effekt ankommt, läuft deine Stimme über BlackHole (kostenlos). Im Terminal: brew install blackhole-2ch – danach den Knopf nochmal drücken."
        : "Discord takes the microphone directly. For the effect to reach it, your voice runs through BlackHole (free). In Terminal: brew install blackhole-2ch – then press the button again.",
    install: () => de() ? "VB-CABLE installieren" : "Install VB-CABLE",
    installing: () => de() ? "VB-CABLE wird installiert … Bestätige die Windows-Abfrage und klick im Setup auf „Install Driver“." : "Installing VB-CABLE … Confirm the Windows prompt and click “Install Driver” in the setup.",
    installed: () => de() ? "VB-CABLE ist da" : "VB-CABLE is ready",
    installedText: () => de() ? "Klick jetzt auf den Stimmverzerrer-Knopf im Voice-Panel." : "Now click the voice changer button in the voice panel.",
    reboot: () => de() ? "VB-CABLE ist installiert, aber noch nicht sichtbar" : "VB-CABLE is installed but not visible yet",
    rebootText: () => de() ? "VB-CABLE verlangt einen Neustart des PCs. Danach geht der Stimmverzerrer mit einem Klick." : "VB-CABLE needs a PC restart. After that the voice changer works with one click.",
    cancelled: () => de() ? "Installation abgebrochen. Ohne VB-CABLE geht der Stimmverzerrer nicht." : "Installation cancelled. The voice changer doesn't work without VB-CABLE.",
    notInstalled: () => de()
        ? "Das Setup wurde geschlossen, ohne VB-CABLE zu installieren. Zum Installieren im Setup auf „Install Driver“ klicken."
        : "The setup was closed without installing VB-CABLE. To install, click “Install Driver” in the setup.",
    retry: () => de() ? "Nochmal installieren" : "Install again",
    arm: () => de()
        ? "Auf Windows 10 für ARM lässt sich VB-CABLE nicht installieren (das Setup braucht die x64-Emulation von Windows 11). Mit Windows 11 geht es mit einem Klick."
        : "VB-CABLE can't be installed on Windows 10 for ARM (the setup needs Windows 11's x64 emulation). On Windows 11 it works with one click.",
    signature: () => de() ? "Das heruntergeladene Setup war nicht von VB-Audio signiert und wurde nicht gestartet." : "The downloaded setup wasn't signed by VB-Audio and was not started.",
    micGone: () => de() ? "Dein Mikrofon ist weg (abgesteckt?). Discord nimmt wieder dein vorheriges Mikrofon." : "Your microphone is gone (unplugged?). Discord uses your previous microphone again.",
};

const note = (title: string, text: string, tone: Tone, opts?: Parameters<typeof notice>[3]) => notice(title, text, tone, opts);

// ---------- Geräte ----------

interface DiscordDevice { id: string; name: string; disabled?: boolean; }

/** Kabel-Seite, in die gespielt wird (Wiedergabe) bzw. die Discord als Mikrofon nimmt (Aufnahme) */
const CABLE = /VB-Audio Virtual Cable|VB-Audio Cable|BlackHole/i;
const isCableName = (name?: string) => !!name && CABLE.test(name);
/** Browser-Pseudogeräte (Windows-Standard), keine echten Geräte-IDs */
const isPseudo = (id: string) => id === "default" || id === "communications";

/**
 * Welches Kabel: „vb-audio virtual cable“, „vb-audio cable a“, „blackhole2ch“ … Wiedergabe- und Aufnahmeseite
 * desselben Kabels tragen denselben Schlüssel („CABLE-A Input (VB-Audio Cable A)“ ↔ „CABLE-A Output (VB-Audio Cable A)“,
 * „BlackHole 2ch (Virtual)“ ↔ „BlackHole 2ch“). So landen Wiedergabe und Discord-Eingang immer im selben Kabel.
 */
function cableKey(name?: string): string | null {
    if (!isCableName(name)) return null;
    const vb = /\((VB-Audio[^)]*)\)/i.exec(name!);
    if (vb) return vb[1].trim().toLowerCase();
    const bh = /BlackHole\s*\d+\s*ch/i.exec(name!);
    if (bh) return bh[0].replace(/\s+/g, "").toLowerCase();
    return null;
}
/** Standard-Kabel zuerst: VB-CABLE ohne Buchstaben, BlackHole 2ch */
const cableRank = (key: string) => key === "vb-audio virtual cable" || key === "blackhole2ch" ? 0 : 1;

function discordInputs(): Record<string, DiscordDevice> {
    try { return MediaEngineStore.getInputDevices?.() ?? {}; } catch { return {}; }
}
function discordInputId(): string {
    try { return MediaEngineStore.getInputDeviceId?.() ?? "default"; } catch { return "default"; }
}
/** Steht Discords echte Geräteliste da – oder nur der Platzhalter „No Input Devices“ (disabled)? */
const devicesReady = () => Object.values(discordInputs()).some(d => d && !d.disabled);
const isCableInput = (id: string) => isCableName(discordInputs()[id]?.name);
const hasCableInput = () => Object.values(discordInputs()).some(d => !d.disabled && isCableName(d.name));

/** Ein Kabel, bei dem beide Seiten da sind: Discords Mikrofon-Eintrag und das Wiedergabegerät im Browser-Teil */
interface CablePair { inputId: string; sinkId: string; }
async function findCablePair(): Promise<CablePair | null> {
    const ins = Object.values(discordInputs()).filter(d => !d.disabled && d.id !== "default" && cableKey(d.name));
    if (!ins.length) return null;
    const outs = (await navigator.mediaDevices.enumerateDevices())
        .filter(d => d.kind === "audiooutput" && !isPseudo(d.deviceId) && cableKey(d.label));
    const pairs: (CablePair & { key: string; })[] = [];
    for (const i of ins) {
        const key = cableKey(i.name)!;
        const o = outs.find(o => cableKey(o.label) === key);
        if (o) pairs.push({ inputId: i.id, sinkId: o.deviceId, key });
    }
    pairs.sort((x, y) => cableRank(x.key) - cableRank(y.key));
    return pairs[0] ? { inputId: pairs[0].inputId, sinkId: pairs[0].sinkId } : null;
}

/**
 * Mikrofon in Discord umstellen – dieselbe Aktion wie Discords setInputDevice, aber ohne dessen Bestätigungs-Ping
 * (der käme sonst bei jedem Ein- und Ausschalten)
 */
function setDiscordInput(id: string) {
    FluxDispatcher.dispatch({ type: "AUDIO_SET_INPUT_DEVICE", id, oldId: discordInputId() } as any);
}

/** Ist Windows' Standard-Mikrofon (Discords „default“) selbst ein Kabel? Dann darf „default“ nie das Ziel sein. */
async function defaultIsCable(): Promise<boolean> {
    try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        return devs.some(d => d.kind === "audioinput" && isPseudo(d.deviceId) && isCableName(d.label));
    } catch { return false; }
}

/** Wohin Discord beim Ausschalten zurückgeht: das vorige Mikrofon; fehlt es, Standard; ist Standard das Kabel, das erste echte */
async function restoreTarget(prev: string): Promise<string> {
    const list = discordInputs();
    if (prev !== "default" && list[prev] && !list[prev].disabled && !isCableName(list[prev].name)) return prev;
    if (!await defaultIsCable()) return "default";
    return Object.values(list).find(d => !d.disabled && d.id !== "default" && !isCableName(d.name))?.id ?? "default";
}

interface Mic { stream: MediaStream; label: string; hint: string; }

/**
 * Echtes Mikrofon öffnen – das Gerät, das Discord vorher hatte (nie das Kabel: sonst Rückkopplung).
 * Muss ein Ersatz her (Gerät nicht gefunden, Windows-Standard ist das Kabel), steht das in hint – nie stillschweigend.
 */
async function openMic(discordId: string): Promise<Mic> {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audioinput");
    const real = devs.filter(d => d.label && !isPseudo(d.deviceId) && !isCableName(d.label));
    const name = discordInputs()[discordId]?.name;
    let pick: MediaDeviceInfo | undefined;
    let want = "";
    if (discordId !== "default" && name && !isCableName(name)) {
        pick = real.find(d => d.label === name) ?? real.find(d => d.label.includes(name) || name.includes(d.label));
        if (!pick) want = name;
    }
    let defaultCable = false;
    if (!pick && devs.some(d => d.deviceId === "default" && isCableName(d.label))) {
        // Windows-Standard ist das Kabel → erstes echtes Mikrofon
        defaultCable = true;
        pick = real[0];
        if (!pick) throw new Error("noRealMic");
    }
    // Rauschfilter und Pegel schon hier: saubere Stimme = sichere Tonhöhen-Erkennung. Echo filtert Discord danach.
    const audio = { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1, ...(pick ? { deviceId: { exact: pick.deviceId } } : {}) };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    const label = stream.getAudioTracks()[0]?.label ?? "";
    if (isCableName(label)) { stream.getTracks().forEach(t => t.stop()); throw new Error("micIsCable"); }
    const shown = label.replace(/^(Standard|Default|Kommunikation|Communications)\s*-\s*/i, "") || "?";
    const hint = want ? TXT.micSubstitute(want, shown) : defaultCable ? TXT.micDefaultCable(shown) : TXT.micUsed(shown);
    return { stream, label: shown, hint };
}

// ---------- Worklet ----------

let workletUrl: string | null = null;
function getWorkletUrl() {
    // Worklets laden ES-Module: Die Klang-Datei bringt `export function createVoiceFx` mit, dahinter die Anmeldung.
    // (Nicht createVoiceFx.toString(): Ein Build mit keepNames fügt Hilfsfunktionen ein, die es im Worklet nicht gibt.)
    const code = dspSource + "\n\n"
        + "registerProcessor('sc-voicefx', class extends AudioWorkletProcessor {\n"
        + "  constructor() { super(); this.fx = createVoiceFx(sampleRate); this.port.onmessage = e => { if (e.data && e.data.preset) this.fx.setPreset(e.data.preset); }; }\n"
        + "  process(inputs, outputs) {\n"
        + "    const o = outputs[0]; if (!o || !o[0]) return true;\n"
        + "    const i = inputs[0] && inputs[0][0];\n"
        + "    if (i && i.length === o[0].length) this.fx.process(i, o[0]); else o[0].fill(0);\n"
        + "    for (let c = 1; c < o.length; c++) o[c].set(o[0]);\n"
        + "    return true;\n"
        + "  }\n"
        + "});\n";
    return workletUrl ??= URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
}

// ---------- Zustand ----------

interface Rig { ctx: AudioContext; mic: MediaStream; node: AudioWorkletNode; cableId: string; }
let rig: Rig | null = null;
let active: Effect | null = null;
let busy = false;
let gen = 0;
let started = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(f => f());

export const voiceFxActive = () => active;
const lastEffect = (): Effect => EFFECTS.includes(settings.store.vfxPreset as Effect) ? settings.store.vfxPreset as Effect : "deep";

function teardown() {
    const r = rig;
    rig = null;
    if (!r) return;
    r.mic.getTracks().forEach(t => t.stop());
    r.node.disconnect();
    r.ctx.close().catch(() => { });
}

/** Nur unsere Kette beenden, Discords Mikrofon-Wahl bleibt (der Nutzer hat selbst umgestellt) */
function dropChain() {
    settings.store.vfxPrevInput = "";
    if (!rig && !active) return;
    gen++;
    active = null;
    teardown();
    emit();
}

/**
 * Discord zurück aufs echte Mikrofon. false = Discords Geräteliste ist noch nicht da (nur der Platzhalter) – dann
 * bleibt vfxPrevInput stehen und es wird später nochmal versucht. Nur gelöscht wird, wenn wirklich entschieden ist.
 */
async function restoreInput(): Promise<boolean> {
    const prev = settings.store.vfxPrevInput;
    if (!prev) return true;
    if (!devicesReady()) return false;
    try {
        // Noch auf dem Kabel → zurück. Kabel ganz aus der Liste verschwunden → Discord steht intern noch darauf und
        // käme beim nächsten Einstecken stumm zurück → auch dann das vorige Mikrofon fest setzen.
        // Auf einem anderen echten Mikrofon → eigene Wahl, bleibt.
        if (isCableInput(discordInputId()) || !hasCableInput()) {
            const target = await restoreTarget(prev);
            if (settings.store.vfxPrevInput !== prev) return true; // inzwischen selbst umgestellt oder neu eingeschaltet
            setDiscordInput(target);
        }
    } catch (e) { console.error("[StickerCorner] Stimmverzerrer: Mikrofon zurückstellen:", e); }
    if (settings.store.vfxPrevInput === prev) settings.store.vfxPrevInput = "";
    return true;
}

let restoreTimer: ReturnType<typeof setInterval> | null = null;
function stopRestoreTimer() {
    if (restoreTimer) clearInterval(restoreTimer);
    restoreTimer = null;
}

/** Zurückstellen, sobald Discords Geräteliste da ist (jede Sekunde nachsehen, höchstens 10 Minuten) */
function scheduleRestore() {
    if (restoreTimer || !started) return;
    let tries = 0, running = false;
    restoreTimer = setInterval(async () => {
        if (running) return;
        if (rig || busy || !settings.store.vfxPrevInput || ++tries > 600) { stopRestoreTimer(); return; }
        running = true;
        try { if (await restoreInput()) stopRestoreTimer(); } finally { running = false; }
    }, 1000);
}

async function restoreNowOrLater() {
    if (!await restoreInput()) scheduleRestore();
}

export async function voiceFxOn(effect: Effect) {
    settings.store.vfxPreset = effect;
    if (rig) {
        rig.node.port.postMessage({ preset: effect });
        active = effect;
        emit();
        return;
    }
    if (busy) return;
    if (!IS_DISCORD_DESKTOP) { note(TXT.error(), TXT.web(), "error", { ms: 9000 }); return; }
    if (!isWin() && !isMac()) { note(TXT.error(), TXT.linux(), "error", { ms: 9000 }); return; }
    if (!devicesReady()) { note(TXT.error(), TXT.notReady(), "info", { ms: 6000 }); return; }
    busy = true;
    stopRestoreTimer();
    const my = ++gen;
    let ctx: AudioContext | null = null, mic: Mic | null = null;
    try {
        const pair = await findCablePair();
        if (!pair) { askCable(); return; }

        const current = discordInputId();
        const prev = isCableInput(current) ? (settings.store.vfxPrevInput || "default") : current;
        try { mic = await openMic(prev); } catch (e: any) {
            console.error("[StickerCorner] Stimmverzerrer: Mikrofon:", e);
            note(TXT.error(), e?.message === "noRealMic" ? TXT.noRealMic() : TXT.noMic(), "error", { ms: 9000 });
            return;
        }
        ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
        // Erst aufs Kabel umstellen, dann verbinden – sonst käme die eigene Stimme kurz aus den Lautsprechern
        await (ctx as any).setSinkId(pair.sinkId);
        await ctx.audioWorklet.addModule(getWorkletUrl());
        const node = new AudioWorkletNode(ctx, "sc-voicefx", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
        node.port.postMessage({ preset: effect });
        ctx.createMediaStreamSource(mic.stream).connect(node);
        node.connect(ctx.destination);
        await ctx.resume();
        if (my !== gen || !SelectedChannelStore.getVoiceChannelId()) throw new Error("stale"); // inzwischen aus/Call verlassen

        settings.store.vfxPrevInput = prev;
        const r: Rig = { ctx, mic: mic.stream, node, cableId: pair.inputId };
        rig = r;
        active = effect;
        setDiscordInput(pair.inputId);
        mic.stream.getAudioTracks()[0]?.addEventListener("ended", () => {
            if (rig !== r) return;
            voiceFxOff(true);
            note(TXT.error(), TXT.micGone(), "error", { ms: 9000 });
        });
        emit();
        note(TXT.on(effect), mic.hint + " " + TXT.onText(), "ok", { ms: 10000 });
    } catch (e: any) {
        if (e?.message !== "stale") {
            console.error("[StickerCorner] Stimmverzerrer:", e);
            note(TXT.error(), TXT.failed(), "error", { ms: 9000 });
        }
        if (!rig || rig.ctx !== ctx) {
            mic?.stream.getTracks().forEach(t => t.stop());
            ctx?.close().catch(() => { });
        }
    } finally {
        busy = false;
    }
}

export function voiceFxOff(quiet = false) {
    gen++;
    const was = active;
    active = null;
    teardown();
    emit();
    void restoreNowOrLater();
    if (was && !quiet) note(TXT.offTitle(), TXT.offText(), "info", { ms: 4000 });
}

function askCable() {
    if (isMac()) { note(TXT.needCable(), TXT.needCableMac(), "info", { ms: 20000 }); return; }
    const install: { label: string; run(): Promise<void>; } = {
        label: TXT.install(),
        async run() {
            note(TXT.needCable(), TXT.installing(), "work", { progress: 0.3 });
            const r = await Native.vfxInstallCable().catch(() => ({ ok: false, error: "failed" } as { ok: boolean; already?: boolean; error?: string; }));
            if (!r.ok) {
                if (r.error === "notInstalled") {
                    note(TXT.error(), TXT.notInstalled(), "error", { action: { ...install, label: TXT.retry() } });
                    return;
                }
                const msg = r.error === "cancelled" ? TXT.cancelled() : r.error === "signature" ? TXT.signature() : r.error === "arm" ? TXT.arm() : TXT.failed();
                note(TXT.error(), msg, "error", { ms: 12000 });
                return;
            }
            // Treiber ist da (von Windows bestätigt). Neue Geräte tauchen bei Discord und im Browser-Teil nach ein paar Sekunden auf
            for (let i = 0; i < 10; i++) {
                await new Promise(res => setTimeout(res, 1000));
                if (await findCablePair()) { note(TXT.installed(), TXT.installedText(), "ok", { ms: 10000 }); return; }
            }
            note(TXT.reboot(), TXT.rebootText(), "info", { ms: 20000 });
        }
    };
    note(TXT.needCable(), TXT.needCableWin(), "info", { action: install });
}

// ---------- Knopf im Voice-Panel ----------

function VoiceFxIcon({ width = 20, height = 20, className }: { width?: number; height?: number; className?: string; }) {
    // Mikrofon mit Welle daneben – eigenes Zeichen, nicht animiert
    return (
        <svg width={width} height={height} viewBox="0 0 24 24" className={className} aria-hidden="true">
            <path fill="currentColor" d="M9 2a4 4 0 0 0-4 4v5a4 4 0 0 0 8 0V6a4 4 0 0 0-4-4Z" />
            <path fill="currentColor" d="M3 10a1 1 0 0 1 1 1 5 5 0 0 0 10 0 1 1 0 1 1 2 0 7 7 0 0 1-6 6.93V20h2a1 1 0 1 1 0 2H6a1 1 0 1 1 0-2h2v-2.07A7 7 0 0 1 2 11a1 1 0 0 1 1-1Z" />
            <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M17 9.5c1-1.4 2-1.4 3 0s2 1.4 3 0M17 14c1-1.4 2-1.4 3 0s2 1.4 3 0" />
        </svg>
    );
}

function openMenu(e: React.MouseEvent) {
    e.preventDefault();
    ContextMenuApi.openContextMenu(e, () => (
        <Menu.Menu navId="sc-voicefx" onClose={ContextMenuApi.closeContextMenu} aria-label={TXT.name()}>
            <Menu.MenuGroup label={TXT.name()}>
                {EFFECTS.map(fx => (
                    <Menu.MenuRadioItem key={fx} id={"sc-vfx-" + fx} group="sc-vfx" label={TXT.effect(fx)} checked={active === fx} action={() => voiceFxOn(fx)} />
                ))}
                <Menu.MenuRadioItem id="sc-vfx-off" group="sc-vfx" label={TXT.off()} checked={active == null} action={() => voiceFxOff()} />
            </Menu.MenuGroup>
        </Menu.Menu>
    ));
}

export function VoiceFxButton() {
    const [, force] = React.useReducer((x: number) => x + 1, 0);
    React.useEffect(() => { listeners.add(force); return () => void listeners.delete(force); }, []);
    const { voiceFx } = settings.use(["voiceFx"]);
    if (!voiceFx) return null;
    const on = active != null;
    const tip = on ? TXT.tipOn(active!) : TXT.tipOff(lastEffect());
    return (
        <PanelButton
            tooltipText={tip}
            aria-label={tip}
            aria-checked={on}
            role="switch"
            icon={VoiceFxIcon}
            iconForeground={on ? cl("vfx-on") : undefined}
            className={on ? cl("vfx-button-on") : undefined}
            onClick={() => on ? voiceFxOff() : voiceFxOn(lastEffect())}
            onContextMenu={openMenu}
        />
    );
}

// ---------- Start/Stopp ----------

/** Call verlassen → aus. Kabel verschwunden → aus. Platzhalter-Liste (Geräte werden gerade neu gemeldet) → nichts entscheiden. */
function onChange() {
    if (!rig) return;
    if (!SelectedChannelStore.getVoiceChannelId()) { voiceFxOff(true); return; }
    if (!devicesReady()) return;
    if (!discordInputs()[rig.cableId]) {
        voiceFxOff(true);
        note(TXT.error(), TXT.cableGone(), "error", { ms: 9000 });
        return;
    }
    // Eingang auf ein echtes Mikrofon umgestellt, ohne dass wir es mitbekommen haben → Wahl bleibt, nur Kette beenden
    const id = discordInputId();
    if (id !== rig.cableId && !isCableInput(id)) dropChain();
}

/** Discords Mikrofon-Wahl: ein echtes Mikrofon (nicht unser Kabel) = eigene Wahl des Nutzers → Kette beenden, nichts zurückstellen */
function onInputSet(action: { id?: string; }) {
    const id = action?.id;
    if (!id || id === rig?.cableId || isCableInput(id)) return;
    if (!devicesReady()) return;
    stopRestoreTimer();
    dropChain();
}

function onSetting(on: boolean) {
    if (!on && (active || rig)) voiceFxOff();
}

export function startVoiceFx() {
    started = true;
    SelectedChannelStore.addChangeListener?.(onChange);
    MediaEngineStore.addChangeListener?.(onChange);
    FluxDispatcher.subscribe("AUDIO_SET_INPUT_DEVICE", onInputSet as any);
    onVoiceFxSettingChanged(onSetting);
    // Nach Absturz/Neustart: steht Discord noch auf dem Kabel, das wir gesetzt hatten → zurück aufs Mikrofon,
    // sobald Discords echte Geräteliste da ist (vorher steht dort nur der Platzhalter).
    if (settings.store.vfxPrevInput) scheduleRestore();
}

export function stopVoiceFx() {
    SelectedChannelStore.removeChangeListener?.(onChange);
    MediaEngineStore.removeChangeListener?.(onChange);
    FluxDispatcher.unsubscribe("AUDIO_SET_INPUT_DEVICE", onInputSet as any);
    onVoiceFxSettingChanged(() => { });
    stopRestoreTimer();
    voiceFxOff(true);
    started = false;
}
