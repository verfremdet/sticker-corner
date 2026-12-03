/*
 * Verhaltenstest Stimmverzerrer (ohne Discord): bündelt voiceFx.tsx mit Platzhaltern für Discord/Vencord und spielt
 * Geräte-Fälle durch – Discords Platzhalter „No Input Devices“ und die Auflösung von getInputDeviceId (ng) sind aus dem
 * Discord-Bundle nachgebaut.
 *   node tests/voiceFx/build.mjs <Vencord-Ordner mit node_modules> && node tests/voiceFx/test.mjs tests/voiceFx/out/vfx.mjs
 */
import { createRequire } from "module";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const vencord = process.argv[2];
if (!vencord) { console.error("Aufruf: node build.mjs <Vencord-Ordner> [voiceFx.tsx] [Ausgabe]"); process.exit(2); }
const { build } = createRequire(join(resolve(vencord), "package.json"))("esbuild");
const entry = process.argv[3] ?? join(here, "../../plugin/stickerCorner/voiceFx.tsx");
const out = process.argv[4] ?? join(here, "out/vfx.mjs");
const map = { "@webpack": "webpack.js", "@webpack/common": "common.js", "./settings": "settings.js", "./notice": "notice.js", "./i18n": "i18n.js", "./StickerCorner": "sc.js", "file://voiceFxDsp.js": "dsp.js" };
await build({
    entryPoints: [entry], bundle: true, format: "esm", outfile: out, platform: "neutral", jsx: "transform",
    plugins: [{ name: "stubs", setup(b) { b.onResolve({ filter: /.*/ }, a => map[a.path] ? { path: join(here, "stubs", map[a.path]) } : null); } }],
});
console.log("gebaut:", out);
