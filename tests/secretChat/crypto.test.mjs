/*
 * Geheimchat – Krypto-Test (ohne Discord): node tests/secretChat/crypto.test.mjs
 * Node 23.6+ liest secretCrypto.ts direkt (Typen werden entfernt).
 */
import assert from "assert/strict";
import * as C from "../../plugin/stickerCorner/secretCrypto.ts";

const results = [];
async function t(name, fn) { try { await fn(); results.push("OK   " + name); } catch (e) { results.push("FAIL " + name + ": " + (e?.stack ?? e)); } }
const code = async (p, c) => { try { await p; } catch (e) { assert.equal(e.code, c, "Fehlercode " + e.code + " statt " + c); return; } assert.fail("hätte scheitern müssen (" + c + ")"); };

const A1 = await C.generateIdentity(), A2 = await C.generateIdentity(), B1 = await C.generateIdentity(), B2 = await C.generateIdentity(), E = await C.generateIdentity();
const ch = "111", A = "1001", B = "2002";
const ctxA = { channelId: ch, authorId: A };
const all = [A1.pub, A2.pub, B1.pub, B2.pub];

await t("1 Text A1 → B1, B2, A2 und A1 selbst lesen ihn; Umlaute/Emoji", async () => {
    const msg = "Hallo B – geheime Grüße 🔐 ä ö ü ß";
    const c = await C.encryptText(msg, ctxA, A1, all);
    assert.ok(c.startsWith(C.CIPHER_PREFIX)); assert.ok(C.CIPHER_RE.test(c));
    assert.ok(!c.includes("Hallo"));
    for (const me of [A1, A2, B1, B2]) assert.equal(await C.decryptText(c, ctxA, me, [A1.pub, A2.pub]), msg);
});
await t("2 Fremdes Gerät E (nicht Empfänger) → notForMe", async () => {
    const c = await C.encryptText("x", ctxA, A1, all);
    await code(C.decryptText(c, ctxA, E, [A1.pub]), "notForMe");
});
await t("3 Anderer Kanal (kopiert) → corrupt", async () => {
    const c = await C.encryptText("x", ctxA, A1, all);
    await code(C.decryptText(c, { channelId: "999", authorId: A }, B1, [A1.pub]), "corrupt");
});
await t("4 Unter anderem Namen gepostet (B postet A's Chiffrat) → Absender-Schlüssel fehlt bzw. scheitert", async () => {
    const c = await C.encryptText("x", ctxA, A1, all);
    // Plugin sucht Absender-Schlüssel des Autors B → A's Gerät ist nicht darunter
    await code(C.decryptText(c, { channelId: ch, authorId: B }, B2, [B1.pub, B2.pub]), "unknownSender");
    // selbst wenn B A's Schlüssel als eigenes Gerät ausgibt: Kontext (authorId) passt nicht
    await code(C.decryptText(c, { channelId: ch, authorId: B }, B2, [A1.pub]), "corrupt");
});
await t("5 Jedes veränderte Byte → scheitert (keine stille Veränderung)", async () => {
    const c = await C.encryptText("Treffen um 8", ctxA, A1, [A1.pub, B1.pub]);
    const bin = C.unb64u(c.slice(C.CIPHER_PREFIX.length));
    let ok = 0;
    for (let i = 0; i < bin.length; i++) {
        const x = bin.slice(); x[i] ^= 0x01;
        try { const r = await C.decryptText(C.CIPHER_PREFIX + C.b64u(x), ctxA, B1, [A1.pub]); if (r === "Treffen um 8") ok++; else assert.fail("verändert entschlüsselt an Byte " + i); }
        catch (e) { assert.ok(e instanceof C.SecretError, "Byte " + i + ": " + e); }
    }
    assert.equal(ok, 0);
});
await t("6 Unbekannter Absender (Schlüssel nicht gelernt) → unknownSender", async () => {
    const c = await C.encryptText("x", ctxA, A2, all);
    await code(C.decryptText(c, ctxA, B1, [A1.pub]), "unknownSender");
});
await t("7 Langer Text wird komprimiert, Größe 2000 Zeichen mit 4 Geräten", async () => {
    const msg = "Das ist ein ganz normaler deutscher Satz mit Wörtern. ".repeat(40); // 2160 Zeichen
    const c = await C.encryptText(msg, ctxA, A1, all);
    assert.ok(c.length < 2000, "Länge " + c.length);
    assert.equal(await C.decryptText(c, ctxA, B2, [A1.pub]), msg);
    const r = "Zufall " + Array.from(crypto.getRandomValues(new Uint8Array(900)), b => String.fromCharCode(0x30 + (b % 70))).join("");
    const c2 = await C.encryptText(r, ctxA, A1, all);
    results.push("     Länge: 2160 Zeichen Prosa → " + c.length + ", 907 Zeichen Zufall → " + c2.length + " (4 Geräte)");
});
await t("8 Datei rund + Metadaten, Kanal-Bindung", async () => {
    const data = new Uint8Array(300000); for (let i = 0; i < data.length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
    const bin = await C.encryptFile(data, { name: "urlaub.jpg", type: "image/jpeg" }, ctxA, A1, all);
    const f = await C.decryptFile(bin, ctxA, B2, [A1.pub, A2.pub]);
    assert.equal(f.name, "urlaub.jpg"); assert.equal(f.type, "image/jpeg"); assert.deepEqual(f.data, data);
    await code(C.decryptFile(bin, { channelId: "5", authorId: A }, B2, [A1.pub]), "corrupt");
    // Text-Chiffrat nicht als Datei (und umgekehrt) annehmen
    const c = await C.encryptText("x", ctxA, A1, all);
    await code(C.decryptFile(C.unb64u(c.slice(C.CIPHER_PREFIX.length)), ctxA, B1, [A1.pub]), "format");
});
await t("9 Schlüssel-Nachricht: rund, kaputt, fremder Punkt", async () => {
    const s = C.encodeAnnouncement(B1.pub, 2);
    const p = C.parseAnnouncement("🔑 Text ||" + s + "||");
    assert.deepEqual(p.pub, B1.pub); assert.equal(p.platform, 2);
    assert.equal(C.parseAnnouncement("nichts"), null);
    assert.equal(C.parseAnnouncement("sck1 " + "A".repeat(90)), null);
    const bad = B1.pub.slice(); bad[40] ^= 0xff; // nicht auf der Kurve
    await assert.rejects(C.importPub(bad));
});
await t("10 Geräte-ID, Sicherheitsnummer stabil", async () => {
    assert.equal(await C.fingerprint(A1.pub), await C.fingerprint(A1.pub.slice()));
    assert.match(await C.fingerprint(A1.pub), /^[A-Z2-9]{4}( [A-Z2-9]{4}){4}$/);
    assert.notEqual(await C.fingerprint(A1.pub), await C.fingerprint(A2.pub));
    assert.match(await C.deviceId(A1.pub), /^[0-9a-f]{16}$/);
});
await t("11 Zu viele Geräte → tooMany; keine Empfänger → Fehler", async () => {
    const many = []; for (let i = 0; i < 49; i++) many.push((await C.generateIdentity()).pub);
    await code(C.encryptText("x", ctxA, A1, many), "tooMany");
    await code(C.encryptText("x", ctxA, A1, []), "notForMe");
});
await t("12 Zwei Nachrichten mit gleichem Text sehen verschieden aus", async () => {
    const a = await C.encryptText("ja", ctxA, A1, all), b = await C.encryptText("ja", ctxA, A1, all);
    assert.notEqual(a, b);
});
await t("13 Entpack-Bombe wird abgelehnt", async () => {
    const big = new Uint8Array(200000);
    const z = new Uint8Array(await new Response(new Blob([big]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
    const bin = await C.seal(C.KIND_TEXT, new Uint8Array([1, ...z]), ctxA, A1, [B1.pub]);
    await code(C.decryptText(C.CIPHER_PREFIX + C.b64u(bin), ctxA, B1, [A1.pub]), "corrupt");
});

console.log(results.join("\n"));
const fails = results.filter(r => r.startsWith("FAIL")).length;
console.log(fails ? fails + " FEHLER" : "alle " + results.filter(r => r.startsWith("OK")).length + " OK");
process.exit(fails ? 1 : 0);
