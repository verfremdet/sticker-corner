/*
 * Geheimchat – Ende-zu-Ende verschlüsselt zwischen Sticker-Corner-Nutzern (DMs und Gruppen-DMs)
 *
 * Ablauf:
 *  - Jedes Gerät hat ein eigenes Schlüsselpaar (secretCrypto.ts). Der private Schlüssel liegt nicht exportierbar
 *    in Discords IndexedDB (DataStore) und verlässt das Gerät nie.
 *  - Schlüssel-Nachricht: Wer den Geheimchat einschaltet, postet einmal je Chat und Gerät seinen öffentlichen
 *    Schlüssel („sck1 …“ im Spoiler). Discord sagt, wer die Nachricht geschrieben hat – so gehört der Schlüssel
 *    sicher zu diesem Konto (Vertrauen beim ersten Sehen; Sicherheitsnummern zum Vergleichen per Rechtsklick).
 *  - Senden: Ist der Geheimchat im Chat an, wird der Text vor dem Senden verschlüsselt („🔒sc1.…“), für alle Geräte
 *    aller Teilnehmer inkl. der eigenen. Fehlt ein Schlüssel oder geht etwas schief, wird NICHT gesendet (der Text
 *    bleibt im Eingabefeld) – nie still im Klartext.
 *  - Empfangen: Ein Flux-Interceptor ersetzt das Chiffrat in Discords Nachrichtendaten durch den Klartext, bevor die
 *    Stores es sehen. Beim Laden des Verlaufs wird die Ladung kurz angehalten, bis alles entschlüsselt ist (kein
 *    Zeichensalat-Flackern, Antwort-Vorschauen stimmen). Lokale Vorschauen (optimistic) behalten das Chiffrat:
 *    „Erneut senden“ einer fehlgeschlagenen Nachricht schickt so nie Klartext.
 *  - Bearbeiten: Eine verschlüsselte Nachricht bleibt beim Bearbeiten verschlüsselt (auch wenn der Modus aus ist).
 *  - Anhänge: Im Geheimchat werden Dateien vor dem Hochladen verschlüsselt („secret-….sc1“) und beim Empfänger
 *    entschlüsselt angezeigt.
 * Klartext liegt nur im Arbeitsspeicher (Zwischenspeicher je Sitzung), nie auf der Platte.
 */

import * as DataStore from "@api/DataStore";
import { updateMessage } from "@api/MessageUpdater";
import { ChannelStore, FluxDispatcher, MessageStore, RestAPI, SelectedChannelStore, UploadAttachmentStore, UploadHandler, UserStore } from "@webpack/common";

import { lang } from "./i18n";
import { notice } from "./notice";
import * as C from "./secretCrypto";

const KEY_ID = "StickerCorner_secretIdentity";
const KEY_PEERS = "StickerCorner_secretPeers";
const KEY_MODES = "StickerCorner_secretModes";
const KEY_ANN = "StickerCorner_secretAnnounced";
/** so viele Geräte je Person werden mitverschlüsselt (die zuletzt angekündigten) */
export const MAX_PER_USER = 4;
const MAX_FILE = 100 * 1024 * 1024;
const DISCORD_EPOCH = 1420070400000;

/** ts: zuletzt angekündigt (Reihenfolge der Geräte), first: zuerst angekündigt (wem der Schlüssel gehört) */
export interface Dev { pub: string; id: string; ts: number; first: number; platform: number; }
export interface Raw {
    id: string;
    channel_id?: string;
    author?: { id: string; bot?: boolean; username?: string; global_name?: string | null; };
    content?: string;
    type?: number;
    referenced_message?: Raw | null;
    attachments?: { id: string; filename: string; url: string; size?: number; }[];
}
export type FailCode = C.SecretErrorCode | "load" | "noKey";
export interface MsgState { st: "pending" | "ok" | "fail"; code?: FailCode; }
export interface FileState { st: "pending" | "ok" | "fail"; code?: FailCode; url?: string; name?: string; type?: string; size?: number; }

const de = () => lang() === "de";
export const TXT = {
    name: () => de() ? "Geheimchat" : "Secret chat",
    tipOff: () => de() ? "Geheimchat einschalten (Ende-zu-Ende verschlüsselt) · Rechtsklick: Sicherheitsnummern" : "Turn on secret chat (end-to-end encrypted) · Right-click: safety numbers",
    tipOn: () => de() ? "Geheimchat an · Klick: aus · Rechtsklick: Sicherheitsnummern" : "Secret chat on · Click: off · Right-click: safety numbers",
    onTitle: () => de() ? "Geheimchat an" : "Secret chat on",
    onText: () => de() ? "Nachrichten und Anhänge in diesem Chat sind jetzt Ende-zu-Ende verschlüsselt. Ohne Sticker Corner sieht man nur Zeichensalat." : "Messages and attachments in this chat are now end-to-end encrypted. Without Sticker Corner people only see gibberish.",
    offTitle: () => de() ? "Geheimchat aus" : "Secret chat off",
    offText: () => de() ? "Neue Nachrichten in diesem Chat gehen wieder offen raus." : "New messages in this chat are sent in the open again.",
    waitTitle: (who: string) => de() ? "Geheimchat wartet auf " + who : "Secret chat is waiting for " + who,
    waitText: (who: string) => de()
        ? "Dein Schlüssel steht jetzt im Chat. Sobald " + who + " mit Sticker Corner annimmt, ist der Chat verschlüsselt. Bis dahin wird hier nichts gesendet."
        : "Your key is now in the chat. As soon as " + who + " accepts with Sticker Corner, the chat is encrypted. Until then nothing is sent here.",
    readyTitle: () => de() ? "Geheimchat steht" : "Secret chat is ready",
    readyText: (who: string) => de() ? who + " hat angenommen. Ab jetzt ist hier alles Ende-zu-Ende verschlüsselt." : who + " accepted. From now on everything here is end-to-end encrypted.",
    inviteTitle: (who: string) => de() ? who + " möchte verschlüsselt schreiben" : who + " wants to write encrypted",
    inviteText: () => de() ? "Mit „Annehmen“ sind Nachrichten in diesem Chat Ende-zu-Ende verschlüsselt. Dein Schlüssel wird dafür einmal in den Chat gestellt." : "With “Accept” messages in this chat are end-to-end encrypted. Your key is posted to the chat once for that.",
    accept: () => de() ? "Annehmen" : "Accept",
    newDeviceTitle: (who: string) => de() ? "Neues Gerät von " + who : "New device from " + who,
    newDeviceText: () => de() ? "Ab jetzt wird auch für dieses Gerät verschlüsselt. Wer sichergehen will, vergleicht die Sicherheitsnummern (Rechtsklick auf das Schloss)." : "Messages are now also encrypted for this device. To be sure, compare the safety numbers (right-click the lock).",
    notSentTitle: () => de() ? "Nicht gesendet" : "Not sent",
    missingText: (who: string) => de() ? "Der Geheimchat wartet noch auf den Schlüssel von " + who + ". Dein Text bleibt im Eingabefeld." : "The secret chat is still waiting for " + who + "'s key. Your text stays in the message box.",
    turnOff: () => de() ? "Geheimchat ausschalten" : "Turn off secret chat",
    tooLong: (n: number) => de() ? "Verschlüsselt wäre die Nachricht zu lang für Discord. Kürze sie um etwa " + n + " Zeichen oder teile sie auf." : "Encrypted, the message would be too long for Discord. Shorten it by about " + n + " characters or split it.",
    tooManyDevices: () => de() ? "Zu viele Geräte in diesem Chat für eine verschlüsselte Nachricht." : "Too many devices in this chat for one encrypted message.",
    failed: () => de() ? "Verschlüsseln ging nicht. Details stehen in der Konsole (Strg+Umschalt+I). Dein Text bleibt im Eingabefeld." : "Encryption failed. Details are in the console (Ctrl+Shift+I). Your text stays in the message box.",
    plainUpload: () => de() ? "Ein Anhang im Eingabefeld ist nicht verschlüsselt (er war schon vor dem Geheimchat drin). Entferne ihn und füg ihn neu ein – dann wird er verschlüsselt." : "An attachment in the message box isn't encrypted (it was added before the secret chat). Remove it and add it again – then it gets encrypted.",
    fileTitle: () => de() ? "Anhang nicht verschlüsselt" : "Attachment not encrypted",
    fileTooBig: () => de() ? "Verschlüsseln geht bis 100 MB je Datei." : "Encryption works up to 100 MB per file.",
    announceFailed: () => de() ? "Dein Schlüssel ließ sich nicht in den Chat stellen. Versuch es gleich nochmal." : "Couldn't post your key to the chat. Try again in a moment.",
    announce: (pk: string) => (de()
        ? "🔑 Geheimchat: Ich möchte hier Ende-zu-Ende verschlüsselt schreiben. Mit Sticker Corner (Vencord-Plugin) siehst du die Nachrichten im Klartext. "
        : "🔑 Secret chat: I'd like to write end-to-end encrypted here. With Sticker Corner (Vencord plugin) you see the messages as plain text. ") + "||" + pk + "||",
};

// ---------- Zustand ----------
let identityP: Promise<C.Identity> | null = null;
let myPub: Uint8Array | null = null;
let myDevId = "";
let peers: Record<string, Dev[]> = {};
let modes: Record<string, number> = {};
let announced: Record<string, string> = {};
let loadP: Promise<void> | null = null;
let active = false;

/** Klartext je (Kanal|Autor|Chiffrat) – nur im Arbeitsspeicher */
const cache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();
/** Nachrichten-ID → Zustand der Entschlüsselung (nur verschlüsselte Nachrichten) */
const states = new Map<string, MsgState>();
/** warten auf den Schlüssel ihres Absenders: Nachrichten-ID → Daten */
const waiting = new Map<string, { channelId: string; authorId: string; content: string; }>();
const files = new Map<string, FileState>();
const held = new WeakSet<object>();
const searched = new Map<string, number>();
const listeners = new Set<() => void>();

export function subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }
function emit() { for (const f of listeners) try { f(); } catch (e) { console.error("[StickerCorner] Geheimchat:", e); } }

const ckey = (channelId: string, authorId: string, content: string) => channelId + "|" + authorId + "|" + content;
const meId = (): string | undefined => UserStore.getCurrentUser()?.id;
const snowTs = (id: string) => { try { return Number(BigInt(id) >> 22n) + DISCORD_EPOCH; } catch { return 0; } };

export function load(): Promise<void> {
    loadP ??= (async () => {
        const [p, m, a] = await Promise.all([DataStore.get(KEY_PEERS), DataStore.get(KEY_MODES), DataStore.get(KEY_ANN)]);
        peers = { ...(p ?? {}), ...peers };
        modes = { ...(m ?? {}), ...modes };
        announced = { ...(a ?? {}), ...announced };
    })().catch(e => { console.error("[StickerCorner] Geheimchat laden:", e); });
    return loadP;
}

export function getIdentity(): Promise<C.Identity> {
    if (!identityP) {
        identityP = (async () => {
            let id = await DataStore.get(KEY_ID) as C.Identity | undefined;
            if (!id?.priv || !(id.pub instanceof Uint8Array) || id.pub.length !== 65) {
                id = await C.generateIdentity();
                await DataStore.set(KEY_ID, id);
            }
            myPub = id.pub;
            myDevId = await C.deviceId(id.pub);
            return id;
        })();
        identityP.catch(e => { identityP = null; console.error("[StickerCorner] Geheimchat-Schlüssel:", e); });
    }
    return identityP;
}

export const isSecretChannel = (ch: any) => !!ch && (ch.type === 1 || ch.type === 3);
export const isOn = (channelId: string | undefined) => !!channelId && !!modes[channelId];
const others = (ch: any): string[] => (ch?.recipients ?? []).filter((id: string) => id && id !== meId());
export const devicesOf = (userId: string): Dev[] => peers[userId] ?? [];
export const myDevice = () => (myPub ? { pub: C.b64u(myPub), id: myDevId } : null);

export function userName(id: string) {
    const u: any = UserStore.getUser(id);
    return u?.globalName || u?.global_name || u?.username || id;
}
const names = (ids: string[]) => ids.map(userName).join(", ");

/** Teilnehmer ohne bekannten Schlüssel */
export function missingUsers(ch: any): string[] {
    return others(ch).filter(id => !devicesOf(id).length);
}

/** alle öffentlichen Schlüssel, für die eine Nachricht in diesem Chat verschlüsselt wird */
function recipientPubs(ch: any, me: C.Identity): Uint8Array[] {
    const out = [me.pub];
    const self = meId();
    for (const id of [self!, ...others(ch)]) for (const d of devicesOf(id)) out.push(C.unb64u(d.pub));
    return out;
}

/** bekannte Schlüssel des Absenders (bei eigenen Nachrichten inkl. dieses Geräts) */
async function senderPubs(authorId: string): Promise<Uint8Array[]> {
    const out = devicesOf(authorId).map(d => C.unb64u(d.pub));
    if (authorId === meId()) out.push((await getIdentity()).pub);
    return out;
}

const timers: Record<string, ReturnType<typeof setTimeout>> = {};
function saveSoon(key: string, value: () => unknown) {
    clearTimeout(timers[key]);
    timers[key] = setTimeout(() => { DataStore.set(key, value()).catch(e => console.error("[StickerCorner] Geheimchat speichern:", e)); }, 300);
}
const savePeers = () => saveSoon(KEY_PEERS, () => peers);
const saveModes = () => saveSoon(KEY_MODES, () => modes);
const saveAnn = () => saveSoon(KEY_ANN, () => announced);

// ---------- Schlüssel lernen ----------
/** liest eine Schlüssel-Nachricht; true, wenn ein neues Gerät dazukam. live: gerade gepostet → Hinweis zeigen */
export async function learn(msg: Raw, live = false): Promise<boolean> {
    const a = C.parseAnnouncement(msg.content ?? "");
    const author = msg.author?.id;
    if (!a || !author || msg.author?.bot) return false;
    if (msg.type != null && msg.type !== 0 && msg.type !== 19) return false;
    await load();
    await getIdentity();
    const self = meId();
    const id = await C.deviceId(a.pub);
    if (id === myDevId) {
        // eigener Schlüssel dieses Geräts: merken, dass er in diesem Chat steht (nur wenn wirklich von mir gepostet)
        if (author === self && msg.channel_id && !announced[msg.channel_id]) { announced[msg.channel_id] = msg.id; saveAnn(); emit(); }
        return false;
    }
    try { await C.importPub(a.pub); } catch { return false; }
    const ts = snowTs(msg.id);
    // Ein Schlüssel gehört genau einer Person: der, die ihn zuerst gepostet hat. Eine spätere Kopie unter anderem
    // Namen wird ignoriert – auch wenn der Verlauf von neu nach alt geladen wird und die Kopie zuerst ankommt.
    for (const [uid, list] of Object.entries(peers)) {
        if (uid === author) continue;
        const other = list.find(d => d.id === id);
        if (!other) continue;
        if ((other.first ?? other.ts) <= ts) return false;
        peers[uid] = list.filter(d => d.id !== id);
    }
    const list = [...devicesOf(author)];
    const had = list.length;
    const ex = list.find(d => d.id === id);
    if (ex) { if (ts > ex.ts) ex.ts = ts; ex.first = Math.min(ex.first ?? ex.ts, ts); } else list.push({ pub: C.b64u(a.pub), id, ts, first: ts, platform: a.platform });
    list.sort((x, y) => y.ts - x.ts);
    peers[author] = list.slice(0, MAX_PER_USER);
    const added = !ex && peers[author].some(d => d.id === id);
    savePeers();
    if (added) { emit(); retryWaiting(author); }
    if (live && author !== self && msg.channel_id) onLiveKey(msg.channel_id, author, added, had > 0);
    return added;
}

/** Hinweis zu einer gerade geposteten Schlüssel-Nachricht eines anderen */
function onLiveKey(channelId: string, author: string, added: boolean, hadDevices: boolean) {
    const ch = ChannelStore.getChannel(channelId);
    if (!isSecretChannel(ch)) return;
    const who = userName(author);
    if (isOn(channelId)) {
        if (!added) return;
        if (hadDevices) notice(TXT.newDeviceTitle(who), TXT.newDeviceText(), "info", { ms: 12000 });
        else if (!missingUsers(ch).length) notice(TXT.readyTitle(), TXT.readyText(who), "ok", { ms: 8000 });
    } else {
        // Einladung – auch wenn das Gerät schon aus einem anderen Chat bekannt ist
        notice(TXT.inviteTitle(who), TXT.inviteText(), "info", { action: { label: TXT.accept(), run: () => { void turnOn(ch); } } });
    }
}

/** sucht ältere Schlüssel-Nachrichten im Chat über Discords Suche (höchstens alle 10 min je Chat) */
export async function searchKeys(channelId: string) {
    const last = searched.get(channelId) ?? 0;
    if (Date.now() - last < 10 * 60 * 1000) return;
    searched.set(channelId, Date.now());
    try {
        const res: any = await RestAPI.get({ url: "/channels/" + channelId + "/messages/search", query: { content: "sck1" } });
        const hits: Raw[] = (res?.body?.messages ?? []).flat();
        for (const m of hits) await learn({ ...m, channel_id: m.channel_id ?? channelId });
    } catch (e) { console.warn("[StickerCorner] Geheimchat-Suche:", e); }
}

// ---------- Entschlüsseln ----------
async function decryptOne(channelId: string, authorId: string, content: string): Promise<string> {
    const k = ckey(channelId, authorId, content);
    const hit = cache.get(k);
    if (hit != null) return hit;
    let p = inflight.get(k);
    if (!p) {
        p = (async () => {
            const me = await getIdentity();
            const pt = await C.decryptText(content, { channelId, authorId }, me, await senderPubs(authorId));
            cache.set(k, pt);
            return pt;
        })();
        inflight.set(k, p);
        p.finally(() => inflight.delete(k)).catch(() => { });
    }
    return p;
}

const isCipher = (m: Raw | null | undefined): m is Raw & { content: string; } => typeof m?.content === "string" && C.CIPHER_RE.test(m.content);
function authorOf(m: Raw, channelId: string): string | undefined {
    return m.author?.id ?? (MessageStore.getMessage(channelId, m.id) as any)?.author?.id;
}

/** ersetzt das Chiffrat sofort, wenn der Klartext schon bekannt ist; sonst false */
function applySync(m: Raw, channelId: string): boolean {
    if (!isCipher(m)) return false;
    const author = authorOf(m, channelId);
    const pt = author ? cache.get(ckey(channelId, author, m.content)) : undefined;
    if (pt == null) { if (!states.has(m.id)) states.set(m.id, { st: "pending" }); return false; }
    m.content = pt;
    states.set(m.id, { st: "ok" });
    return true;
}

/** entschlüsselt im Hintergrund; danach Klartext in Discords Nachricht (wenn sie noch das Chiffrat hat) */
function decryptLater(m: Raw, channelId: string, update: boolean): Promise<void> {
    if (!isCipher(m)) return Promise.resolve();
    const content = m.content, id = m.id;
    const author = authorOf(m, channelId);
    if (!author) { states.set(id, { st: "fail", code: "unknownSender" }); return Promise.resolve(); }
    if (states.get(id)?.st !== "ok") states.set(id, { st: "pending" });
    return decryptOne(channelId, author, content).then(pt => {
        states.set(id, { st: "ok" });
        waiting.delete(id);
        if (update && (MessageStore.getMessage(channelId, id) as any)?.content === content) updateMessage(channelId, id, { content: pt } as any);
        emit();
    }, e => {
        const code: FailCode = e instanceof C.SecretError ? e.code : "corrupt";
        states.set(id, { st: "fail", code });
        if (code === "unknownSender") { waiting.set(id, { channelId, authorId: author, content }); void searchKeys(channelId); }
        if (!(e instanceof C.SecretError)) console.error("[StickerCorner] Geheimchat entschlüsseln:", e);
        emit();
    });
}

function retryWaiting(authorId: string) {
    for (const [id, w] of [...waiting]) {
        if (w.authorId !== authorId) continue;
        waiting.delete(id);
        void decryptLater({ id, content: w.content, author: { id: w.authorId } }, w.channelId, true);
    }
}

function handleOne(m: Raw | null | undefined, channelId: string, live: boolean) {
    if (!m || typeof m.content !== "string") return;
    if (C.ANNOUNCE_RE.test(m.content)) void learn({ ...m, channel_id: m.channel_id ?? channelId }, live && Date.now() - snowTs(m.id) < 10 * 60 * 1000);
    if (isCipher(m) && !applySync(m, channelId)) void decryptLater(m, channelId, true);
}

/** Discord-Flux-Interceptor: true hält die Aktion an (wird nach dem Entschlüsseln neu geschickt) */
export function intercept(action: any): boolean {
    if (!active || !action) return false;
    try {
        switch (action.type) {
            case "MESSAGE_CREATE":
            case "MESSAGE_UPDATE": {
                const m: Raw | undefined = action.message;
                // lokale Vorschau beim Senden: Chiffrat bleibt stehen (Erneut-Senden schickt so nie Klartext)
                if (!m || action.optimistic || (m as any).state === "SENDING" || (m as any).state === "SEND_FAILED") break;
                const ch = action.channelId ?? m.channel_id;
                handleOne(m, ch, action.type === "MESSAGE_CREATE");
                handleOne(m.referenced_message, ch, false);
                break;
            }
            case "LOAD_MESSAGES_SUCCESS":
                return holdBatch(action);
        }
    } catch (e) {
        console.error("[StickerCorner] Geheimchat-Interceptor:", e);
    }
    return false;
}

function holdBatch(action: any): boolean {
    if (held.has(action)) return false;
    const channelId: string = action.channelId;
    const msgs: Raw[] = Array.isArray(action.messages) ? action.messages : [];
    const all: Raw[] = [];
    for (const m of msgs) { if (m) all.push(m); if (m?.referenced_message) all.push(m.referenced_message); }
    const anns = all.filter(m => typeof m.content === "string" && C.ANNOUNCE_RE.test(m.content));
    const todo = all.filter(m => isCipher(m) && !applySync(m, channelId));
    if (!anns.length && !todo.length) return false;
    if (!todo.length) { for (const a of anns) void learn({ ...a, channel_id: a.channel_id ?? channelId }); return false; }
    held.add(action);
    const work = (async () => {
        // älteste zuerst: so gewinnt beim Laden gleich der echte Besitzer eines Schlüssels
        for (const a of [...anns].sort((x, y) => snowTs(x.id) - snowTs(y.id))) await learn({ ...a, channel_id: a.channel_id ?? channelId });
        await Promise.allSettled(todo.map(m => decryptLater(m, channelId, false)));
    })();
    const limit = new Promise(r => setTimeout(r, 3000));
    Promise.race([work, limit]).catch(() => { }).finally(() => {
        for (const m of todo) applySync(m, channelId);
        // nicht rechtzeitig fertig → später direkt in Discords Nachricht nachtragen
        for (const m of todo) if (isCipher(m)) work.then(() => { const id = m.id; if (states.get(id)?.st === "ok") void decryptLater(m, channelId, true); });
        redispatch(action);
    });
    return true;
}

function redispatch(action: any, tries = 0) {
    try {
        if ((FluxDispatcher as any).isDispatching?.() && tries < 50) { setTimeout(() => redispatch(action, tries + 1), 10); return; }
        FluxDispatcher.dispatch(action);
    } catch (e) {
        console.error("[StickerCorner] Geheimchat: Verlauf weitergeben", e);
        if (tries < 50) setTimeout(() => redispatch(action, tries + 1), 20);
    }
}

export const messageState = (id: string) => states.get(id);
/** Klartext für eine Nachricht, deren Inhalt noch das Chiffrat ist (lokale Vorschau, eigene Nachricht) */
export function plainFor(channelId: string, authorId: string, content: string) { return cache.get(ckey(channelId, authorId, content)); }

// ---------- Senden und Bearbeiten ----------
function limitFor(): number { return (UserStore.getCurrentUser() as any)?.premiumType === 2 ? 4000 : 2000; }

async function encryptFor(channelId: string, text: string): Promise<string | { error: string; missing?: string[]; }> {
    const ch = ChannelStore.getChannel(channelId);
    if (!isSecretChannel(ch)) return { error: TXT.failed() };
    await load();
    const missing = missingUsers(ch);
    if (missing.length) return { error: TXT.missingText(names(missing)), missing };
    const me = await getIdentity();
    const self = meId()!;
    let c: string;
    try { c = await C.encryptText(text, { channelId, authorId: self }, me, recipientPubs(ch, me)); } catch (e) {
        if (e instanceof C.SecretError && e.code === "tooMany") return { error: TXT.tooManyDevices() };
        console.error("[StickerCorner] Geheimchat verschlüsseln:", e);
        return { error: TXT.failed() };
    }
    if (c.length > limitFor()) return { error: TXT.tooLong(Math.ceil((c.length - limitFor()) * 0.75) + 1) };
    cache.set(ckey(channelId, self, c), text);
    return c;
}

function plainUploads(channelId: string): boolean | null {
    try {
        const ups: any[] = UploadAttachmentStore.getUploads(channelId, 0) ?? [];
        return ups.some(u => {
            const n = String(u?.filename ?? u?.item?.file?.name ?? u?.file?.name ?? "");
            return !n.toLowerCase().endsWith(C.FILE_EXT);
        });
    } catch { return null; }
}

/** Vencord onBeforeMessageSend: im Geheimchat verschlüsseln, sonst nichts tun. Fehler → nicht senden. */
export async function onSecretSend(channelId: string, msg: { content: string; }, _opts?: any, props?: { hasAttachments?: boolean; }) {
    if (!isOn(channelId)) return;
    try {
        if (props?.hasAttachments && plainUploads(channelId) !== false) {
            notice(TXT.notSentTitle(), TXT.plainUpload(), "error");
            return { cancel: true };
        }
        if (!msg.content.trim() || C.CIPHER_RE.test(msg.content)) return;
        const r = await encryptFor(channelId, msg.content);
        if (typeof r !== "string") {
            notice(TXT.notSentTitle(), r.error, "error", r.missing ? { action: { label: TXT.turnOff(), run: () => turnOff(channelId) } } : {});
            return { cancel: true };
        }
        msg.content = r;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat senden:", e);
        notice(TXT.notSentTitle(), TXT.failed(), "error");
        return { cancel: true };
    }
}

/** Vencord onBeforeMessageEdit: verschlüsselte Nachrichten bleiben verschlüsselt */
export async function onSecretEdit(channelId: string, messageId: string, msg: { content: string; }) {
    if (!states.has(messageId)) return;
    try {
        if (C.CIPHER_RE.test(msg.content)) return;
        const r = await encryptFor(channelId, msg.content);
        if (typeof r !== "string") { notice(TXT.notSentTitle(), r.error, "error"); return { cancel: true }; }
        msg.content = r;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat bearbeiten:", e);
        notice(TXT.notSentTitle(), TXT.failed(), "error");
        return { cancel: true };
    }
}

// ---------- Anhänge ----------
/** aus dem promptToUpload-Patch: im Geheimchat Dateien erst verschlüsseln. true = übernommen */
export function handleSecretUpload(list: File[], args: ArrayLike<any>): boolean {
    const ch = args[1];
    if (!ch?.id || !isOn(ch.id) || !list?.length) return false;
    if (list.every(f => f.name.toLowerCase().endsWith(C.FILE_EXT))) return false;
    void (async () => {
        try {
            await load();
            const missing = missingUsers(ch);
            if (missing.length) { notice(TXT.fileTitle(), TXT.missingText(names(missing)), "error"); return; }
            if (list.some(f => f.size > MAX_FILE)) { notice(TXT.fileTitle(), TXT.fileTooBig(), "error"); return; }
            const me = await getIdentity();
            const ctx = { channelId: ch.id, authorId: meId()! };
            const out: File[] = [];
            for (const f of list) {
                const bin = await C.encryptFile(new Uint8Array(await f.arrayBuffer()), { name: f.name, type: f.type }, ctx, me, recipientPubs(ch, me));
                const tag = [...globalThis.crypto.getRandomValues(new Uint8Array(3))].map(b => b.toString(16).padStart(2, "0")).join("");
                out.push(new File([bin as BlobPart], "secret-" + tag + C.FILE_EXT, { type: "application/octet-stream" }));
            }
            UploadHandler.promptToUpload(out, ch, args[2] ?? 0);
        } catch (e) {
            console.error("[StickerCorner] Geheimchat-Anhang:", e);
            notice(TXT.fileTitle(), TXT.failed(), "error");
        }
    })();
    return true;
}

export const isSecretFile = (a: { filename?: string; }) => !!a?.filename?.toLowerCase().endsWith(C.FILE_EXT);
export const fileState = (id: string) => files.get(id);

/** lädt und entschlüsselt einen verschlüsselten Anhang (einmal je Sitzung) */
export function loadFile(att: { id: string; url: string; size?: number; }, channelId: string, authorId: string) {
    if (files.has(att.id)) return;
    files.set(att.id, { st: "pending" });
    void (async () => {
        try {
            if ((att.size ?? 0) > MAX_FILE + 4096) throw new C.SecretError("format", "too big");
            let res: Response;
            try { res = await fetch(att.url); } catch { throw Object.assign(new Error("load"), { code: "load" }); }
            if (!res.ok) throw Object.assign(new Error("load"), { code: "load" });
            const me = await getIdentity();
            const f = await C.decryptFile(new Uint8Array(await res.arrayBuffer()), { channelId, authorId }, me, await senderPubs(authorId));
            // SVG/HTML nie als Bild oder Seite öffnen (könnte Skript enthalten) – nur als Download
            const safe = /^(image\/(png|jpe?g|gif|webp|avif|bmp)|video\/(mp4|webm|quicktime)|audio\/(mpeg|ogg|wav|webm|mp4))$/i.test(f.type) ? f.type : "application/octet-stream";
            const url = URL.createObjectURL(new Blob([f.data as BlobPart], { type: safe }));
            files.set(att.id, { st: "ok", url, name: f.name, type: safe, size: f.data.length });
        } catch (e: any) {
            const code: FailCode = e instanceof C.SecretError ? e.code : e?.code === "load" ? "load" : "corrupt";
            files.set(att.id, { st: "fail", code });
            if (code === "unknownSender") void searchKeys(channelId);
            if (!(e instanceof C.SecretError) && code !== "load") console.error("[StickerCorner] Geheimchat-Anhang öffnen:", e);
        }
        emit();
    })();
}

// ---------- Ein/Aus ----------
function platform(): C.Platform {
    const p = (navigator.platform || "").toLowerCase();
    return p.startsWith("win") ? 1 : p.includes("mac") ? 2 : p.includes("linux") ? 3 : 0;
}

/** stellt den Schlüssel dieses Geräts einmal in den Chat */
async function ensureAnnounced(channelId: string): Promise<boolean> {
    if (announced[channelId]) return true;
    const me = await getIdentity();
    try {
        const res: any = await RestAPI.post({
            url: "/channels/" + channelId + "/messages",
            body: { content: TXT.announce(C.encodeAnnouncement(me.pub, platform())), allowed_mentions: { parse: [] }, type: 0 },
        });
        announced[channelId] = res?.body?.id ?? "1";
        saveAnn();
        return true;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat-Schlüssel posten:", e);
        notice(TXT.name(), TXT.announceFailed(), "error");
        return false;
    }
}

export async function turnOn(ch: any) {
    if (!isSecretChannel(ch)) return;
    await load();
    modes[ch.id] = 1;
    saveModes();
    emit();
    if (!await ensureAnnounced(ch.id)) { delete modes[ch.id]; saveModes(); emit(); return; }
    let missing = missingUsers(ch);
    if (missing.length) { await searchKeys(ch.id); missing = missingUsers(ch); }
    if (missing.length) notice(TXT.waitTitle(names(missing)), TXT.waitText(names(missing)), "info", { ms: 15000 });
    else notice(TXT.onTitle(), TXT.onText(), "ok", { ms: 7000 });
    emit();
}

export function turnOff(channelId: string) {
    delete modes[channelId];
    saveModes();
    notice(TXT.offTitle(), TXT.offText(), "info", { ms: 5000 });
    emit();
}

/** Schlüssel dieses Geräts erneut in den Chat stellen (z. B. wenn der andere ihn verloren hat) */
export async function reannounce(channelId: string) {
    delete announced[channelId];
    await ensureAnnounced(channelId);
    emit();
}

// ---------- Start/Stop ----------
export function startSecret() {
    active = true;
    const fd: any = FluxDispatcher;
    const has = Array.isArray(fd._interceptors) ? fd._interceptors.includes(intercept) : (globalThis as any).__vcScSecretIc === intercept;
    if (!has && typeof fd.addInterceptor === "function") { fd.addInterceptor(intercept); (globalThis as any).__vcScSecretIc = intercept; }
    void load();
    void getIdentity();
    // schon geladene Nachrichten des offenen Chats (Plugin mitten in der Sitzung eingeschaltet)
    setTimeout(() => {
        try {
            const chId = SelectedChannelStore.getChannelId();
            const arr: any[] = chId ? (MessageStore.getMessages(chId) as any)?._array ?? [] : [];
            for (const m of arr) handleOne({ id: m.id, content: m.content, author: m.author, type: m.type, channel_id: chId }, chId, false);
        } catch (e) { console.error("[StickerCorner] Geheimchat-Start:", e); }
    }, 0);
}

export function stopSecret() {
    active = false;
    const fd: any = FluxDispatcher;
    const i = Array.isArray(fd._interceptors) ? fd._interceptors.indexOf(intercept) : -1;
    if (i >= 0) fd._interceptors.splice(i, 1);
    for (const f of files.values()) if (f.url) URL.revokeObjectURL(f.url);
    files.clear();
}

/** nur für Tests */
export const _test = { cache, states, files, waiting, get peers() { return peers; }, get modes() { return modes; }, get announced() { return announced; }, reset() { identityP = null; loadP = null; peers = {}; modes = {}; announced = {}; cache.clear(); states.clear(); files.clear(); waiting.clear(); searched.clear(); } };
