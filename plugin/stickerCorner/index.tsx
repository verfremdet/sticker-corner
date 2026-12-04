/*
 * Sticker Corner
 * Eigener Reiter im Auswahlfenster (GIFs · Sticker · Emojis · Sticker Corner).
 * Bilder kommen aus einem Discord-Channel über den Sticker-Server und werden
 * per Klick als normaler Bild-Upload gesendet.
 */

import "./style.css";

import { addChatBarButton, removeChatBarButton } from "@api/ChatButtons";
import ErrorBoundary from "@components/ErrorBoundary";
import definePlugin from "@utils/types";
import { Channel, Message } from "@vencord/discord-types";
import { ChannelStore, ExpressionPickerStore } from "@webpack/common";
import type { ComponentType, ReactNode } from "react";

import { StickerCornerChatButton, StickerCornerIcon, VIEW } from "./chatButton";
import { CaptionsButton, startCaptionsFeature, stopCaptionsFeature } from "./captions";
import { startClips, stopClips } from "./clip";
import { FitsBar } from "./fitsBar";
import { imageContextMenuPatch, messageContextMenuPatch } from "./contextMenu";
import { t } from "./i18n";
import { canReplyIn, replyWithSticker } from "./reply";
import { settings } from "./settings";
import { startSuggest, stopSuggest } from "./suggest";
import { startAutoSteal, stopAutoSteal } from "./autoSteal";
import { cl, StickerCornerPanel } from "./StickerCorner";
import { handleSecretUpload, onSecretEdit, onSecretSend, startSecret, stopSecret } from "./secretChat";
import { LockIcon, SecretAccessory, SecretBar, SecretChatButton } from "./secretChatUi";
import { start, stop } from "./store";
import { startUpdater, stopUpdater } from "./updater";
import { isTeam, isTicket, startTickets, stopTickets } from "./tickets/store";
import { TicketBar } from "./tickets/TicketBar";
import { VERSION } from "./version";
import { startVoiceFx, stopVoiceFx, VoiceFxButton } from "./voiceFx";
import { handleTooLarge } from "./vosCompressor";

interface PanelArgs {
    activeView: string;
    channel: Channel;
    close?(): void;
}

export default definePlugin({
    name: "StickerCorner",
    description: `Adds a “Sticker Corner” tab to the sticker picker: images from the sticker channel, sent with one click. Version ${VERSION}`,
    authors: [{ name: "verfremdet", id: 0n }],
    settings,
    // Geheimchat: Klartext nach dem Entschlüsseln neu anzeigen (updateMessage)
    dependencies: ["MessageUpdaterAPI", "ChatInputButtonAPI"],

    // Geheimchat: im eingeschalteten Chat vor dem Senden/Bearbeiten verschlüsseln (Fehler → nicht senden)
    onBeforeMessageSend: onSecretSend,
    onBeforeMessageEdit: onSecretEdit,
    renderMessageAccessory: props => <SecretAccessory message={props.message} channel={props.channel} />,

    chatBarButton: {
        icon: StickerCornerIcon,
        render: StickerCornerChatButton,
    },

    // "Reply with a sticker" in the hover bar of every message
    messagePopoverButton: {
        icon: StickerCornerIcon,
        render(msg: Message) {
            if (!canReplyIn(ChannelStore.getChannel(msg.channel_id))) return null;
            return {
                label: t("replyWithSticker"),
                icon: StickerCornerIcon,
                message: msg,
                channel: ChannelStore.getChannel(msg.channel_id),
                onClick: () => replyWithSticker(msg),
            };
        },
    },

    contextMenus: {
        "message": messageContextMenuPatch,
        "image-context": imageContextMenuPatch,
    },

    patches: [
        {
            // Stimmverzerrer und Live-Untertitel: Knöpfe im Voice-Panel unten links, vor Rauschunterdrückung und Trennen
            find: '"krisp-popout"',
            replacement: {
                match: /children:\[(?=\i&&!\i\?\(0,\i\.jsx\)\(\i,\{channel:\i\}\):null,\(0,\i\.jsx\)\(\i,\{channel:\i\}\)\])/,
                replace: "children:[$self.renderVoiceFxButton(),$self.renderCaptionsButton(),"
            }
        },
        {
            find: ".EXPRESSION_PICKER_TAB_CLICKED,{tab:",
            replacement: [
                {
                    // Reiter hinter „Emojis“ einhängen. Holt sich dabei Discords Tab-Komponente und den aktiven Reiter.
                    match: /(\(0,\i\.jsx\)\((\i),\{id:\i\.\i,"aria-controls":\i\.\i,"aria-selected":(\i)===\i\.\i\.EMOJI.{0,2000}?role:"tablist".{0,120}?children:\[\i,\i,\i)/,
                    replace: "$1,$self.renderTab($2,$3)"
                },
                {
                    // Eigene Ansicht vor der Sticker-Ansicht einfügen.
                    match: /:null,(?=(\i)===\i\.\i\.STICKER&&\i\?\(0,\i\.jsx\)\(\i,\{isLoading:\i,channel:(\i),containerWidth:\i,onSelectSticker:\i,closePopout:(\i))/,
                    replace: ":null,$self.renderPanel({activeView:$1,channel:$2,close:$3}),"
                }
            ]
        },
        {
            // Ticket helper: own bar above the message box (where "Replying to …" sits)
            find: "selectedAutocompleteInputError:",
            replacement: {
                match: /(let\{channel:(\i),type:(\i),activeCommand:\i,pendingReply:.{0,2500}?)\{stacked:(\i),floating:(\i)\}/,
                replace: "$1($self.addTicketBar($4,$2,$3),{stacked:$4,floating:$5})"
            }
        },
        {
            // VosCompressor: Discords promptToUpload prüft die Größe – ist eine Datei zu groß, fragen wir vorher
            find: "Unexpected mismatch between files and file metadata",
            replacement: {
                match: /if\((\(0,\i\.\i\)\(\{files:(\i),guildId:\i\}\))\)return void/,
                // danach Geheimchat: Dateien erst verschlüsseln (läuft auch für die von VosCompressor verkleinerten)
                replace: "if($1&&$self.compressTooLarge($2,arguments))return;if($self.secretUpload($2,arguments))return;if($1)return void"
            }
        }
    ],

    // VosCompressor: ohne Nitro zu große Dateien verkleinern statt Discords Fehlermeldung
    compressTooLarge(files: File[], args: IArguments) {
        return handleTooLarge(files, args);
    },

    secretUpload(files: File[], args: IArguments) {
        try { return handleSecretUpload(files, args); } catch (e) { console.error("[StickerCorner] Geheimchat-Upload:", e); return false; }
    },

    addTicketBar(stacked: ReactNode[], channel: Channel, type: any) {
        try {
            // only the normal message box (not threads/edit), only in tickets, only for the team
            if (type?.analyticsName !== "normal") return;
            stacked.unshift(
                <ErrorBoundary key="vc-sc-secret" noop>
                    <SecretBar channel={channel} />
                </ErrorBoundary>
            );
            if (settings.store.fitsBar) stacked.unshift(
                <ErrorBoundary key="vc-sc-fits" noop>
                    <FitsBar channel={channel} />
                </ErrorBoundary>
            );
            if (!isTicket(channel) || !isTeam()) return;
            stacked.unshift(
                <ErrorBoundary key="vc-sct-bar" noop>
                    <TicketBar channel={channel} />
                </ErrorBoundary>
            );
        } catch (e) {
            console.error("[StickerCorner] ticket bar:", e);
        }
    },

    renderTab(Tab: ComponentType<any>, activeView: string): ReactNode {
        const active = activeView === VIEW;
        return (
            <Tab
                key="vc-stickercorner"
                id="vc-stickercorner-tab"
                aria-controls="vc-stickercorner-panel"
                aria-selected={active}
                isActive={active}
                viewType={VIEW}
            >
                <span className={cl("tab-label")}>Sticker Corner</span>
            </Tab>
        );
    },

    renderVoiceFxButton(): ReactNode {
        return (
            <ErrorBoundary key="vc-stickercorner-voicefx" noop>
                <VoiceFxButton />
            </ErrorBoundary>
        );
    },

    renderCaptionsButton(): ReactNode {
        return (
            <ErrorBoundary key="vc-stickercorner-captions" noop>
                <CaptionsButton />
            </ErrorBoundary>
        );
    },

    renderPanel({ activeView, channel, close }: PanelArgs): ReactNode {
        if (activeView !== VIEW || !channel) return null;
        return (
            <ErrorBoundary key="vc-stickercorner-panel" noop>
                <StickerCornerPanel
                    channel={channel}
                    close={close ?? (() => ExpressionPickerStore.closeExpressionPicker())}
                />
            </ErrorBoundary>
        );
    },

    start() {
        start();
        startUpdater();
        startTickets();
        startSuggest();
        startAutoSteal();
        startClips();
        startVoiceFx();
        startSecret();
        startCaptionsFeature();
        addChatBarButton("StickerCornerSecretChat", SecretChatButton, LockIcon);
    },
    stop() {
        stop();
        stopUpdater();
        stopTickets();
        stopSuggest();
        stopAutoSteal();
        stopClips();
        stopVoiceFx();
        stopSecret();
        stopCaptionsFeature();
        removeChatBarButton("StickerCornerSecretChat");
    },
});
