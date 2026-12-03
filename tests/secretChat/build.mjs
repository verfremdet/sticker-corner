/*
 * Geheimchat – Ablauf-Test bauen: bündelt secretChat.ts zweimal-ähnlich je Client (A, B, …) mit Platzhaltern für
 * Discord/Vencord. Jeder Client bekommt über define eine eigene Umgebung (globalThis.__env<Name>).
 *   node tests/secretChat/build.mjs <Vencord-Ordner mit node_modules> && node tests/secretChat/flow.test.mjs
 */
import { createRequire } from "module";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const vencord = process.argv[2];
if (!vencord) { console.error("Aufruf: node build.mjs <Vencord-Ordner>"); process.exit(2); }
const { build } = createRequire(join(resolve(vencord), "package.json"))("esbuild");
const map = { "@api/DataStore": "datastore.js", "@api/MessageUpdater": "updater.js", "@webpack/common": "common.js", "./i18n": "i18n.js", "./notice": "notice.js" };
for (const name of ["A", "A2", "B", "B2", "B3", "B4", "B5", "C"]) {
    await build({
        entryPoints: [join(here, "../../plugin/stickerCorner/secretChat.ts")], bundle: true, format: "esm", platform: "neutral",
        outfile: join(here, "out", "client" + name + ".mjs"), define: { __ENV__: "globalThis.__env" + name },
        plugins: [{ name: "stubs", setup(b) { b.onResolve({ filter: /.*/ }, a => map[a.path] ? { path: join(here, "stubs", map[a.path]) } : null); } }],
    });
}
console.log("gebaut: tests/secretChat/out/client{A,A2,B,B2,B3,B4,B5,C}.mjs");
