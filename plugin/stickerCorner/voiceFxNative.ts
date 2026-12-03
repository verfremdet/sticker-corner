/*
 * Stimmverzerrer – Hauptprozess: virtuelles Kabel (VB-CABLE) unter Windows installieren.
 * Discord nimmt das Mikrofon am PC nativ ab (nicht über den Browser-Teil). Damit der Effekt bei Discord ankommt,
 * spielt Sticker Corner die verzerrte Stimme in ein virtuelles Kabel, und Discord nimmt dessen Ausgang als Mikrofon.
 *
 * Quelle fest: download.vb-audio.com. Vor dem Start wird die Signatur des Setups geprüft (gültig, „BUREL VINCENT“ =
 * VB-Audio). Das Setup läuft sichtbar mit Admin-Abfrage – der Nutzer bestätigt Lizenz und Installation selbst.
 * Ob wirklich installiert wurde, sagt erst Windows: Das Setup endet auch ohne Fehler, wenn man es ohne
 * „Install Driver“ schließt. Darum danach nachsehen, ob das Gerät „VB-Audio Virtual Cable“ da ist.
 */

import { execFile as cpExecFile } from "child_process";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";

const execFile = promisify(cpExecFile);
const CABLE_URL = "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip";
const SIGNER = "BUREL VINCENT";

const q = (s: string) => "'" + s.replace(/'/g, "''") + "'"; // PowerShell-String
const ps = (cmd: string, timeout = 120_000) =>
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmd], { windowsHide: true, timeout });

let installing = false;

/**
 * Ist VB-CABLE im System? Gerät und Endpunkte („CABLE Input/Output (VB-Audio Virtual Cable)“) stehen gleich nach
 * der Installation in der Geräteliste, auch wenn Windows noch einen Neustart will. null = ließ sich nicht abfragen.
 */
async function cablePresent(): Promise<boolean | null> {
    try {
        const { stdout } = await ps("@(Get-CimInstance Win32_PnPEntity -Filter \"Name LIKE '%VB-Audio Virtual Cable%'\").Count", 60_000);
        const n = parseInt(stdout.trim(), 10);
        return Number.isFinite(n) ? n > 0 : null;
    } catch (e: any) {
        console.error("[StickerCorner] Stimmverzerrer: Geräteabfrage:", e?.message ?? e);
        return null;
    }
}

/**
 * Welches Setup: nach der Architektur von Windows, nicht von Discord (process.arch). Ein 32-bit-Discord auf 64-bit-Windows
 * braucht das x64-Setup (VBCABLE_Setup.exe „will do nothing on 64 bit O/S“, readme). Pack46 bringt den ARM64-Treiber
 * mit (vbaudio_cable64arm_win10.sys, Abschnitt NTARM64 der inf); installiert wird er vom x64-Setup – das läuft auf ARM64
 * nur unter Windows 11 (x64-Emulation, ab Build 22000). Windows 10 auf ARM → klare Meldung statt eines Setups, das nicht startet.
 */
async function pickSetup(): Promise<string | "arm10"> {
    let arch = "", build = 0;
    try {
        const { stdout } = await ps("$e = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'; '' + $e.PROCESSOR_ARCHITECTURE + '|' + [Environment]::OSVersion.Version.Build", 60_000);
        const [a, b] = stdout.trim().split("|");
        arch = (a ?? "").toUpperCase(); build = parseInt(b ?? "", 10) || 0;
    } catch (e: any) {
        console.error("[StickerCorner] Stimmverzerrer: Windows-Architektur:", e?.message ?? e);
    }
    if (!arch) arch = process.env.PROCESSOR_ARCHITEW6432 ? "AMD64" : process.arch === "ia32" ? "X86" : process.arch === "arm64" ? "ARM64" : "AMD64";
    if (arch === "X86") return "VBCABLE_Setup.exe";
    if (arch === "ARM64" && build && build < 22000) return "arm10";
    return "VBCABLE_Setup_x64.exe";
}

export type CableResult = { ok: true; already?: boolean; } | { ok: false; error: "platform" | "busy" | "arm" | "download" | "signature" | "cancelled" | "notInstalled" | "failed"; };

export async function vfxInstallCable(): Promise<CableResult> {
    if (process.platform !== "win32") return { ok: false, error: "platform" };
    if (installing) return { ok: false, error: "busy" };
    installing = true;
    let dir: string | null = null;
    try {
        // Schon installiert (nur noch nicht sichtbar, meist fehlt der Neustart) → kein zweites Setup
        if (await cablePresent()) return { ok: true, already: true };
        const setupName = await pickSetup();
        if (setupName === "arm10") return { ok: false, error: "arm" };
        dir = await mkdtemp(join(tmpdir(), "sc-vbcable-"));
        const res = await fetch(CABLE_URL);
        if (!res.ok) return { ok: false, error: "download" };
        const zip = join(dir, "vbcable.zip");
        await writeFile(zip, new Uint8Array(await res.arrayBuffer()));
        const out = join(dir, "x");
        await ps("Expand-Archive -LiteralPath " + q(zip) + " -DestinationPath " + q(out) + " -Force");
        const setup = join(out, setupName);
        const { stdout } = await ps("$s = Get-AuthenticodeSignature -LiteralPath " + q(setup) + "; '' + $s.Status + '|' + $s.SignerCertificate.Subject");
        const [status, subject = ""] = stdout.trim().split("|");
        if (status !== "Valid" || !subject.includes(SIGNER)) {
            console.error("[StickerCorner] Stimmverzerrer: Signatur des VB-CABLE-Setups passt nicht:", stdout.trim());
            return { ok: false, error: "signature" };
        }
        // Sichtbar, mit Admin-Abfrage. Abgelehnte Abfrage = Fehler von Start-Process
        try {
            await ps("Start-Process -FilePath " + q(setup) + " -WorkingDirectory " + q(out) + " -Verb RunAs -Wait", 15 * 60_000);
        } catch {
            return { ok: false, error: "cancelled" };
        }
        // Setup ohne „Install Driver“ geschlossen → kein Gerät. Ließ sich nicht abfragen (null) → wie bisher als ok werten.
        if (await cablePresent() === false) return { ok: false, error: "notInstalled" };
        return { ok: true };
    } catch (e: any) {
        console.error("[StickerCorner] Stimmverzerrer: VB-CABLE-Installation:", e?.message ?? e);
        return { ok: false, error: "failed" };
    } finally {
        // Sperre immer lösen – auch wenn schon mkdtemp oder die Abfrage wirft
        installing = false;
        if (dir) rm(dir, { recursive: true, force: true }).catch(() => { });
    }
}
