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
export const RestAPI = {
    post: async ({ url, body }) => ({ body: __ENV__.server.post(__ENV__.me, url.split("/")[2], body) }),
    get: async ({ url, query }) => ({ body: { messages: __ENV__.server.search(url.split("/")[2], query.content) } }),
};
export const UploadAttachmentStore = { getUploads: () => __ENV__.uploads };
export const UploadHandler = { promptToUpload: (files, ch, dt) => { __ENV__.uploaded.push(...files); } };
