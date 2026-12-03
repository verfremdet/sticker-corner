/*
 * Stimmverzerrer – Hauptprozess: virtuelles Kabel (VB-CABLE) unter Windows installieren.
 * Discord nimmt das Mikrofon am PC nativ ab (nicht über den Browser-Teil). Damit der Effekt bei Discord ankommt,
 * spielt Sticker Corner die verzerrte Stimme in ein virtuelles Kabel, und Discord nimmt dessen Ausgang als Mikrofon.
 *
 * Quelle fest: download.vb-audio.com. Vor dem Start wird die Signatur des Setups geprüft (gültig, „BUREL VINCENT“ =
 * VB-Audio). Das Setup läuft sichtbar mit Admin-Abfrage – der Nutzer bestätigt Lizenz und Installation selbst.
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

export async function vfxInstallCable(): Promise<{ ok: boolean; error?: "platform" | "busy" | "download" | "signature" | "cancelled" | "failed"; }> {
    if (process.platform !== "win32") return { ok: false, error: "platform" };
    if (installing) return { ok: false, error: "busy" };
    installing = true;
    const dir = await mkdtemp(join(tmpdir(), "sc-vbcable-"));
    try {
        const res = await fetch(CABLE_URL);
        if (!res.ok) return { ok: false, error: "download" };
        const zip = join(dir, "vbcable.zip");
        await writeFile(zip, new Uint8Array(await res.arrayBuffer()));
        const out = join(dir, "x");
        await ps("Expand-Archive -LiteralPath " + q(zip) + " -DestinationPath " + q(out) + " -Force");
        const setup = join(out, process.arch === "ia32" ? "VBCABLE_Setup.exe" : "VBCABLE_Setup_x64.exe");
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
        return { ok: true };
    } catch (e: any) {
        console.error("[StickerCorner] Stimmverzerrer: VB-CABLE-Installation:", e?.message ?? e);
        return { ok: false, error: "failed" };
    } finally {
        installing = false;
        rm(dir, { recursive: true, force: true }).catch(() => { });
    }
}
