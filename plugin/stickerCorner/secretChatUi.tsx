/*
 * Geheimchat – Oberfläche: Schloss-Knopf im Eingabefeld, Leiste darüber, Anzeige unter verschlüsselten Nachrichten,
 * Fenster mit Sicherheitsnummern. Logik: secretChat.ts, Krypto: secretCrypto.ts.
 */

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { IconProps } from "@utils/types";
import { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, Parser, useEffect, UserStore, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { lang } from "./i18n";
import * as S from "./secretChat";
import { CIPHER_RE, fingerprint, parseAnnouncement, unb64u } from "./secretCrypto";
import { settings } from "./settings";
import { cl } from "./StickerCorner";

const de = () => lang() === "de";
const KEYHOLE = "M12 13.5a1.5 1.5 0 0 0-1 2.62V18h2v-1.88a1.5 1.5 0 0 0-1-2.62Z";
const CLOSED = "M7 10V7a5 5 0 0 1 10 0v3h1a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h1Zm2 0h6V7a3 3 0 1 0-6 0v3Z";
const OPEN = "M14 10V7a3 3 0 1 1 6 0v1.5h2V7a5 5 0 0 0-10 0v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-4Z";

export function LockIcon({ width = 20, height = 20, className, open }: IconProps & { open?: boolean; }) {
    return (
        <svg className={className} width={width} height={height} viewBox="0 0 24 24" aria-hidden="true">
            <path fill="currentColor" fillRule="evenodd" d={(open ? OPEN : CLOSED) + KEYHOLE} />
        </svg>
    );
}

const PLATFORM = (p: number) => ["", "Windows", "Mac", "Linux"][p] ?? "";

const TXT = {
    line: () => de() ? "Ende-zu-Ende verschlüsselt" : "End-to-end encrypted",
    notForMe: () => de() ? "Verschlüsselt – nicht für dieses Gerät. Sie wurde geschrieben, bevor der Schlüssel dieses Geräts im Chat stand." : "Encrypted – not for this device. It was written before this device's key was in the chat.",
    unknownSender: (who: string) => de() ? "Verschlüsselt – der Schlüssel von " + who + " fehlt noch. Er wird gesucht; klappt das nicht, bitte " + who + ", den Geheimchat neu anzunehmen." : "Encrypted – " + who + "'s key is still missing. It's being searched for; if that fails, ask " + who + " to accept the secret chat again.",
    corrupt: () => de() ? "Verschlüsselt – lässt sich nicht öffnen (beschädigt oder verändert)." : "Encrypted – can't be opened (damaged or altered).",
    load: () => de() ? "Verschlüsselter Anhang – ließ sich nicht laden." : "Encrypted attachment – couldn't be loaded.",
    pending: () => de() ? "Wird entschlüsselt" : "Decrypting",
    keyLine: (fp: string, pl: string) => (de() ? "Geheimchat-Schlüssel · Gerät " : "Secret chat key · device ") + fp + (pl ? " (" + pl + ")" : ""),
    accept: () => de() ? "Annehmen" : "Accept",
    save: () => de() ? "Speichern" : "Save",
    barOn: (who: string) => de() ? "Geheimchat · Ende-zu-Ende verschlüsselt mit " + who : "Secret chat · end-to-end encrypted with " + who,
    barWait: (who: string) => de() ? "Geheimchat wartet auf den Schlüssel von " + who + " – bis dahin wird hier nichts gesendet" : "Secret chat is waiting for " + who + "'s key – nothing is sent here until then",
    off: () => de() ? "Aus" : "Off",
    numbers: () => de() ? "Sicherheitsnummern" : "Safety numbers",
    safetyTitle: () => de() ? "Geheimchat – Sicherheitsnummern" : "Secret chat – safety numbers",
    safetyIntro: () => de()
        ? "Vergleicht diese Nummern über einen anderen Weg (Anruf, persönlich). Stimmen sie überein, kann niemand mitlesen – auch Discord nicht. Jedes Gerät hat seine eigene Nummer."
        : "Compare these numbers another way (call, in person). If they match, nobody can read along – not even Discord. Every device has its own number.",
    you: () => de() ? "Du" : "You",
    thisDevice: () => de() ? "dieses Gerät" : "this device",
    otherDevice: () => de() ? "weiteres Gerät" : "other device",
    noKey: () => de() ? "noch kein Schlüssel – braucht Sticker Corner und muss den Geheimchat annehmen" : "no key yet – needs Sticker Corner and has to accept the secret chat",
    resend: () => de() ? "Meinen Schlüssel erneut senden" : "Send my key again",
    forget: () => de() ? "Schlüssel vergessen und neu suchen" : "Forget keys and search again",
    barFailed: () => de() ? "Geheimchat-Zustand ließ sich nicht laden – in DMs wird gerade nichts gesendet" : "Couldn't load the secret chat state – nothing is sent in DMs right now",
    retry: () => de() ? "Erneut versuchen" : "Try again",
    close: () => de() ? "Schließen" : "Close",
    since: (ts: number) => (de() ? "seit " : "since ") + new Date(ts).toLocaleDateString(de() ? "de-DE" : "en-US"),
};

function useSecret() {
    const [, set] = useState(0);
    useEffect(() => S.subscribe(() => set(v => v + 1)), []);
}

function useFingerprint(pub: string | undefined) {
    const [fp, setFp] = useState("");
    useEffect(() => {
        let alive = true;
        if (pub) fingerprint(unb64u(pub)).then(f => { if (alive) setFp(f); }, () => { });
        return () => { alive = false; };
    }, [pub]);
    return fp;
}

// ---------- Knopf ----------
export const SecretChatButton: ChatBarButtonFactory = ({ channel, isMainChat }) => {
    useSecret();
    if (!settings.store.secretChat || !isMainChat || !S.isSecretChannel(channel)) return null;
    const on = S.isOn(channel.id);
    return (
        <ChatBarButton
            tooltip={on ? S.TXT.tipOn() : S.TXT.tipOff()}
            onClick={() => void (on ? S.turnOff(channel.id) : S.turnOn(channel))}
            onContextMenu={e => { e.preventDefault(); openSafety(channel); }}
        >
            <LockIcon open={!on} className={cl("secret-button", on && "secret-button-on")} />
        </ChatBarButton>
    );
};

// ---------- Leiste über dem Eingabefeld ----------
export function SecretBar({ channel }: { channel: any; }) {
    useSecret();
    if (!S.isSecretChannel(channel)) return null;
    if (S.loadState() === "failed") return (
        <div className={cl("secret-bar", "secret-bar-wait")}>
            <LockIcon width={14} height={14} className={cl("secret-bar-icon")} />
            <span className={cl("secret-bar-text")}>{TXT.barFailed()}</span>
            <button className={cl("secret-bar-link")} onClick={() => void S.load()}>{TXT.retry()}</button>
        </div>
    );
    if (!S.isOn(channel.id)) return null;
    const missing = S.missingUsers(channel);
    const peers = (channel.recipients ?? []).filter((id: string) => id !== UserStore.getCurrentUser()?.id).map(S.userName).join(", ");
    const wait = missing.length > 0;
    return (
        <div className={cl("secret-bar", wait && "secret-bar-wait")}>
            <LockIcon width={14} height={14} className={cl("secret-bar-icon")} />
            <span className={cl("secret-bar-text")}>{wait ? TXT.barWait(missing.map(S.userName).join(", ")) : TXT.barOn(peers)}</span>
            <button className={cl("secret-bar-link")} onClick={() => openSafety(channel)}>{TXT.numbers()}</button>
            <button className={cl("secret-bar-link")} onClick={() => void S.turnOff(channel.id)}>{TXT.off()}</button>
        </div>
    );
}

// ---------- unter Nachrichten ----------
function KeyLine({ message, channel }: { message: any; channel: any; }) {
    const a = parseAnnouncement(message.content ?? "");
    const [fp, setFp] = useState("");
    useEffect(() => { if (a) fingerprint(a.pub).then(setFp, () => { }); }, [message.content]);
    if (!a) return null;
    const mine = message.author?.id === UserStore.getCurrentUser()?.id;
    const canAccept = !mine && S.isSecretChannel(channel) && !S.isOn(channel.id) && settings.store.secretChat;
    return (
        <div className={cl("secret-line")}>
            <LockIcon width={12} height={12} />
            <span>{TXT.keyLine(fp || "…", PLATFORM(a.platform))}</span>
            {canAccept && <button className={cl("secret-accept")} onClick={() => void S.turnOn(channel)}>{TXT.accept()}</button>}
        </div>
    );
}

function failText(code: string | undefined, authorId: string) {
    if (code === "notForMe") return TXT.notForMe();
    if (code === "unknownSender") return TXT.unknownSender(S.userName(authorId));
    if (code === "load") return TXT.load();
    return TXT.corrupt();
}

function SecretFile({ att, channelId, authorId }: { att: any; channelId: string; authorId: string; }) {
    useEffect(() => { S.loadFile(att, channelId, authorId); }, [att.id]);
    const f = S.fileState(att.id);
    if (!f || f.st === "pending") return <div className={cl("secret-line")}><LockIcon width={12} height={12} /><span>{TXT.pending()} · {att.filename}</span></div>;
    if (f.st === "fail") return <div className={cl("secret-line", "secret-fail")}><LockIcon width={12} height={12} /><span>{failText(f.code, authorId)}</span></div>;
    const kb = Math.max(1, Math.round((f.size ?? 0) / 1024));
    return (
        <div className={cl("secret-file")}>
            {f.type?.startsWith("image/") && <img className={cl("secret-media")} src={f.url} alt={f.name} />}
            {f.type?.startsWith("video/") && <video className={cl("secret-media")} src={f.url} controls preload="metadata" />}
            {f.type?.startsWith("audio/") && <audio src={f.url} controls preload="metadata" />}
            <div className={cl("secret-line")}>
                <LockIcon width={12} height={12} />
                <span className={cl("secret-file-name")}>{f.name} · {kb >= 1024 ? (kb / 1024).toFixed(1) + " MB" : kb + " KB"}</span>
                <a className={cl("secret-accept")} href={f.url} download={f.name}>{TXT.save()}</a>
            </div>
        </div>
    );
}

export function SecretAccessory({ message, channel }: { message: any; channel?: any; }) {
    useSecret();
    if (!message) return null;
    const channelId: string = message.channel_id ?? channel?.id;
    const authorId: string = message.author?.id;
    const content: string = message.content ?? "";
    const out: ReactNode[] = [];
    if (content.includes("sck1 ")) out.push(<KeyLine key="k" message={message} channel={channel} />);
    if (CIPHER_RE.test(content)) {
        const pt = S.plainFor(channelId, authorId, content);
        const st = S.messageState(message.id);
        // ein Merker für das CSS: Chiffrat im Inhalt ausblenden, solange es dasteht
        out.push(<span key="h" className={cl("secret-hide")} hidden />);
        if (pt != null) {
            out.push(<div key="p" className={cl("secret-plain")}>{Parser.parse(pt, true, { channelId, messageId: message.id, allowLinks: true })}</div>);
            out.push(<div key="l" className={cl("secret-line")}><LockIcon width={12} height={12} /><span>{TXT.line()}</span></div>);
        } else if (st?.st === "fail") {
            out.push(<div key="f" className={cl("secret-line", "secret-fail")}><LockIcon width={12} height={12} /><span>{failText(st.code, authorId)}</span></div>);
        } else {
            out.push(<div key="w" className={cl("secret-line")}><LockIcon width={12} height={12} /><span>{TXT.pending()}</span></div>);
        }
    } else if (S.messageState(message.id)?.st === "ok") {
        out.push(<div key="l" className={cl("secret-line")}><LockIcon width={12} height={12} /><span>{TXT.line()}</span></div>);
    }
    const atts = (message.attachments ?? []).filter(S.isSecretFile);
    if (atts.length && channelId && authorId) {
        out.push(<span key="fh" className={cl("secret-files")} hidden />);
        for (const a of atts) out.push(<SecretFile key={"f" + a.id} att={a} channelId={channelId} authorId={authorId} />);
    }
    return out.length ? <div className={cl("secret-acc")}>{out}</div> : null;
}

// ---------- Sicherheitsnummern ----------
function DeviceRow({ pub, label }: { pub: string; label: string; }) {
    const fp = useFingerprint(pub);
    return (
        <div className={cl("secret-dev")}>
            <span className={cl("secret-dev-label")}>{label}</span>
            <code className={cl("secret-fp")}>{fp || "…"}</code>
        </div>
    );
}

function SafetyModal({ channel, modalProps }: { channel: any; modalProps: RenderModalProps; }) {
    useSecret();
    const self = UserStore.getCurrentUser()?.id;
    const mine = S.myDevice();
    const people: string[] = (channel.recipients ?? []).filter((id: string) => id !== self);
    const dev = (d: S.Dev, base: string) => base + (PLATFORM(d.platform) ? " · " + PLATFORM(d.platform) : "") + " · " + TXT.since(d.ts);
    return (
        <Modal
            {...modalProps}
            title={TXT.safetyTitle()}
            actions={[
                { text: TXT.resend(), variant: "secondary", onClick: () => void S.reannounce(channel.id) },
                { text: TXT.close(), variant: "primary", onClick: () => modalProps.onClose() },
            ] as any}
        >
            <div className={cl("secret-safety")}>
                <div className={cl("secret-safety-intro")}>{TXT.safetyIntro()}</div>
                <div className={cl("secret-person")}>
                    <div className={cl("secret-person-name")}>{TXT.you()}</div>
                    {mine && <DeviceRow pub={mine.pub} label={TXT.thisDevice()} />}
                    {S.devicesOf(self!).map(d => <DeviceRow key={d.id} pub={d.pub} label={dev(d, TXT.otherDevice())} />)}
                </div>
                {people.map(id => (
                    <div key={id} className={cl("secret-person")}>
                        <div className={cl("secret-person-name")}>{S.userName(id)}</div>
                        {S.devicesOf(id).length
                            ? S.devicesOf(id).map((d, i) => <DeviceRow key={d.id} pub={d.pub} label={dev(d, (de() ? "Gerät " : "Device ") + (i + 1))} />)
                            : <div className={cl("secret-dev-none")}>{TXT.noKey()}</div>}
                        {S.devicesOf(id).length > 0 && (
                            <button className={cl("secret-bar-link")} onClick={() => { S.forgetUser(id); void S.searchKeys(channel.id); }}>{TXT.forget()}</button>
                        )}
                    </div>
                ))}
            </div>
        </Modal>
    );
}

export function openSafety(channel: any) {
    if (!S.isSecretChannel(channel)) return;
    void S.getIdentity().then(() => openModal(props => <SafetyModal channel={channel} modalProps={props} />));
}
