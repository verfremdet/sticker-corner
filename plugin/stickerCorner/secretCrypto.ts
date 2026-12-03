/*
 * Geheimchat – Krypto-Kern (rein WebCrypto, ohne Discord; läuft unverändert im Node-Test)
 *
 * Jedes Gerät hat ein eigenes Schlüsselpaar (ECDH P-256). Der private Schlüssel wird nicht exportierbar erzeugt und
 * verlässt das Gerät nie. Eine Nachricht bekommt einen frischen Inhaltsschlüssel (AES-256-GCM); der wird für jedes
 * Empfänger-Gerät einzeln eingepackt (AES-KW) – mit einem Schlüssel aus ECDH(Absender-Gerät, Empfänger-Gerät),
 * HKDF-SHA-256 mit zufälligem Salz je Nachricht und Kanal, Absender und beiden öffentlichen Schlüsseln als Kontext.
 * So kann nur ein Gerät des Absenders oder des Empfängers den Inhaltsschlüssel bauen (Absender implizit geprüft),
 * und Kanal und Absender stecken in den Zusatzdaten (AAD): Eine in einen anderen Chat kopierte oder unter anderem
 * Namen gepostete Nachricht lässt sich nicht entschlüsseln.
 *
 * Warum P-256 statt X25519: P-256 kann WebCrypto in jeder Electron-/Chromium-Version (Windows und Mac),
 * X25519 erst in neueren – beide Seiten müssen dieselbe Kurve sprechen.
 *
 * Nachricht (Binär, dann base64url hinter "🔒sc1."):
 *   [0] Version 1 · [1] Art (1 Text, 2 Datei) · [2..5] Kennung Absender-Gerät · [6..21] Salz · [22] Anzahl n
 *   n × ([4] Kennung Empfänger-Gerät + [40] eingepackter Inhaltsschlüssel) · [12] IV · Rest: AES-GCM-Chiffrat
 * Text im Chiffrat: [0] 0 = UTF-8, 1 = deflate-raw, dann die Bytes. Datei: [2] Länge Meta-JSON {n,t}, Meta, Bytes.
 * Schlüssel-Nachricht: "sck1 " + base64url([1] Version · [65] öffentlicher Schlüssel · [1] System 1 Win, 2 Mac, 3 Linux).
 */

const subtle = () => globalThis.crypto.subtle;
/** TS 5.7+: Uint8Array<ArrayBufferLike> ist kein BufferSource – zur Laufzeit egal */
const B = (u: Uint8Array) => u as unknown as BufferSource;
const enc = new TextEncoder();

export const CIPHER_PREFIX = "🔒sc1.";
export const CIPHER_RE = /^🔒sc1\.([A-Za-z0-9_-]{40,})$/;
// „sck1“ steht als eigenes Wort davor, damit Discords Suche die Schlüssel-Nachrichten findet
export const ANNOUNCE_RE = /sck1 ([A-Za-z0-9_-]{88,92})/;
/** verschlüsselte Anhänge heißen so – andere sehen nur eine Datei mit Zeichensalat */
export const FILE_EXT = ".sc1";

const VERSION = 1;
export const KIND_TEXT = 1, KIND_FILE = 2;
const HINT = 4, SALT = 16, WRAP = 40, IV = 12;
const HEAD = 2 + HINT + SALT + 1;
export const MAX_DEVICES = 48;

export type SecretErrorCode = "format" | "notForMe" | "unknownSender" | "corrupt" | "tooMany";
export class SecretError extends Error {
    code: SecretErrorCode;
    constructor(code: SecretErrorCode, msg?: string) { super(msg ?? code); this.code = code; }
}

export interface Identity { priv: CryptoKey; pub: Uint8Array; }
export interface Ctx { channelId: string; authorId: string; }

// ---------- Hilfen ----------
export function b64u(bytes: Uint8Array): string {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(s: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new SecretError("format");
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}
const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
};
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const rnd = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

async function sha256(b: Uint8Array) { return new Uint8Array(await subtle().digest("SHA-256", B(b))); }

/** Kurzkennung eines Geräts (erste 4 Byte von SHA-256 des öffentlichen Schlüssels) – nur zum Vorsortieren */
export async function deviceHint(pub: Uint8Array) { return (await sha256(pub)).subarray(0, HINT); }
/** Geräte-ID für die Ablage (16 Hex-Zeichen) */
export async function deviceId(pub: Uint8Array) { return [...(await sha256(pub)).subarray(0, 8)].map(b => b.toString(16).padStart(2, "0")).join(""); }

const B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Sicherheitsnummer eines Geräts: 20 Zeichen aus SHA-256(öffentlicher Schlüssel), in Vierergruppen zum Vorlesen */
export async function fingerprint(pub: Uint8Array) {
    const h = await sha256(concat(enc.encode("sc1-fp|"), pub));
    let bits = 0, acc = 0, out = "";
    for (const b of h.subarray(0, 13)) {
        acc = (acc << 8) | b; bits += 8;
        while (bits >= 5 && out.length < 20) { out += B32[(acc >> (bits - 5)) & 31]; bits -= 5; }
    }
    return out.match(/.{4}/g)!.join(" ");
}

// ---------- Schlüssel ----------
export async function generateIdentity(): Promise<Identity> {
    const kp = await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]) as CryptoKeyPair;
    const pub = new Uint8Array(await subtle().exportKey("raw", kp.publicKey));
    return { priv: kp.privateKey, pub };
}

const pubCache = new Map<string, Promise<CryptoKey>>();
/** importiert (und prüft: Punkt auf der Kurve) einen öffentlichen Schlüssel */
export function importPub(pub: Uint8Array): Promise<CryptoKey> {
    if (pub.length !== 65 || pub[0] !== 4) return Promise.reject(new SecretError("format", "bad public key"));
    const k = b64u(pub);
    let p = pubCache.get(k);
    if (!p) {
        p = subtle().importKey("raw", B(pub), { name: "ECDH", namedCurve: "P-256" }, true, []);
        p.catch(() => pubCache.delete(k));
        pubCache.set(k, p);
    }
    return p;
}

const shared = new WeakMap<CryptoKey, Map<string, Promise<ArrayBuffer>>>();
function ecdh(me: Identity, peer: Uint8Array): Promise<ArrayBuffer> {
    let m = shared.get(me.priv);
    if (!m) shared.set(me.priv, m = new Map());
    const k = b64u(peer);
    let p = m.get(k);
    if (!p) {
        p = importPub(peer).then(pk => subtle().deriveBits({ name: "ECDH", public: pk }, me.priv, 256));
        p.catch(() => m!.delete(k));
        m.set(k, p);
    }
    return p;
}

async function kek(me: Identity, peer: Uint8Array, senderPub: Uint8Array, recipPub: Uint8Array, salt: Uint8Array, ctx: Ctx, usage: KeyUsage) {
    const ikm = await subtle().importKey("raw", await ecdh(me, peer), "HKDF", false, ["deriveKey"]);
    const info = concat(enc.encode("sc1-kek|" + ctx.channelId + "|" + ctx.authorId + "|"), senderPub, recipPub);
    return subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: B(salt), info: B(info) }, ikm, { name: "AES-KW", length: 256 }, false, [usage]);
}

const aad = (kind: number, ctx: Ctx, header: Uint8Array) => concat(enc.encode("sc1|" + kind + "|" + ctx.channelId + "|" + ctx.authorId + "|"), header);

// ---------- Ver- und Entschlüsseln ----------
/** verschlüsselt data für alle Geräte in recipients (öffentliche Schlüssel, inkl. eigener Geräte) */
export async function seal(kind: number, data: Uint8Array, ctx: Ctx, me: Identity, recipients: Uint8Array[]): Promise<Uint8Array> {
    const uniq: Uint8Array[] = [];
    for (const r of recipients) if (!uniq.some(u => eq(u, r))) uniq.push(r);
    if (!uniq.length) throw new SecretError("notForMe", "no recipients");
    if (uniq.length > MAX_DEVICES) throw new SecretError("tooMany");
    const salt = rnd(SALT), iv = rnd(IV);
    const ck = await subtle().generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const entries: Uint8Array[] = [];
    for (const r of uniq) {
        const k = await kek(me, r, me.pub, r, salt, ctx, "wrapKey");
        const wrapped = new Uint8Array(await subtle().wrapKey("raw", ck, k, "AES-KW"));
        entries.push(concat(await deviceHint(r), wrapped));
    }
    const header = concat(new Uint8Array([VERSION, kind]), await deviceHint(me.pub), salt, new Uint8Array([uniq.length]), ...entries, iv);
    const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: B(iv), additionalData: B(aad(kind, ctx, header)) }, ck, B(data)));
    return concat(header, ct);
}

export interface Opened { kind: number; data: Uint8Array; senderPub: Uint8Array; }

/** entschlüsselt; senders = bekannte öffentliche Schlüssel der Geräte des Absenders (ctx.authorId) */
export async function open(bin: Uint8Array, ctx: Ctx, me: Identity, senders: Uint8Array[]): Promise<Opened> {
    if (bin.length < HEAD + IV + 16 || bin[0] !== VERSION) throw new SecretError("format");
    const kind = bin[1];
    const sHint = bin.subarray(2, 2 + HINT);
    const salt = bin.subarray(2 + HINT, 2 + HINT + SALT);
    const n = bin[HEAD - 1];
    const ivAt = HEAD + n * (HINT + WRAP);
    if (!n || bin.length < ivAt + IV + 16) throw new SecretError("format");
    const header = bin.subarray(0, ivAt + IV), iv = bin.subarray(ivAt, ivAt + IV), ct = bin.subarray(ivAt + IV);
    const myHint = await deviceHint(me.pub);
    const mine: Uint8Array[] = [];
    for (let i = 0; i < n; i++) {
        const at = HEAD + i * (HINT + WRAP);
        if (eq(bin.subarray(at, at + HINT), myHint)) mine.push(bin.subarray(at + HINT, at + HINT + WRAP));
    }
    if (!mine.length) throw new SecretError("notForMe");
    const cands: Uint8Array[] = [];
    for (const s of senders) if (eq(await deviceHint(s), sHint)) cands.push(s);
    if (!cands.length) throw new SecretError("unknownSender");
    for (const s of cands) {
        for (const w of mine) {
            let ck: CryptoKey;
            try {
                const k = await kek(me, s, s, me.pub, salt, ctx, "unwrapKey");
                ck = await subtle().unwrapKey("raw", B(w), k, "AES-KW", { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
            } catch { continue; }
            try {
                const data = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: B(iv), additionalData: B(aad(kind, ctx, header)) }, ck, B(ct)));
                return { kind, data, senderPub: s };
            } catch { /* falscher Kandidat oder verändert */ }
        }
    }
    throw new SecretError("corrupt");
}

// ---------- Text ----------
async function pipe(data: Uint8Array, stream: { readable: ReadableStream; writable: WritableStream; }) {
    const out = new Response(new Blob([B(data)]).stream().pipeThrough(stream as any));
    return new Uint8Array(await out.arrayBuffer());
}

export async function packText(text: string): Promise<Uint8Array> {
    const raw = enc.encode(text);
    if (raw.length > 64 && typeof CompressionStream === "function") {
        try {
            const z = await pipe(raw, new CompressionStream("deflate-raw" as any));
            if (z.length + 8 < raw.length) return concat(new Uint8Array([1]), z);
        } catch { /* dann eben ohne */ }
    }
    return concat(new Uint8Array([0]), raw);
}
export async function unpackText(b: Uint8Array): Promise<string> {
    const dec = new TextDecoder("utf-8", { fatal: true });
    if (b[0] === 0) return dec.decode(b.subarray(1));
    if (b[0] === 1) {
        // Schutz gegen Entpack-Bomben: Discord-Nachrichten sind höchstens 4000 Zeichen
        const out = await pipe(b.subarray(1), new DecompressionStream("deflate-raw" as any));
        if (out.length > 64 * 1024) throw new SecretError("corrupt", "too large");
        return dec.decode(out);
    }
    throw new SecretError("format");
}

export async function encryptText(text: string, ctx: Ctx, me: Identity, recipients: Uint8Array[]) {
    return CIPHER_PREFIX + b64u(await seal(KIND_TEXT, await packText(text), ctx, me, recipients));
}
export async function decryptText(content: string, ctx: Ctx, me: Identity, senders: Uint8Array[]) {
    const m = CIPHER_RE.exec(content);
    if (!m) throw new SecretError("format");
    const o = await open(unb64u(m[1]), ctx, me, senders);
    if (o.kind !== KIND_TEXT) throw new SecretError("format");
    return unpackText(o.data);
}

// ---------- Dateien ----------
export interface FileMeta { name: string; type: string; }
export async function encryptFile(data: Uint8Array, meta: FileMeta, ctx: Ctx, me: Identity, recipients: Uint8Array[]) {
    const m = enc.encode(JSON.stringify({ n: meta.name.slice(0, 200), t: meta.type.slice(0, 100) }));
    return seal(KIND_FILE, concat(new Uint8Array([m.length >> 8, m.length & 255]), m, data), ctx, me, recipients);
}
export async function decryptFile(bin: Uint8Array, ctx: Ctx, me: Identity, senders: Uint8Array[]) {
    const o = await open(bin, ctx, me, senders);
    if (o.kind !== KIND_FILE || o.data.length < 2) throw new SecretError("format");
    const len = (o.data[0] << 8) | o.data[1];
    const meta = JSON.parse(new TextDecoder().decode(o.data.subarray(2, 2 + len)));
    return { name: String(meta.n ?? "file"), type: String(meta.t ?? ""), data: o.data.subarray(2 + len) };
}

// ---------- Schlüssel-Nachricht ----------
export type Platform = 0 | 1 | 2 | 3;
export function encodeAnnouncement(pub: Uint8Array, platform: Platform) {
    return "sck1 " + b64u(concat(new Uint8Array([VERSION]), pub, new Uint8Array([platform])));
}
export function parseAnnouncement(content: string): { pub: Uint8Array; platform: Platform; } | null {
    const m = ANNOUNCE_RE.exec(content ?? "");
    if (!m) return null;
    try {
        const b = unb64u(m[1]);
        if (b.length !== 67 || b[0] !== VERSION || b[1] !== 4) return null;
        return { pub: b.slice(1, 66), platform: (b[66] <= 3 ? b[66] : 0) as Platform };
    } catch { return null; }
}
