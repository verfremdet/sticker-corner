export const ChannelStore = { getChannel: id => __ENV__.channels[id] };
export const UserStore = { getCurrentUser: () => ({ id: __ENV__.me, premiumType: 0 }), getUser: id => ({ username: __ENV__.names[id] ?? id }) };
export const FluxDispatcher = __ENV__.fd = {
    _interceptors: [],
    addInterceptor(f) { this._interceptors.push(f); },
    isDispatching: () => false,
    dispatch(a) { __ENV__.dispatched.push(a.type); if (this._interceptors.some(f => f(a))) { __ENV__.held.push(a.type); return; } __ENV__.store.apply(a); },
};
export const MessageStore = { getMessage: (ch, id) => __ENV__.store.get(ch, id), getMessages: ch => ({ _array: __ENV__.store.list(ch) }) };
export const SelectedChannelStore = { getChannelId: () => null };
// Discords HTTP-Weg (der Riegel hüllt post/patch ein)
export const RestAPI = __ENV__.REST = {
    post: async ({ url, body }) => {
        const p = url.split("/");
        if (p[3] === "attachments") { __ENV__.attUploads.push(body); return { body: {} }; }
        return { body: __ENV__.server.post(__ENV__.me, p[2], body) };
    },
    patch: async ({ url, body }) => { const p = url.split("/"); __ENV__.server.edit(p[2], p[4], body.content); return { body: {} }; },
    get: async ({ url, query }) => ({ body: { messages: __ENV__.server.search(url.split("/")[2], query.content) } }),
};
// wie Discord: MessageActions schickt über den HTTP-Weg (Eigenschaft wird zur Laufzeit gelesen → Riegel greift)
export const MessageActions = __ENV__.MA = {
    sendMessage(ch, msg, _wait, opts) {
        return RestAPI.post({
            url: "/channels/" + ch + "/messages",
            body: { content: msg.content, sticker_ids: opts?.stickerIds ?? [], attachments: (opts?.attachmentsToUpload ?? []).map((u, i) => ({ id: String(i), filename: u.filename, uploaded_filename: "u/" + u.filename })) },
        }).catch(e => { __ENV__.restErrors.push(e); });
    },
    sendStickers(ch, ids) { return RestAPI.post({ url: "/channels/" + ch + "/messages", body: { content: "", sticker_ids: ids } }).catch(e => { __ENV__.restErrors.push(e); }); },
};
export const UploadAttachmentStore = { getUploads: () => __ENV__.uploads };
export const UploadHandler = { promptToUpload: (files, ch, dt) => { __ENV__.uploaded.push(...files); } };
