// Sticker Corner – Instagram Reels as stickers.
// Someone posts a Reel link in the sticker channel → yt-dlp fetches the video, store.js turns it
// into a GIF (black bars cut off, at most 15 s, under 10 MB) and it becomes a sticker like any upload.
import { execFile as execFileCb } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const REEL_RE = /https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:[\w.]+\/)?(?:reels?|p|tv)\/([A-Za-z0-9_-]{5,40})/g;

/** Instagram links in a message (each shortcode once) */
export function reelLinks(content) {
    const seen = new Map();
    for (const m of String(content ?? "").matchAll(REEL_RE)) if (!seen.has(m[1])) seen.set(m[1], `https://www.instagram.com/reel/${m[1]}/`);
    return [...seen.entries()].map(([code, url]) => ({ code, url }));
}

/** Sticker id for the n-th Reel of a message: digits only (the file server only serves digit names) */
export const reelId = (messageId, n) => n === 0 ? String(messageId) : `${messageId}${n}`;

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** yt-dlp: YTDLP in .env, else bin/yt-dlp next to src/, else from PATH */
function ytdlp() {
    if (process.env.YTDLP) return process.env.YTDLP;
    const local = path.resolve(HERE, "..", "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
    return existsSync(local) ? local : "yt-dlp";
}

/** Caption → short name: no hashtags, mentions, links or emojis, at most 5 words */
function nameFrom(text) {
    const words = String(text ?? "")
        .replace(/https?:\/\/\S+|[#@][\p{L}\p{N}_.]+/gu, " ")
        .split(/\s+/)
        .map(w => w.replace(/[^\p{L}\p{N}'!?-]/gu, ""))
        .filter(w => /\p{L}/u.test(w));
    return words.slice(0, 5).join(" ").slice(0, 40);
}

let busy = Promise.resolve();

/**
 * Downloads the video of a Reel (one at a time).
 * @returns {Promise<{ buf: Buffer, ext: string, name: string }>}
 */
export function fetchReel(url) {
    const run = busy.then(() => download(url).catch(async e => {
        // Instagram often blocks server IPs without a login → ask public embed helpers for the MP4 instead
        const code = /\/(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/.exec(url)?.[1];
        const alt = code && await viaMirror(code).catch(() => null);
        if (!alt) throw e;
        console.log(`Reel ${code}: über ${alt.via} (${e.message.slice(0, 80)})`);
        return alt;
    }));
    busy = run.catch(() => {});
    return run;
}

/**
 * Embed helpers that answer a link preview bot with the MP4 (no login, no account).
 * Some send the file directly, others a page whose og:video points to it.
 * For some posts a helper only has the cover picture (JPEG) – then the next one is asked.
 */
const MIRRORS = [
    code => `https://kkinstagram.com/reel/${code}/`,
    code => `https://www.zzinstagram.com/reel/${code}/`,
    code => `https://www.uuinstagram.com/reel/${code}/`,
];
const MAX_VIDEO = 100 * 1024 * 1024;
const BOT_UA = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";

const get = url => fetch(url, { headers: { "User-Agent": BOT_UA }, redirect: "follow", signal: AbortSignal.timeout(60_000) });

/** the response is a video → { buf, ext }, else null */
async function asVideo(res) {
    const type = (res.headers.get("content-type") ?? "").split(";")[0];
    if (!res.ok || !type.startsWith("video/")) return null;
    if (Number(res.headers.get("content-length") ?? 0) > MAX_VIDEO) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000 || buf.length > MAX_VIDEO) return null;
    return { buf, ext: type.includes("webm") ? "webm" : type.includes("quicktime") ? "mov" : "mp4" };
}

async function viaMirror(code) {
    for (const make of MIRRORS) {
        const url = make(code);
        try {
            const res = await get(url);
            let video = await asVideo(res.clone());
            if (!video && (res.headers.get("content-type") ?? "").includes("html")) {
                const html = await res.text();
                const og = /property="og:video(?::secure_url)?"\s+content="([^"]+)"/.exec(html)?.[1]
                    ?? /content="([^"]+)"\s+property="og:video/.exec(html)?.[1];
                if (og) video = await asVideo(await get(new URL(og.replace(/&amp;/g, "&"), res.url).href));
            }
            if (video) return { ...video, name: "reel", via: new URL(url).hostname };
        } catch { /* next helper */ }
    }
    return null;
}

async function download(url) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "reel-"));
    try {
        const args = [
            "--no-playlist", "--no-progress", "--no-warnings",
            // best picture up to 1080p, video only is fine (a GIF has no sound) – a low bitrate source shows as blocky GIF
            "-f", "bv*/b",
            "-S", "res:1080,br",
            "--max-filesize", "100M",
            "--print-to-file", "%(description)s", path.join(dir, "caption.txt"),
            "-o", path.join(dir, "video.%(ext)s"),
        ];
        // Instagram sometimes wants a login from server IPs: cookies.txt of a throwaway account helps
        if (process.env.YTDLP_COOKIES) args.push("--cookies", process.env.YTDLP_COOKIES);
        args.push(url);
        try {
            await execFile(ytdlp(), args, { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
        } catch (e) {
            const msg = String(e.stderr || e.message).split("\n").filter(Boolean).at(-1) ?? "";
            throw new Error(`yt-dlp: ${msg.slice(0, 200)}`);
        }
        const file = (await readdir(dir)).find(f => f.startsWith("video."));
        if (!file) throw new Error("yt-dlp: kein Video");
        const caption = await readFile(path.join(dir, "caption.txt"), "utf8").catch(() => "");
        return { buf: await readFile(path.join(dir, file)), ext: file.split(".").pop().toLowerCase(), name: nameFrom(caption) || "reel" };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}
