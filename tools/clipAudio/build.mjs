// Baut vos-clip-audio.exe reproduzierbar und erzeugt plugin/stickerCorner/clipAudioBin.ts.
//   node tools/clipAudio/build.mjs [--vencord <Vencord-Ordner mit node_modules>]
// Schritte: cargo build (statisch gelinkt, /Brepro, Pfade neutralisiert) → bin/vos-clip-audio.exe →
// Import-Prüfung (keine VC-Redist/UCRT-DLLs) → Größe < 400 KB → SHA-256 + Base64 → clipAudioBin.ts →
// esbuild-Probe wie Vencords Build (bundle, platform node, minify): Base64 kommt unverändert heraus.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const MAX = 400 * 1024;

// 1. bauen
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
const flags = ["-Ctarget-feature=+crt-static", "-Clink-arg=/Brepro", "--remap-path-prefix=" + cargoHome + "=cargo", "--remap-path-prefix=" + here + "=clipAudio"];
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") };
const cargo = a => execFileSync("cargo", a, { cwd: here, env, stdio: "inherit" });
try { cargo(["build", "--release", "--locked", "--offline", "--target", "x86_64-pc-windows-msvc"]); }
catch { cargo(["build", "--release", "--locked", "--target", "x86_64-pc-windows-msvc"]); }
const built = join(here, "target/x86_64-pc-windows-msvc/release/vos-clip-audio.exe");
mkdirSync(join(here, "bin"), { recursive: true });
const exePath = join(here, "bin/vos-clip-audio.exe");
copyFileSync(built, exePath);
const exe = readFileSync(exePath);

// 2. Importe prüfen (PE-Importtabelle lesen)
function imports(b) {
    const pe = b.readUInt32LE(0x3c);
    if (b.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("keine PE-Datei");
    const machine = b.readUInt16LE(pe + 4), nsec = b.readUInt16LE(pe + 6), optSize = b.readUInt16LE(pe + 20);
    if (machine !== 0x8664) throw new Error("nicht x64: " + machine.toString(16));
    const opt = pe + 24, magic = b.readUInt16LE(opt);
    const dd = opt + (magic === 0x20b ? 112 : 96);
    const rva = v => { let s = opt + optSize; for (let i = 0; i < nsec; i++, s += 40) { const va = b.readUInt32LE(s + 12), sz = Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16)), raw = b.readUInt32LE(s + 20); if (v >= va && v < va + sz) return v - va + raw; } throw new Error("RVA " + v); };
    const cstr = o => b.toString("latin1", o, b.indexOf(0, o));
    const out = [];
    let d = rva(b.readUInt32LE(dd + 8));
    for (; b.readUInt32LE(d + 12); d += 20) out.push(cstr(rva(b.readUInt32LE(d + 12))).toLowerCase());
    return out;
}
const dlls = imports(exe);
const forbidden = dlls.filter(n => /^(vcruntime|msvcp|ucrtbase|api-ms-win-crt|concrt|vccorlib)/.test(n));
if (forbidden.length) throw new Error("Laufzeit-Abhängigkeit gefunden: " + forbidden.join(", "));
if (exe.length > MAX) throw new Error("zu groß: " + exe.length + " Byte (Ziel < " + MAX + ")");

// 3. Base64 + SHA-256 → clipAudioBin.ts
const sha = createHash("sha256").update(exe).digest("hex");
const b64 = exe.toString("base64");
const ts = join(root, "plugin/stickerCorner/clipAudioBin.ts");
writeFileSync(ts, "/*\n * ERZEUGT von tools/clipAudio/build.mjs – nicht von Hand ändern.\n" +
    " * vos-clip-audio.exe (Quelltext tools/clipAudio/src/main.rs), " + exe.length + " Byte, Importe: " + dlls.join(", ") + "\n */\n\n" +
    "export const CLIP_AUDIO_EXE_SHA256 = \"" + sha + "\";\n\n" +
    "export const CLIP_AUDIO_EXE_B64 = \"" + b64 + "\";\n");

// 4. esbuild-Probe wie Vencord (bundle, platform node, minify)
const vencord = arg("--vencord") ?? join(process.env.LOCALAPPDATA ?? "", "StickerCorner/Vencord");
let esbuildCheck = "übersprungen (kein Vencord mit node_modules gefunden: " + vencord + ")";
if (existsSync(join(vencord, "node_modules/esbuild"))) {
    const { buildSync } = createRequire(join(vencord, "package.json"))("esbuild");
    const dir = join(tmpdir(), "vos-clip-audio-esbuild"); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    const entry = join(dir, "entry.ts"), out = join(dir, "out.cjs");
    writeFileSync(entry, "import { CLIP_AUDIO_EXE_B64, CLIP_AUDIO_EXE_SHA256 } from " + JSON.stringify(ts.replace(/\\/g, "/")) + ";\nexport const b = CLIP_AUDIO_EXE_B64, s = CLIP_AUDIO_EXE_SHA256;\n");
    buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", minify: true, outfile: out, logLevel: "error" });
    const m = createRequire(pathToFileURL(out))(out);
    const back = Buffer.from(m.b, "base64");
    const sha2 = createHash("sha256").update(back).digest("hex");
    if (sha2 !== sha || m.s !== sha) throw new Error("esbuild hat das Base64 verändert");
    esbuildCheck = "ok (esbuild " + createRequire(join(vencord, "package.json"))("esbuild/package.json").version + ", Bundle " + readFileSync(out).length + " Byte, SHA-256 nach Dekodieren gleich)";
    rmSync(dir, { recursive: true, force: true });
}

console.log("\nvos-clip-audio.exe: " + exe.length + " Byte, SHA-256 " + sha);
console.log("Importe: " + dlls.join(", "));
console.log("clipAudioBin.ts: " + b64.length + " Zeichen Base64");
console.log("esbuild-Probe: " + esbuildCheck);
