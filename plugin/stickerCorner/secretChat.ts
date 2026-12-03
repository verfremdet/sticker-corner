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
 *  - Riegel: Jeder Sendeweg (Eingabefeld, Sticker-Corner-Sticker, GIF-Links, Meme, Discords GIF-/Sticker-Auswahl,
 *    Sprachnachricht, andere Plugins) läuft im Geheimchat entweder verschlüsselt raus oder gar nicht. Dafür hüllt
 *    startSecret() MessageActions.sendMessage/sendStickers (verschlüsselt Text, sperrt Offenes) und als letztes Netz
 *    Discords HTTP-Weg (RestAPI.post/patch für /channels/<id>/messages und /attachments) ein.
 *  - Unbekannter Zustand (Einstellungen noch nicht geladen oder Laden gescheitert): erst laden; scheitert es, wird
 *    in DMs/Gruppen-DMs nichts gesendet (Hinweis mit „Erneut versuchen“) – nie still offen.
 *  - Schlüssel nur aus unbearbeiteten Nachrichten (MESSAGE_CREATE, Verlauf, Suche ohne edited_timestamp): Die Zeit
 *    einer Nachricht (Snowflake) ist die ihrer Erstellung – eine nachträglich bearbeitete Nachricht könnte sonst
 *    eine fremde Ankündigung „vordatieren“.
 * Klartext liegt nur im Arbeitsspeicher (Zwischenspeicher je Sitzung), nie auf der Platte.
 */

import * as DataStore from "@api/DataStore";
import { updateMessage } from "@api/MessageUpdater";
import { ChannelStore, FluxDispatcher, MessageActions, MessageStore, RestAPI, SelectedChannelStore, UploadAttachmentStore, UploadHandler, UserStore } from "@webpack/common";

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
    edited_timestamp?: string | null;
    referenced_message?: Raw | null;
    attachments?: { id: string; filename: string; url: string; size?: number; }[];
}
export type FailCode = C.SecretErrorCode | "load" | "noKey";
/** off: offen senden · on: verschlüsseln · unknown: Zustand nicht ladbar → in DMs nichts senden */
export type Mode = "off" | "on" | "unknown";
export interface MsgState { st: "pending" | "ok" | "fail"; code?: FailCode; }
export interface FileState { st: "pending" | "ok" | "fail"; code?: FailCode; url?: string; name?: string; type?: string; size?: number; }

const de = () => lang() === "de";
export const TXT = {
    name: () => de() ? "Geheimchat" : "Secret chat",
    tipOff: () => de() ? "Geheimchat einschalten (Ende-zu-Ende verschlüsselt) · Rechtsklick: Sicherheitsnummern" : "Turn on secret chat (end-to-end encrypted) · Right-click: safety numbers",
    tipOn: () => de() ? "Geheimchat an · Klick: aus · Rechtsklick: Sicherheitsnummern" : "Secret chat on · Click: off · Right-click: safety numbers",
    onTitle: () => de() ? "Geheimchat an" : "Secret chat on",
    onText: () => de() ? "Nachrichten, Anhänge und Sticker aus dem Sticker Corner sind in diesem Chat jetzt Ende-zu-Ende verschlüsselt. Was sich nicht verschlüsseln lässt (Discord-Sticker, Sprachnachrichten, Umfragen), wird hier nicht gesendet. Ohne Sticker Corner sieht man nur Zeichensalat." : "Messages, attachments and Sticker Corner stickers in this chat are now end-to-end encrypted. What can't be encrypted (Discord stickers, voice messages, polls) isn't sent here. Without Sticker Corner people only see gibberish.",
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
    unknownTitle: () => de() ? "Nicht gesendet – Geheimchat-Zustand unbekannt" : "Not sent – secret chat state unknown",
    unknownText: () => de()
        ? "Ob der Geheimchat hier an ist, ließ sich nicht laden (Discords Speicher antwortet nicht). Damit nichts offen rausgeht, wird in DMs gerade nichts gesendet. „Erneut versuchen“ lädt neu; hilft das nicht, Sticker Corner in den Plugin-Einstellungen aus- und wieder einschalten."
        : "Couldn't load whether the secret chat is on here (Discord's storage isn't answering). So nothing leaks in the open, nothing is sent in DMs right now. “Try again” reloads; if that doesn't help, turn Sticker Corner off and on in the plugin settings.",
    retry: () => de() ? "Erneut versuchen" : "Try again",
    noSticker: () => de() ? "Discord-Sticker lassen sich nicht verschlüsseln und gehen im Geheimchat nicht raus. Sticker aus dem Sticker Corner werden verschlüsselt gesendet." : "Discord stickers can't be encrypted and aren't sent in the secret chat. Sticker Corner stickers are sent encrypted.",
    noFile: () => de() ? "Ein Anhang war nicht verschlüsselt (z. B. eine Sprachnachricht) und ging deshalb im Geheimchat nicht raus." : "An attachment wasn't encrypted (e.g. a voice message), so it wasn't sent in the secret chat.",
    noOther: () => de() ? "Das lässt sich im Geheimchat nicht verschlüsseln (z. B. Umfrage oder Weiterleitung) und wurde deshalb nicht gesendet." : "This can't be encrypted in the secret chat (e.g. a poll or a forward), so it wasn't sent.",
    noText: () => de() ? "Eine Nachricht wäre an der Verschlüsselung vorbei offen rausgegangen und wurde deshalb nicht gesendet." : "A message would have bypassed encryption and gone out in the open, so it wasn't sent.",
    saveFailed: () => de() ? "Die Geheimchat-Einstellung ließ sich nicht speichern. Nach einem Neustart von Discord wäre der Geheimchat hier aus – bitte dann neu einschalten." : "Couldn't save the secret chat setting. After restarting Discord it would be off here – please turn it on again then.",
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
let loadP: Promise<boolean> | null = null;
/** Einstellungen (modes/peers/announced) aus dem DataStore geladen */
let loaded = false;
let loadFailed = false;
let active = false;
/** Inhalte, die das Plugin selbst gerade offen postet (nur die eigene Schlüssel-Nachricht) – der Riegel lässt sie durch */
const outgoing = new Set<string>();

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

/** lädt die Einstellungen; false = gescheitert (der nächste Aufruf versucht es neu). Nie still „aus“ annehmen. */
export function load(): Promise<boolean> {
    if (loaded) return Promise.resolve(true);
    loadP ??= (async () => {
        try {
            const [p, m, a] = await Promise.all([DataStore.get(KEY_PEERS), DataStore.get(KEY_MODES), DataStore.get(KEY_ANN)]);
            const learned = Object.keys(peers).length > 0, ann = Object.keys(announced).length > 0;
            peers = { ...(p ?? {}), ...peers };
            modes = { ...(m ?? {}), ...modes };
            announced = { ...(a ?? {}), ...announced };
            loaded = true;
            loadFailed = false;
            // vor dem Laden Gelerntes jetzt mit dem Gespeicherten zusammen sichern
            if (learned) savePeers();
            if (ann) saveAnn();
            emit();
            return true;
        } catch (e) {
            console.error("[StickerCorner] Geheimchat laden:", e);
            loadFailed = true;
            loadP = null;
            emit();
            return false;
        }
    })();
    return loadP;
}

/** ok: geladen · failed: Laden gescheitert (in DMs wird nichts gesendet) · pending: lädt noch */
export const loadState = (): "ok" | "failed" | "pending" => loaded ? "ok" : loadFailed ? "failed" : "pending";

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

/** Zustand sofort, wenn sicher bekannt; null = erst laden (modeOf) */
function modeNow(channelId: string | undefined): Mode | null {
    if (!channelId) return "off";
    const ch = ChannelStore.getChannel(channelId);
    if (ch && !isSecretChannel(ch)) return "off"; // Server-Kanäle: Geheimchat gibt es dort nicht
    if (!loaded) return null;
    return modes[channelId] ? "on" : "off";
}

/** Zustand eines Chats; wartet auf das Laden. unknown = Laden gescheitert → in DMs nichts senden */
export async function modeOf(channelId: string | undefined): Promise<Mode> {
    const now = modeNow(channelId);
    if (now) return now;
    return await load() ? (modes[channelId!] ? "on" : "off") : "unknown";
}
const others = (ch: any): string[] => (ch?.recipients ?? []).filter((id: string) => id && id !== meId());
export const devicesOf = (userId: string): Dev[] => peers[userId] ?? [];
/** alle Schlüssel einer Person vergessen (Neuanfang); danach werden sie aus dem Chat neu gelernt */
export function forgetUser(userId: string) {
    if (!peers[userId]) return;
    delete peers[userId];
    savePeers();
    searched.clear();
    emit();
}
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
    // vor dem Laden nie speichern – sonst überschreibt der Teilstand im Speicher das Gespeicherte
    if (!loaded) return;
    clearTimeout(timers[key]);
    timers[key] = setTimeout(() => { DataStore.set(key, value()).catch(e => console.error("[StickerCorner] Geheimchat speichern:", e)); }, 300);
}
const savePeers = () => saveSoon(KEY_PEERS, () => peers);
/** Modus sofort sichern (sicherheitsrelevant, nicht verzögert) */
async function saveModes(): Promise<boolean> {
    if (!loaded) return false;
    try { await DataStore.set(KEY_MODES, { ...modes }); return true; } catch (e) {
        console.error("[StickerCorner] Geheimchat speichern:", e);
        notice(TXT.name(), TXT.saveFailed(), "error");
        return false;
    }
}
const saveAnn = () => saveSoon(KEY_ANN, () => announced);

// ---------- Schlüssel lernen ----------
/** liest eine Schlüssel-Nachricht; true, wenn ein neues Gerät dazukam. live: gerade gepostet → Hinweis zeigen */
export async function learn(msg: Raw, live = false): Promise<boolean> {
    const a = C.parseAnnouncement(msg.content ?? "");
    const author = msg.author?.id;
    if (!a || !author || msg.author?.bot) return false;
    if (msg.type != null && msg.type !== 0 && msg.type !== 19) return false;
    // bearbeitete Nachricht: ihre ID (= Zeit) stammt von der Erstellung, der Inhalt kann später eingesetzt sein
    if (msg.edited_timestamp) return false;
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
    // Ein Schlüssel wird nie einer anderen Person weggenommen: Postet jemand eine Kopie fremder Schlüssel, steht der
    // Schlüssel zusätzlich bei ihm. Das schadet nicht – ohne den privaten Schlüssel kann er damit weder lesen noch
    // als jemand anderes schreiben (Kanal und Absender stecken in jeder Nachricht). Würde dagegen „wer zuerst kam“
    // entscheiden, könnte eine Kopie die echte Ankündigung dauerhaft aussperren.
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

/** kind: create = neu gepostet, load = aus dem Verlauf/Antwort-Vorschau, update = bearbeitet (nie Schlüssel lernen) */
function handleOne(m: Raw | null | undefined, channelId: string, kind: "create" | "load" | "update") {
    if (!m || typeof m.content !== "string") return;
    if (kind !== "update" && C.ANNOUNCE_RE.test(m.content)) void learn({ ...m, channel_id: m.channel_id ?? channelId }, kind === "create" && Date.now() - snowTs(m.id) < 10 * 60 * 1000);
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
                handleOne(m, ch, action.type === "MESSAGE_CREATE" ? "create" : "update");
                handleOne(m.referenced_message, ch, "load");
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
    if (!await load()) return { error: TXT.unknownText() };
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

/** gesperrter Versand: Hinweis (gleicher Text höchstens alle 2 s) */
type Block = "unknown" | "sticker" | "file" | "other" | "text";
let lastBlock = { text: "", at: 0 };
function blockNotice(kind: Block | string) {
    const text = kind === "unknown" ? TXT.unknownText() : kind === "sticker" ? TXT.noSticker() : kind === "file" ? TXT.noFile()
        : kind === "other" ? TXT.noOther() : kind === "text" ? TXT.noText() : kind;
    if (lastBlock.text === text && Date.now() - lastBlock.at < 2000) return;
    lastBlock = { text, at: Date.now() };
    if (kind === "unknown") notice(TXT.unknownTitle(), text, "error", { action: { label: TXT.retry(), run: () => { void load(); } } });
    else notice(TXT.notSentTitle(), text, "error");
}

/** Vencord onBeforeMessageSend: im Geheimchat verschlüsseln, sonst nichts tun. Fehler oder unbekannter Zustand → nicht senden. */
export async function onSecretSend(channelId: string, msg: { content: string; }, opts?: { stickerIds?: string[]; }, props?: { hasAttachments?: boolean; }) {
    try {
        const mode = await modeOf(channelId);
        if (mode === "off") return;
        if (mode === "unknown") { blockNotice("unknown"); return { cancel: true }; }
        if (opts?.stickerIds?.length) { blockNotice("sticker"); return { cancel: true }; }
        if (props?.hasAttachments && plainUploads(channelId) !== false) {
            notice(TXT.notSentTitle(), TXT.plainUpload(), "error");
            return { cancel: true };
        }
        if (!msg.content.trim() || C.CIPHER_RE.test(msg.content)) return;
        const r = await encryptFor(channelId, msg.content);
        if (typeof r !== "string") {
            notice(TXT.notSentTitle(), r.error, "error", r.missing ? { action: { label: TXT.turnOff(), run: () => { void turnOff(channelId); } } } : {});
            return { cancel: true };
        }
        msg.content = r;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat senden:", e);
        notice(TXT.notSentTitle(), TXT.failed(), "error");
        return { cancel: true };
    }
}

/** Vencord onBeforeMessageEdit: verschlüsselte Nachrichten bleiben verschlüsselt; im eingeschalteten Chat wird jede Änderung verschlüsselt */
export async function onSecretEdit(channelId: string, messageId: string, msg: { content: string; }) {
    try {
        const wasSecret = states.has(messageId);
        const mode = await modeOf(channelId);
        if (!wasSecret && mode === "off") return;
        if (!wasSecret && mode === "unknown") { blockNotice("unknown"); return { cancel: true }; }
        if (!msg.content.trim() || C.CIPHER_RE.test(msg.content)) return;
        const r = await encryptFor(channelId, msg.content);
        if (typeof r !== "string") { notice(TXT.notSentTitle(), r.error, "error"); return { cancel: true }; }
        msg.content = r;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat bearbeiten:", e);
        notice(TXT.notSentTitle(), TXT.failed(), "error");
        return { cancel: true };
    }
}

// ---------- Eigene Sendewege (Sticker Corner: Sticker, GIF-Links, Meme) ----------
/** plain: offen senden · secret: vorher verschlüsseln (sealText/sealFile) · block: nicht senden (Hinweis gezeigt) */
export async function secretMode(channelId: string): Promise<"plain" | "secret" | "block"> {
    const m = await modeOf(channelId);
    if (m === "unknown") { blockNotice("unknown"); return "block"; }
    return m === "on" ? "secret" : "plain";
}

/** Vorab-Hochladen (beim Überfahren) nur, wenn sicher offen gesendet werden darf */
export const mayPrepareUpload = (channelId: string) => modeNow(channelId) === "off";

/** Text für einen eigenen Sendeweg: offen, verschlüsselt oder null (nicht senden, Hinweis gezeigt) */
export async function sealText(channelId: string, text: string): Promise<string | null> {
    const m = await secretMode(channelId);
    if (m === "plain") return text;
    if (m === "block") return null;
    try {
        const r = await encryptFor(channelId, text);
        if (typeof r === "string") return r;
        notice(TXT.notSentTitle(), r.error, "error");
    } catch (e) {
        console.error("[StickerCorner] Geheimchat verschlüsseln:", e);
        notice(TXT.notSentTitle(), TXT.failed(), "error");
    }
    return null;
}

/** Datei für einen eigenen Sendeweg: unverändert, verschlüsselt (.sc1) oder null (nicht senden, Hinweis gezeigt) */
export async function sealFile(channelId: string, f: File): Promise<File | null> {
    const m = await secretMode(channelId);
    if (m === "plain") return f;
    if (m === "block") return null;
    return (await encryptFiles(ChannelStore.getChannel(channelId), [f]))?.[0] ?? null;
}

// ---------- Riegel: was am Plugin vorbei gesendet wird ----------
const isEncName = (n: unknown) => typeof n === "string" && n.toLowerCase().endsWith(C.FILE_EXT);
const uploadName = (u: any) => u?.filename ?? u?.item?.file?.name ?? u?.file?.name ?? u?.name;
const plainText = (c: unknown) => typeof c === "string" && !!c.trim() && !C.CIPHER_RE.test(c) && !outgoing.has(c);

/** MessageActions.sendMessage im Geheimchat: null = darf so raus, encrypt = Text verschlüsseln, sonst sperren */
export function sendArgsProblem(message: any, options: any): Exclude<Block, "unknown"> | "encrypt" | null {
    if (options?.stickerIds?.length || options?.stickers?.length) return "sticker";
    if (options?.poll) return "other";
    const ups = options?.attachmentsToUpload ?? options?.uploads;
    if (Array.isArray(ups) && ups.some(u => !isEncName(uploadName(u)))) return "file";
    return plainText(message?.content) ? "encrypt" : null;
}

/** Anfrage an Discords HTTP-Weg im Geheimchat: null = darf so raus */
export function bodyProblem(req: any, edit: boolean): Exclude<Block, "unknown"> | null {
    if (req == null || typeof req !== "object") return null;
    const body = req.body;
    if (req.fields || (typeof FormData !== "undefined" && body instanceof FormData) || typeof body === "string") return "other";
    if (Array.isArray(req.attachments) && req.attachments.some((a: any) => !isEncName(uploadName(a)))) return "file";
    if (!body || typeof body !== "object") return null;
    if (plainText(body.content)) return "text";
    if (Array.isArray(body.sticker_ids) && body.sticker_ids.length) return "sticker";
    if (body.poll || (Array.isArray(body.embeds) && body.embeds.length) || (Array.isArray(body.components) && body.components.length)) return "other";
    if (!edit && body.message_reference?.type === 1) return "other"; // Weiterleitung: Inhalt käme offen mit
    // beim Bearbeiten stehen bestehende Anhänge nur als {id} drin; neue haben uploaded_filename
    if (Array.isArray(body.attachments) && body.attachments.some((a: any) => (!edit || a?.uploaded_filename) && !isEncName(a?.filename))) return "file";
    return null;
}

const REST_RE = /\/channels\/([^/?#]+)\/(messages|attachments)(?:\/([^/?#]+))?\/?(?:[?#].*)?$/;
/** betrifft die Anfrage einen Chat-Inhalt? → Kanal und Prüfung */
export function restTarget(method: string, req: any): { channelId: string; problem: () => Exclude<Block, "unknown"> | null; } | null {
    const url = typeof req === "string" ? req : req?.url;
    if (typeof url !== "string") return null;
    const m = REST_RE.exec(url);
    if (!m) return null;
    const [, channelId, kind, mid] = m;
    if (kind === "attachments") {
        if (method !== "post" || mid) return null;
        return { channelId, problem: () => { const f = req?.body?.files; return Array.isArray(f) && f.some((x: any) => !isEncName(x?.filename)) ? "file" : null; } };
    }
    if (method === "post" && !mid) return { channelId, problem: () => bodyProblem(req, false) };
    if (method === "patch" && mid) return { channelId, problem: () => bodyProblem(req, true) };
    return null;
}

const blockedError = (kind: string) => Object.assign(new Error("[StickerCorner] Geheimchat: nicht verschlüsselt – nicht gesendet (" + kind + ")"), { status: 400, ok: false, secretChatBlocked: true, body: { code: 0, message: "secret chat: not encrypted" } });

const WRAP = Symbol.for("vc-sc-secret-wrap");
const LAZY = Symbol.for("vencord.lazy.get");
/** hinter Vencords Lazy-Proxy das echte Discord-Objekt (dort wird eingehüllt, so sehen es auch Discords eigene Aufrufe) */
function realOf(obj: any) {
    try { const f = obj?.[LAZY]; return (typeof f === "function" && f()) || obj; } catch { return obj; }
}
const unwrap = (f: any) => (typeof f === "function" && f[WRAP]) || f;
const wrapped: { obj: any; key: string; fn: any; orig: any; }[] = [];
function install(lazy: any, key: string, make: (orig: any) => any): boolean {
    try {
        const obj = realOf(lazy);
        const orig = unwrap(obj?.[key]);
        if (typeof orig !== "function") return false;
        const fn = make(orig);
        fn[WRAP] = orig;
        obj[key] = fn;
        if (obj[key] !== fn) throw new Error("nicht überschreibbar");
        wrapped.push({ obj, key, fn, orig });
        return true;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat-Riegel " + key + ":", e);
        return false;
    }
}
/** welche Riegel stehen (für Tests und die Konsole) */
export const guards: Record<string, boolean> = {};

function installGuards() {
    removeGuards();
    // 1) MessageActions: Text verschlüsseln (Discords GIF-Auswahl, andere Plugins), Offenes sperren
    guards.sendMessage = install(MessageActions, "sendMessage", orig => function (this: any, ...args: any[]) {
        const [channelId, message, , options] = args;
        const run = () => orig.apply(this, args);
        const now = modeNow(channelId);
        if (now === "off") return run();
        if (now === "on") {
            const p = sendArgsProblem(message, options);
            if (p === null) return run();
            if (p !== "encrypt") { blockNotice(p); return Promise.resolve(); }
        }
        return (async () => {
            const mode = await modeOf(channelId);
            if (mode === "off") return run();
            if (mode === "unknown") { blockNotice("unknown"); return; }
            const p = sendArgsProblem(message, options);
            if (p === null) return run();
            if (p !== "encrypt") { blockNotice(p); return; }
            const r = await encryptFor(channelId, message.content);
            if (typeof r !== "string") { notice(TXT.notSentTitle(), r.error, "error"); return; }
            args[1] = { ...message, content: r };
            return orig.apply(this, args);
        })().catch(e => { console.error("[StickerCorner] Geheimchat senden:", e); notice(TXT.notSentTitle(), TXT.failed(), "error"); });
    });
    guards.sendStickers = install(MessageActions, "sendStickers", orig => function (this: any, ...args: any[]) {
        const now = modeNow(args[0]);
        if (now === "off") return orig.apply(this, args);
        if (now === "on") { blockNotice("sticker"); return Promise.resolve(); }
        return modeOf(args[0]).then(m => {
            if (m === "off") return orig.apply(this, args);
            blockNotice(m === "unknown" ? "unknown" : "sticker");
        });
    });
    // 2) letztes Netz: Discords HTTP-Weg – nichts Offenes an /channels/<DM>/messages oder /attachments
    for (const method of ["post", "patch"] as const) {
        guards["rest." + method] = install(RestAPI, method, orig => function (this: any, req: any) {
            const run = () => orig.call(this, req);
            const target = restTarget(method, req);
            if (!target) return run();
            const now = modeNow(target.channelId);
            if (now === "off") return run();
            if (now === "on") {
                const p = target.problem();
                if (!p) return run();
                blockNotice(p);
                return Promise.reject(blockedError(p));
            }
            return modeOf(target.channelId).then(mode => {
                if (mode === "off") return run();
                const p = mode === "unknown" ? "unknown" : target.problem();
                if (!p) return run();
                blockNotice(p);
                throw blockedError(p);
            });
        });
    }
}

function removeGuards() {
    for (const w of wrapped.splice(0)) {
        try { if (w.obj[w.key] === w.fn) w.obj[w.key] = w.orig; } catch (e) { console.error("[StickerCorner] Geheimchat-Riegel lösen:", e); }
    }
    for (const k of Object.keys(guards)) delete guards[k];
}

// ---------- Anhänge ----------
/** verschlüsselt Dateien für alle Geräte im Chat; null = nicht senden (Hinweis gezeigt). Schon verschlüsselte bleiben. */
async function encryptFiles(ch: any, list: File[]): Promise<File[] | null> {
    try {
        if (!isSecretChannel(ch)) { notice(TXT.fileTitle(), TXT.failed(), "error"); return null; }
        if (!await load()) { blockNotice("unknown"); return null; }
        const missing = missingUsers(ch);
        if (missing.length) { notice(TXT.fileTitle(), TXT.missingText(names(missing)), "error"); return null; }
        if (list.some(f => f.size > MAX_FILE)) { notice(TXT.fileTitle(), TXT.fileTooBig(), "error"); return null; }
        const me = await getIdentity();
        const ctx = { channelId: ch.id, authorId: meId()! };
        const out: File[] = [];
        for (const f of list) {
            if (isEncName(f.name)) { out.push(f); continue; }
            const bin = await C.encryptFile(new Uint8Array(await f.arrayBuffer()), { name: f.name, type: f.type }, ctx, me, recipientPubs(ch, me));
            const tag = [...globalThis.crypto.getRandomValues(new Uint8Array(3))].map(b => b.toString(16).padStart(2, "0")).join("");
            out.push(new File([bin as BlobPart], "secret-" + tag + C.FILE_EXT, { type: "application/octet-stream" }));
        }
        return out;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat-Anhang:", e);
        notice(TXT.fileTitle(), TXT.failed(), "error");
        return null;
    }
}

/** aus dem promptToUpload-Patch: im Geheimchat Dateien erst verschlüsseln. true = übernommen.
 *  Ist der Zustand noch nicht geladen, wird übernommen und nach dem Laden entschieden (aus → Discord bekommt die Dateien zurück). */
export function handleSecretUpload(list: File[], args: ArrayLike<any>): boolean {
    const ch = args[1];
    if (!ch?.id || !isSecretChannel(ch) || !list?.length) return false;
    if (list.every(f => isEncName(f.name))) return false;
    if (modeNow(ch.id) === "off") return false;
    void (async () => {
        const mode = await modeOf(ch.id);
        if (mode === "off") { (UploadHandler.promptToUpload as any)(list, ch, args[2] ?? 0, args[3]); return; }
        if (mode === "unknown") { blockNotice("unknown"); return; }
        const out = await encryptFiles(ch, list);
        if (out) (UploadHandler.promptToUpload as any)(out, ch, args[2] ?? 0, args[3]);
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
    const content = TXT.announce(C.encodeAnnouncement(me.pub, platform()));
    outgoing.add(content); // nur der öffentliche Schlüssel – der Riegel lässt genau diesen Text durch
    try {
        const res: any = await RestAPI.post({
            url: "/channels/" + channelId + "/messages",
            body: { content, allowed_mentions: { parse: [] }, type: 0 },
        });
        announced[channelId] = res?.body?.id ?? "1";
        saveAnn();
        return true;
    } catch (e) {
        console.error("[StickerCorner] Geheimchat-Schlüssel posten:", e);
        notice(TXT.name(), TXT.announceFailed(), "error");
        return false;
    } finally {
        outgoing.delete(content);
    }
}

export async function turnOn(ch: any) {
    if (!isSecretChannel(ch)) return;
    if (!await load()) { blockNotice("unknown"); return; }
    modes[ch.id] = 1;
    void saveModes();
    emit();
    if (!await ensureAnnounced(ch.id)) { delete modes[ch.id]; void saveModes(); emit(); return; }
    let missing = missingUsers(ch);
    if (missing.length) { await searchKeys(ch.id); missing = missingUsers(ch); }
    if (missing.length) notice(TXT.waitTitle(names(missing)), TXT.waitText(names(missing)), "info", { ms: 15000 });
    else notice(TXT.onTitle(), TXT.onText(), "ok", { ms: 7000 });
    emit();
}

export async function turnOff(channelId: string) {
    // erst laden: sonst käme der gespeicherte Zustand danach zurück
    if (!await load()) { blockNotice("unknown"); return; }
    delete modes[channelId];
    await saveModes();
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
    installGuards();
    void load();
    void getIdentity();
    // schon geladene Nachrichten des offenen Chats (Plugin mitten in der Sitzung eingeschaltet)
    setTimeout(() => {
        try {
            const chId = SelectedChannelStore.getChannelId();
            const arr: any[] = chId ? (MessageStore.getMessages(chId) as any)?._array ?? [] : [];
            for (const m of arr) handleOne({ id: m.id, content: m.content, author: m.author, type: m.type, channel_id: chId, edited_timestamp: m.editedTimestamp ?? m.edited_timestamp ?? null }, chId, "load");
        } catch (e) { console.error("[StickerCorner] Geheimchat-Start:", e); }
    }, 0);
}

export function stopSecret() {
    active = false;
    const fd: any = FluxDispatcher;
    const i = Array.isArray(fd._interceptors) ? fd._interceptors.indexOf(intercept) : -1;
    if (i >= 0) fd._interceptors.splice(i, 1);
    removeGuards();
    for (const f of files.values()) if (f.url) URL.revokeObjectURL(f.url);
    files.clear();
}

/** nur für Tests */
export const _test = { cache, states, files, waiting, get peers() { return peers; }, get modes() { return modes; }, get announced() { return announced; }, reset() { identityP = null; loadP = null; loaded = false; loadFailed = false; peers = {}; modes = {}; announced = {}; cache.clear(); states.clear(); files.clear(); waiting.clear(); searched.clear(); } };
