/*
 * Stimmverzerrer im Call (Knopf im Voice-Panel unten links, neben der Rauschunterdrückung)
 *
 * Warum ein virtuelles Kabel: Die Discord-App nimmt das Mikrofon nativ ab (discord_voice), nicht über den
 * Browser-Teil – ein Patch von getUserMedia käme dort nie an. Darum:
 *   echtes Mikrofon → WebAudio (AudioWorklet, voiceFxDsp.ts) → virtuelles Kabel (VB-CABLE / BlackHole)
 *   → Discord nimmt den Kabel-Ausgang als Mikrofon. Aus = Discord wieder direkt auf dem echten Mikrofon.
 * Das vorige Mikrofon steht in den Einstellungen (vfxPrevInput): Stürzt Discord ab, während der Effekt an ist,
 * stellt der nächste Start es von selbst zurück – niemand bleibt stumm auf dem Kabel hängen.
 */

import { findComponentByCodeLazy, findStoreLazy } from "@webpack";
import { ContextMenuApi, FluxDispatcher, Menu, React, SelectedChannelStore } from "@webpack/common";

import { lang } from "./i18n";
import { notice, Tone } from "./notice";
import { settings } from "./settings";
import { cl } from "./StickerCorner";
// Rohtext der Klang-Datei (ohne Minify) – genau dieser Text läuft im Worklet und im Hörtest
import dspSource from "file://voiceFxDsp.js";

const Native = VencordNative.pluginHelpers.StickerCorner as { vfxInstallCable(): Promise<{ ok: boolean; error?: string; }>; };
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
    signature: () => de() ? "Das heruntergeladene Setup war nicht von VB-Audio signiert und wurde nicht gestartet." : "The downloaded setup wasn't signed by VB-Audio and was not started.",
    micGone: () => de() ? "Dein Mikrofon ist weg (abgesteckt?). Discord nimmt wieder dein vorheriges Mikrofon." : "Your microphone is gone (unplugged?). Discord uses your previous microphone again.",
};

const note = (title: string, text: string, tone: Tone, opts?: Parameters<typeof notice>[3]) => notice(title, text, tone, opts);

// ---------- Geräte ----------

/** Kabel-Seite, in die gespielt wird (Wiedergabe) bzw. die Discord als Mikrofon nimmt (Aufnahme) */
const CABLE = /VB-Audio Virtual Cable|VB-Audio Cable|BlackHole/i;
const isCableName = (name?: string) => !!name && CABLE.test(name);

function discordInputs(): Record<string, { id: string; name: string; }> {
    try { return MediaEngineStore.getInputDevices?.() ?? {}; } catch { return {}; }
}
function discordInputId(): string {
    try { return MediaEngineStore.getInputDeviceId?.() ?? "default"; } catch { return "default"; }
}
/** Kabel-Ausgang in Discords Mikrofon-Liste („CABLE Output (VB-Audio Virtual Cable)“ / „BlackHole 2ch“) */
function cableInputId(): string | null {
    return Object.values(discordInputs()).find(d => isCableName(d.name))?.id ?? null;
}
const isCableInput = (id: string) => isCableName(discordInputs()[id]?.name);

/**
 * Mikrofon in Discord umstellen – dieselbe Aktion wie Discords setInputDevice, aber ohne dessen Bestätigungs-Ping
 * (der käme sonst bei jedem Ein- und Ausschalten)
 */
function setDiscordInput(id: string) {
    FluxDispatcher.dispatch({ type: "AUDIO_SET_INPUT_DEVICE", id, oldId: discordInputId() } as any);
}

/** Kabel-Eingang als Wiedergabegerät im Browser-Teil („CABLE Input (VB-Audio Virtual Cable)“) */
async function cableSinkId(): Promise<string | null> {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const outs = devs.filter(d => d.kind === "audiooutput" && isCableName(d.label));
    return (outs.find(d => d.deviceId !== "default" && d.deviceId !== "communications") ?? outs[0])?.deviceId ?? null;
}

/** Echtes Mikrofon öffnen – das Gerät, das Discord vorher hatte (nie das Kabel: sonst Rückkopplung) */
async function openMic(discordId: string): Promise<MediaStream> {
    let deviceId: string | undefined;
    const name = discordInputs()[discordId]?.name;
    if (name && discordId !== "default" && !isCableName(name)) {
        const devs = await navigator.mediaDevices.enumerateDevices();
        deviceId = devs.find(d => d.kind === "audioinput" && d.label && !isCableName(d.label)
            && (d.label === name || d.label.includes(name) || name.includes(d.label)))?.deviceId;
    }
    // Rauschfilter und Pegel schon hier: saubere Stimme = sichere Tonhöhen-Erkennung. Echo filtert Discord danach.
    const audio = { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) };
    const s = await navigator.mediaDevices.getUserMedia({ audio });
    const label = s.getAudioTracks()[0]?.label;
    if (isCableName(label)) { s.getTracks().forEach(t => t.stop()); throw new Error("micIsCable"); }
    return s;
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

/** Discord zurück aufs echte Mikrofon (nur wenn es noch auf dem Kabel steht – eine eigene Wahl bleibt) */
function restoreInput() {
    const prev = settings.store.vfxPrevInput;
    if (!prev) return;
    try {
        if (isCableInput(discordInputId())) setDiscordInput(discordInputs()[prev] ? prev : "default");
    } catch (e) { console.error("[StickerCorner] Stimmverzerrer: Mikrofon zurückstellen:", e); }
    settings.store.vfxPrevInput = "";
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
    busy = true;
    const my = ++gen;
    let ctx: AudioContext | null = null, mic: MediaStream | null = null;
    try {
        const cableIn = cableInputId();
        const sink = await cableSinkId();
        if (!cableIn || !sink) { askCable(); return; }

        const current = discordInputId();
        const prev = isCableInput(current) ? (settings.store.vfxPrevInput || "default") : current;
        try { mic = await openMic(prev); } catch (e) {
            console.error("[StickerCorner] Stimmverzerrer: Mikrofon:", e);
            note(TXT.error(), TXT.noMic(), "error", { ms: 9000 });
            return;
        }
        ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
        await ctx.audioWorklet.addModule(getWorkletUrl());
        const node = new AudioWorkletNode(ctx, "sc-voicefx", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
        node.port.postMessage({ preset: effect });
        ctx.createMediaStreamSource(mic).connect(node);
        node.connect(ctx.destination);
        await (ctx as any).setSinkId(sink);
        await ctx.resume();
        if (my !== gen || !SelectedChannelStore.getVoiceChannelId()) throw new Error("stale"); // inzwischen aus/Call verlassen

        settings.store.vfxPrevInput = prev;
        setDiscordInput(cableIn);
        const r: Rig = { ctx, mic, node, cableId: cableIn };
        rig = r;
        active = effect;
        mic.getAudioTracks()[0]?.addEventListener("ended", () => {
            if (rig !== r) return;
            voiceFxOff(true);
            note(TXT.error(), TXT.micGone(), "error", { ms: 9000 });
        });
        emit();
        note(TXT.on(effect), TXT.onText(), "ok", { ms: 8000 });
    } catch (e: any) {
        if (e?.message !== "stale") {
            console.error("[StickerCorner] Stimmverzerrer:", e);
            note(TXT.error(), TXT.failed(), "error", { ms: 9000 });
        }
        if (!rig || rig.ctx !== ctx) {
            mic?.getTracks().forEach(t => t.stop());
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
    restoreInput();
    emit();
    if (was && !quiet) note(TXT.offTitle(), TXT.offText(), "info", { ms: 4000 });
}

function askCable() {
    if (isMac()) { note(TXT.needCable(), TXT.needCableMac(), "info", { ms: 20000 }); return; }
    note(TXT.needCable(), TXT.needCableWin(), "info", {
        action: {
            label: TXT.install(),
            async run() {
                note(TXT.needCable(), TXT.installing(), "work", { progress: 0.3 });
                const r = await Native.vfxInstallCable().catch(() => ({ ok: false, error: "failed" }));
                if (!r.ok) {
                    const msg = r.error === "cancelled" ? TXT.cancelled() : r.error === "signature" ? TXT.signature() : TXT.failed();
                    note(TXT.error(), msg, "error", { ms: 12000 });
                    return;
                }
                // Neue Geräte tauchen bei Discord und im Browser-Teil nach ein paar Sekunden auf
                for (let i = 0; i < 10; i++) {
                    await new Promise(res => setTimeout(res, 1000));
                    if (cableInputId() && await cableSinkId()) { note(TXT.installed(), TXT.installedText(), "ok", { ms: 10000 }); return; }
                }
                note(TXT.reboot(), TXT.rebootText(), "info", { ms: 20000 });
            }
        }
    });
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

let recoverTimer: ReturnType<typeof setInterval> | null = null;

/** Call verlassen → aus. Eingang in Discord selbst umgestellt → nur unsere Kette beenden, Wahl bleibt. */
function onChange() {
    if (!rig) return;
    if (!SelectedChannelStore.getVoiceChannelId()) { voiceFxOff(true); return; }
    const id = discordInputId();
    if (id !== rig.cableId && !isCableInput(id)) {
        settings.store.vfxPrevInput = "";
        gen++;
        active = null;
        teardown();
        emit();
    }
}

export function startVoiceFx() {
    SelectedChannelStore.addChangeListener?.(onChange);
    MediaEngineStore.addChangeListener?.(onChange);
    // Nach Absturz/Neustart: steht Discord noch auf dem Kabel, das wir gesetzt hatten → zurück aufs Mikrofon.
    // Discords Geräteliste ist beim Start oft noch leer → bis zu 60 s lang alle 2 s nachsehen.
    if (settings.store.vfxPrevInput) {
        let tries = 0;
        recoverTimer = setInterval(() => {
            if (rig || ++tries > 30) { clearInterval(recoverTimer!); recoverTimer = null; return; }
            if (!Object.keys(discordInputs()).length) return;
            restoreInput();
            clearInterval(recoverTimer!);
            recoverTimer = null;
        }, 2000);
    }
}

export function stopVoiceFx() {
    SelectedChannelStore.removeChangeListener?.(onChange);
    MediaEngineStore.removeChangeListener?.(onChange);
    if (recoverTimer) clearInterval(recoverTimer);
    recoverTimer = null;
    voiceFxOff(true);
}
