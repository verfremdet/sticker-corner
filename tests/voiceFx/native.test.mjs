/*
 * Test VB-CABLE-Installation (Hauptprozess) ohne echte Befehle: PowerShell, Dateisystem und Download sind Platzhalter.
 *   node tests/voiceFx/native.test.mjs <Vencord-Ordner mit node_modules>
 */
import assert from "assert/strict";
import { createRequire } from "module";
import { dirname, join, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const { build } = createRequire(join(resolve(process.argv[2]), "package.json"))("esbuild");
const out = join(here, "out/native.mjs");
const map = { child_process: "child_process.js", "fs/promises": "fs_promises.js" };
await build({ entryPoints: [join(here, "../../plugin/stickerCorner/voiceFxNative.ts")], bundle: true, format: "esm", platform: "node", outfile: out,
    plugins: [{ name: "stubs", setup(b) { b.onResolve({ filter: /.*/ }, a => map[a.path] ? { path: join(here, "stubs", map[a.path]) } : null); } }] });
const { vfxInstallCable } = await import(pathToFileURL(out).href);

let present, arch, setupRuns, started, mkdtempErr;
function reset(o = {}) {
    present = o.present ?? [0, 0]; arch = o.arch ?? "AMD64|26200"; setupRuns = []; started = []; mkdtempErr = o.mkdtempErr ?? null;
    globalThis.__mkdtemp = async p => { if (mkdtempErr) throw mkdtempErr; return p + "x"; };
    globalThis.__ps = async cmd => {
        if (cmd.includes("Win32_PnPEntity")) return String(present.shift() ?? 0);
        if (cmd.includes("PROCESSOR_ARCHITECTURE")) return arch;
        if (cmd.startsWith("Expand-Archive")) return "";
        if (cmd.includes("Get-AuthenticodeSignature")) { setupRuns.push(cmd.match(/VBCABLE_Setup(_x64)?\.exe/)[0]); return "Valid|CN=BUREL VINCENT, O=BUREL VINCENT"; }
        if (cmd.startsWith("Start-Process")) { started.push(cmd); return ""; }
        throw new Error("unerwartet: " + cmd);
    };
    globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) });
}
const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + e.message); } }
const realPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "win32" });

await t("mkdtemp wirft → failed, danach kein dauerhaftes busy", async () => {
    reset({ mkdtempErr: new Error("EPERM") });
    assert.deepEqual(await vfxInstallCable(), { ok: false, error: "failed" });
    reset({ present: [0, 1] });
    assert.deepEqual(await vfxInstallCable(), { ok: true });
});
await t("Setup ohne Install Driver geschlossen → notInstalled", async () => {
    reset({ present: [0, 0] });
    assert.deepEqual(await vfxInstallCable(), { ok: false, error: "notInstalled" });
    assert.equal(started.length, 1);
});
await t("schon installiert → kein Setup, ok/already", async () => {
    reset({ present: [1] });
    assert.deepEqual(await vfxInstallCable(), { ok: true, already: true });
    assert.equal(started.length, 0);
});
await t("64-bit-Windows (auch mit 32-bit-Discord) → x64-Setup", async () => {
    reset({ present: [0, 1], arch: "AMD64|19045" });
    await vfxInstallCable(); assert.deepEqual(setupRuns, ["VBCABLE_Setup_x64.exe"]);
});
await t("32-bit-Windows → VBCABLE_Setup.exe", async () => {
    reset({ present: [0, 1], arch: "x86|19045" });
    await vfxInstallCable(); assert.deepEqual(setupRuns, ["VBCABLE_Setup.exe"]);
});
await t("Windows 11 ARM64 → x64-Setup (installiert den ARM64-Treiber aus Pack46)", async () => {
    reset({ present: [0, 1], arch: "ARM64|26100" });
    assert.deepEqual(await vfxInstallCable(), { ok: true }); assert.deepEqual(setupRuns, ["VBCABLE_Setup_x64.exe"]);
});
await t("Windows 10 ARM64 → klare Meldung, kein Download/Setup", async () => {
    reset({ present: [0], arch: "ARM64|19045" });
    let fetched = false; globalThis.fetch = async () => { fetched = true; return { ok: true, arrayBuffer: async () => new ArrayBuffer(4) }; };
    assert.deepEqual(await vfxInstallCable(), { ok: false, error: "arm" }); assert.equal(fetched, false); assert.equal(started.length, 0);
});
Object.defineProperty(process, "platform", { value: realPlatform });
console.log(results.join("\n"));
process.exit(results.some(r => r.startsWith("FAIL")) ? 1 : 0);
