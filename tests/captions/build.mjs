/*
 * Tests Live-Untertitel (ohne Discord): bündelt die Dateien mit Vencords esbuild.
 *   node tests/captions/build.mjs <Vencord-Ordner mit node_modules>
 *   node tests/captions/core.test.mjs && node tests/captions/native.test.mjs && node tests/captions/flow.test.mjs
 */
import { createRequire } from "module";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const vencord = process.argv[2];
if (!vencord) { console.error("Aufruf: node build.mjs <Vencord-Ordner>"); process.exit(2); }
const { build } = createRequire(join(resolve(vencord), "package.json"))("esbuild");
const src = join(here, "../../plugin/stickerCorner");
// Kern: reine Logik
await build({ entryPoints: [join(src, "captionsCore.ts")], bundle: true, format: "esm", outfile: join(here, "out/core.mjs"), platform: "neutral" });
// Hauptprozess: so wie Vencord native.ts baut (Node), electron gibt es im Test nicht und wird nicht gebraucht
await build({
    entryPoints: [join(src, "captionsNative.ts")], bundle: true, format: "esm", outfile: join(here, "out/native.mjs"), platform: "node", target: "node20",
    plugins: [{ name: "electron", setup(b) { b.onResolve({ filter: /^electron$/ }, () => ({ path: join(here, "stubs", "electron.js") })); } }],
});
// Oberfläche mit Platzhaltern für Discord/Vencord
const map = { "@webpack": "webpack.js", "@webpack/common": "common.js", "@utils/clipboard": "clipboard.js", "./settings": "settings.js", "./notice": "notice.js", "./i18n": "i18n.js", "./StickerCorner": "sc.js", "./secretChat": "secret.js" };
await build({
    entryPoints: [join(src, "captions.tsx")], bundle: true, format: "esm", outfile: join(here, "out/captions.mjs"), platform: "neutral", jsx: "transform",
    plugins: [{ name: "stubs", setup(b) { b.onResolve({ filter: /.*/ }, a => map[a.path] ? { path: join(here, "stubs", map[a.path]) } : null); } }],
});
console.log("gebaut: tests/captions/out/{core,native,captions}.mjs");
