// Sticker-Liste: hält alle Sticker im Speicher, speichert sie als stickers.json
// und legt die Bilddateien in DATA_DIR/files ab.
// Kurze Videos (mp4, webm, mov) werden per ffmpeg zu GIFs umgewandelt.
import { execFile as cpExecFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { fingerprint, same } from "./fingerprint.js";

const execFile = promisify(cpExecFile);

// Discord erlaubt ohne Nitro 10 MB je Upload. Etwas Luft lassen.
const MAX_BYTES = 9.5 * 1024 * 1024;
const MAX_SIDE = 1024;
// Videos: höchstens so lang wird das GIF, größere Downloads werden gar nicht angefasst
const VIDEO_MAX_SECONDS = 15;
const VIDEO_MAX_DOWNLOAD = 100 * 1024 * 1024;
// Versuche von gut nach klein, bis das GIF unter MAX_BYTES liegt
const GIF_STEPS = [[480, 15], [400, 12], [320, 10], [240, 8]];
// Sende-Version: etwas größer als Discord-Sticker (160 px), damit sie im Chat nicht riesig ist
const SEND_SIDE = 224;
/** tall or wide pictures (reels, screenshots) may get this long so text in them stays readable */
const SEND_LONG = 400;
/** bumped when the send version changes → new file name, so caches load it fresh */
const SEND_VERSION = "2";

/**
 * Size of the send version: the SHORT side gets SEND_SIDE, the long side at most SEND_LONG.
 * (Before, the long side was SEND_SIDE: a 9:16 reel ended up 126 px wide and its text was unreadable.)
 */
async function sendSize(buf, animated) {
    try {
        const m = await sharp(buf, { animated }).metadata();
        const w = m.width, h = m.pageHeight ?? m.height;
        if (!w || !h) return [SEND_SIDE, SEND_SIDE];
        const scale = Math.min(SEND_SIDE / Math.min(w, h), SEND_LONG / Math.max(w, h));
        return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
    } catch {
        return [SEND_SIDE, SEND_SIDE];
    }
}

/** Kleine Sende-Version im selben Format (GIF/WebP bleiben animiert) */
async function makeSmall(buf, ext) {
    const animated = ext === "gif" || ext === "webp";
    const [w, h] = await sendSize(buf, animated);
    let img = sharp(buf, { animated }).resize(w, h, { fit: "inside", withoutEnlargement: true });
    if (ext === "gif") img = img.gif({ effort: 7 });
    else if (ext === "webp") img = img.webp({ quality: 90 });
    else if (ext === "jpg") img = img.jpeg({ quality: 90 });
    else img = img.png();
    return img.toBuffer();
}

const EXT_BY_TYPE = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
};
const VIDEO_BY_TYPE = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
};
const VIDEO_EXTS = new Set(Object.values(VIDEO_BY_TYPE));

export const TYPE_BY_EXT = Object.fromEntries(Object.entries(EXT_BY_TYPE).map(([t, e]) => [e, t]));

/** Dateiendung für unterstützte Bilder und Videos, sonst null */
export function mediaExt(attachment) {
    const type = (attachment.contentType ?? "").split(";")[0];
    const byType = EXT_BY_TYPE[type] ?? VIDEO_BY_TYPE[type];
    if (byType) return byType;
    const m = /\.(png|jpe?g|gif|webp|mp4|webm|mov)$/i.exec(attachment.name ?? "");
    if (!m) return null;
    return m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
}

/**
 * Black bars around the picture (over the first 15 s, all frames together) → "crop=w:h:x:y" or null.
 * Only near-black counts (limit 24/255), so a dark scene inside the video is never cut.
 */
export async function blackBorders(src) {
    try {
        const { stderr } = await execFile("ffmpeg", ["-hide_banner", "-t", String(VIDEO_MAX_SECONDS), "-i", src,
            "-vf", "cropdetect=limit=24:round=2:reset=0:skip=0", "-an", "-f", "null", "-"], { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
        const all = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
        const size = /Stream #.*Video:.*?(\d{2,5})x(\d{2,5})/.exec(stderr);
        if (!all.length || !size) return null;
        const [, w, h, x, y] = all.at(-1).map(Number);
        const [iw, ih] = [Number(size[1]), Number(size[2])];
        // nothing worth cutting, or the detection would leave almost nothing (all-black video)
        if (w < 32 || h < 32 || w * h < iw * ih * 0.02) return null;
        if (iw - w < 8 && ih - h < 8) return null;
        return `crop=${w}:${h}:${x}:${y}`;
    } catch {
        return null;
    }
}

/** Video oder großes GIF → GIF unter MAX_BYTES (oder null, wenn es nicht klein genug wird) */
async function toGif(input, inExt) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stickercorner-"));
    try {
        const src = path.join(dir, `in.${inExt}`);
        const out = path.join(dir, "out.gif");
        await writeFile(src, input);
        // Reels and screen recordings often have black bars around the picture → cut them off
        const crop = await blackBorders(src);
        for (const [width, fps] of GIF_STEPS) {
            const filter = `${crop ? crop + "," : ""}fps=${fps},scale='min(${width},iw)':-2:flags=lanczos,split[a][b];` +
                "[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle";
            await execFile("ffmpeg", ["-y", "-v", "error", "-t", String(VIDEO_MAX_SECONDS), "-i", src,
                "-vf", filter, "-an", "-loop", "0", out], { timeout: 180_000 });
            const gif = await readFile(out);
            if (gif.length <= MAX_BYTES) return gif;
        }
        return null;
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

export class Store {
    constructor(dataDir) {
        this.dataDir = dataDir;
        this.filesDir = path.join(dataDir, "files");
        this.jsonPath = path.join(dataDir, "stickers.json");
        /** @type {Map<string, any>} Schlüssel = Attachment-ID */
        this.stickers = new Map();
        /** duplicate attachment id → id of the sticker it looks like (posted twice) */
        this.dupes = {};
        this.version = 0;
        this.saveTimer = null;
        /** additions run one after another, so two posts of the same picture at once can't both get in */
        this.queue = Promise.resolve();
    }

    async load() {
        await mkdir(this.filesDir, { recursive: true });
        try {
            const data = JSON.parse(await readFile(this.jsonPath, "utf8"));
            for (const s of data.stickers ?? []) this.stickers.set(s.id, s);
            this.dupes = data.dupes ?? {};
            this.version = data.version ?? Date.now();
        } catch {
            this.version = Date.now();
        }
    }

    list() {
        const stickers = [...this.stickers.values()].sort((a, b) => b.createdAt - a.createdAt);
        const dupes = {};
        for (const [id, to] of Object.entries(this.dupes)) if (this.stickers.has(to)) dupes[id] = to;
        return { version: this.version, channelId: this.channelId, stickers, dupes };
    }

    /** sticker that looks exactly like this fingerprint, or null */
    findSame(fp, exceptId) {
        for (const s of this.stickers.values()) if (s.id !== exceptId && same(s.fp, fp)) return s;
        return null;
    }

    has(id) {
        return this.stickers.has(id);
    }

    idsOfMessage(messageId) {
        return [...this.stickers.values()].filter(s => s.messageId === messageId).map(s => s.id);
    }

    /** Lädt Bild oder Video herunter, wandelt/verkleinert bei Bedarf und trägt es ein. */
    /**
     * @param {{ attachment: any, message: any, buf?: Buffer, name?: string }} p
     *   buf: file already downloaded (Instagram Reel), name: name when the post has no text
     */
    add(p) {
        const run = this.queue.then(() => this.addNow(p));
        this.queue = run.catch(() => {});
        return run;
    }

    async addNow({ attachment, message, buf: given, name: givenName }) {
        const ext = mediaExt(attachment);
        if (!ext || this.stickers.has(attachment.id)) return false;
        if (this.stickers.has(this.dupes[attachment.id])) return false;
        const isVideo = VIDEO_EXTS.has(ext);
        if (isVideo && (attachment.size ?? 0) > VIDEO_MAX_DOWNLOAD) {
            console.log(`Video zu groß, übersprungen: ${attachment.name}`);
            return false;
        }

        let buf = given;
        if (!buf) {
            const res = await fetch(attachment.url);
            if (!res.ok) throw new Error(`Download ${attachment.id}: HTTP ${res.status}`);
            buf = Buffer.from(await res.arrayBuffer());
        }
        let fileExt = ext;

        if (isVideo || (ext === "gif" && buf.length > MAX_BYTES)) {
            // Video → GIF; zu großes GIF → kleineres GIF (bleibt animiert, kein Format-Wechsel)
            const gif = await toGif(buf, ext);
            if (!gif) {
                console.log(`Nicht unter 10 MB zu bekommen, übersprungen: ${attachment.name}`);
                return false;
            }
            buf = gif;
            fileExt = "gif";
        } else if (buf.length > MAX_BYTES) {
            const animated = ext === "webp";
            buf = await sharp(buf, { animated })
                .resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true })
                .webp({ quality: 85 })
                .toBuffer();
            fileExt = "webp";
        }

        // same picture already in the corner (posted twice) → not a second sticker
        let fp;
        try { fp = await fingerprint(buf, false); } catch (e) { console.error(`Fingerabdruck ${attachment.id}:`, e.message); }
        const twin = fp && this.findSame(fp);
        if (twin) {
            console.log(`= schon da (${twin.name}): ${attachment.name}`);
            this.dupes[attachment.id] = twin.id;
            this.changed();
            return false;
        }

        let width = isVideo ? 0 : attachment.width ?? 0;
        let height = isVideo ? 0 : attachment.height ?? 0;
        try {
            const meta = await sharp(buf, { animated: true }).metadata();
            width = meta.width ?? width;
            height = meta.pageHeight ?? meta.height ?? height;
        } catch { /* Maße von Discord reichen */ }

        const file = `${attachment.id}.${fileExt}`;
        await this.writeAtomic(file, buf);
        const sendFile = await this.writeSmall(attachment.id, buf, fileExt);

        const baseName = (!parseReply(message.content).text && givenName) || stickerName(message, attachment);
        const baseTags = parseReply(message.content).tags ?? [];
        this.stickers.set(attachment.id, {
            id: attachment.id,
            messageId: message.id,
            name: baseName,
            baseName,
            tags: baseTags,
            baseTags,
            file,
            sendFile,
            width,
            height,
            size: buf.length,
            fp,
            author: message.member?.displayName ?? message.author?.globalName ?? message.author?.username ?? "",
            createdAt: message.createdTimestamp,
        });
        this.changed();
        return true;
    }

    async writeAtomic(file, buf) {
        const tmp = path.join(this.filesDir, file + ".tmp");
        await writeFile(tmp, buf);
        await rename(tmp, path.join(this.filesDir, file));
    }

    /** Legt <id>.s.<ext> an; bei Fehler sendet das Plugin das Original */
    async writeSmall(id, buf, ext) {
        try {
            // "<id>2.s.<ext>": new name, because the plugin keeps the old small file cached for a year,
            // and still digits + ".s." so plugins already installed accept it (SEND_FILE_RE)
            const sendFile = `${id}${SEND_VERSION}.s.${ext}`;
            await this.writeAtomic(sendFile, await makeSmall(buf, ext));
            return sendFile;
        } catch (e) {
            console.error(`Kleine Version ${id}:`, e.message);
            return undefined;
        }
    }

    /** Fingerabdruck für ältere Einträge nachziehen (für die Doppelt-Prüfung) */
    async backfillFingerprints() {
        let n = 0;
        for (const s of this.stickers.values()) {
            if (s.fp) continue;
            const buf = await readFile(path.join(this.filesDir, s.file)).catch(() => null);
            if (!buf) continue;
            try { s.fp = await fingerprint(buf, false); n++; } catch (e) { console.error(`Fingerabdruck ${s.id}:`, e.message); }
        }
        if (n) {
            console.log(`Fingerabdrücke nachgezogen: ${n}`);
            this.changed();
        }
    }

    /** Für ältere Einträge die kleine Sende-Version nachträglich erzeugen */
    async backfillSmall() {
        let n = 0;
        for (const s of this.stickers.values()) {
            // old small versions (<id>.s.<ext>) were too small for tall/wide pictures → make them again
            if (s.sendFile && !s.sendFile.startsWith(`${s.id}.s.`)) continue;
            const buf = await readFile(path.join(this.filesDir, s.file)).catch(() => null);
            if (!buf) continue;
            const old = s.sendFile;
            const next = await this.writeSmall(s.id, buf, s.file.split(".").pop());
            if (!next) continue;
            s.sendFile = next;
            if (old) await rm(path.join(this.filesDir, old), { force: true });
            n++;
        }
        if (n) {
            console.log(`Kleine Versionen nachgezogen: ${n}`);
            this.changed();
        }
    }

    /** Original-Nachricht bearbeitet: Grundname neu (eine Antwort-Benennung geht weiter vor) */
    updateName(messageId, message) {
        let touched = false;
        for (const id of this.idsOfMessage(messageId)) {
            const s = this.stickers.get(id);
            if (!message.content?.trim()) continue;
            // only a link (Reel) or emojis left → keep the name it has
            const text = parseReply(message.content).text;
            if (text) s.baseName = text.slice(0, 60);
            s.baseTags = parseReply(message.content).tags ?? s.baseTags ?? [];
            touched = this.recomputeName(s) || touched;
        }
        if (touched) this.changed();
    }

    /**
     * Antwort auf ein Sticker-Bild = neuer Name. Jede Antwort wird gemerkt;
     * es gilt die neueste. Wird sie gelöscht, gilt wieder die davor (oder der Grundname).
     * @returns true, wenn die Antwort zu einem Sticker gehört
     */
    nameByReply(targetMessageId, reply) {
        const ids = this.idsOfMessage(targetMessageId);
        if (!ids.length) return false;
        // "sleepy cat #cats #funny" → name + categories; "#cats" alone only sets categories; "#-" clears them
        const { text, tags } = parseReply(reply.content);
        let touched = false;
        for (const id of ids) {
            const s = this.stickers.get(id);
            s.names = (s.names ?? []).filter(n => n.id !== reply.id);
            if (text || tags) {
                const entry = { id: reply.id, at: reply.createdTimestamp };
                if (text) entry.text = text.slice(0, 60);
                if (tags) entry.tags = tags;
                s.names.push(entry);
            }
            touched = this.recomputeName(s) || touched;
        }
        if (touched) this.changed();
        return true;
    }

    /** Antwort gelöscht → ihren Namen zurücknehmen */
    dropReply(replyId) {
        let touched = false;
        for (const s of this.stickers.values()) {
            if (!s.names?.some(n => n.id === replyId)) continue;
            s.names = s.names.filter(n => n.id !== replyId);
            this.recomputeName(s);
            touched = true;
        }
        if (touched) this.changed();
    }

    /** Beim Abgleich: Namen aus Antworten entfernen, die es nicht mehr gibt */
    pruneReplies(existingIds) {
        let touched = false;
        for (const s of this.stickers.values()) {
            if (!s.names?.length) continue;
            const kept = s.names.filter(n => existingIds.has(n.id));
            if (kept.length === s.names.length) continue;
            s.names = kept;
            this.recomputeName(s);
            touched = true;
        }
        if (touched) this.changed();
    }

    /** Name = newest reply with text, categories = newest reply with #tags (else from the original post) */
    recomputeName(s) {
        s.baseName ??= s.name;
        const newest = key => (s.names ?? []).filter(n => n[key] !== undefined).reduce((a, b) => (!a || b.at >= a.at ? b : a), null);
        const name = newest("text")?.text ?? s.baseName;
        const tags = newest("tags")?.tags ?? s.baseTags ?? [];
        if (s.name === name && JSON.stringify(s.tags ?? []) === JSON.stringify(tags)) return false;
        s.name = name;
        s.tags = tags;
        return true;
    }

    /** Ein Plugin-Nutzer hat den Sticker gesendet → für „Beliebt“ mitzählen */
    use(id) {
        const s = this.stickers.get(id);
        if (!s) return false;
        s.uses = (s.uses ?? 0) + 1;
        this.changed();
        return true;
    }

    async remove(id) {
        const s = this.stickers.get(id);
        if (!s) return;
        this.stickers.delete(id);
        for (const [d, to] of Object.entries(this.dupes)) if (to === id || d === id) delete this.dupes[d];
        await rm(path.join(this.filesDir, s.file), { force: true });
        if (s.sendFile) await rm(path.join(this.filesDir, s.sendFile), { force: true });
        this.changed();
    }

    changed() {
        this.version = Date.now();
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.save().catch(e => console.error("Speichern:", e)), 500);
    }

    async save() {
        const tmp = this.jsonPath + ".tmp";
        await writeFile(tmp, JSON.stringify(this.list(), null, 1));
        await rename(tmp, this.jsonPath);
    }
}

/** Text ohne Custom-Emojis, Erwähnungen und Links */
export function cleanText(content) {
    return (content ?? "").replace(/<a?:\w+:\d+>|<@[!&]?\d+>|<#\d+>|https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
}

const TAG_RE = /(^|\s)#([\p{L}\p{N}_-]{1,24})(?=\s|$)/gu;

/** Splits "sleepy cat #cats #funny" into text and categories (lowercase, max. 8). "#-" = no categories. */
export function parseReply(content) {
    const raw = cleanText(content);
    // "#1" is no category – a category needs a letter ("#-" is the special "none")
    const found = [...raw.matchAll(TAG_RE)].map(m => m[2].toLowerCase()).filter(t => t === "-" || /\p{L}/u.test(t));
    const text = raw.replace(TAG_RE, " ").replace(/\s+/g, " ").trim();
    if (!found.length) return { text, tags: undefined };
    const tags = found.includes("-") ? [] : [...new Set(found)].slice(0, 8);
    return { text, tags };
}

function stickerName(message, attachment) {
    const text = parseReply(message.content).text;
    if (text) return text.slice(0, 60);
    return (attachment.name ?? "Sticker").replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").slice(0, 60);
}
