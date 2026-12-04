const G = globalThis;
export const React = { createElement: (t, p, ...c) => ({ t, p, c }), useReducer: (f, i) => [i, () => { }], useEffect() { }, useMemo: f => f(), useState: v => [v, () => { }] };
export const ChannelStore = { getChannel: id => G.__ch[id] };
export const ContextMenuApi = { openContextMenu() { }, closeContextMenu() { } };
export const Menu = {};
export const DraftType = { ChannelMessage: 0 };
export const FluxDispatcher = { subs: {}, subscribe(t, f) { (this.subs[t] ??= []).push(f); }, unsubscribe(t, f) { this.subs[t] = (this.subs[t] || []).filter(x => x !== f); }, dispatch(a) { (this.subs[a.type] || []).forEach(f => f(a)); } };
export const GuildMemberStore = { getNick: () => null };
export const Modal = () => null;
export const openModal = f => { G.__modals.push(f); };
export const RestAPI = {
  get: r => G.__rest("get", r), post: r => G.__rest("post", r), put: r => G.__rest("put", r), patch: r => G.__rest("patch", r),
};
const voiceL = new Set();
export const SelectedChannelStore = { getVoiceChannelId: () => G.__voice, getChannelId: () => G.__text, addChangeListener: f => voiceL.add(f), removeChangeListener: f => voiceL.delete(f), _emit: () => voiceL.forEach(f => f()) };
G.__voiceEmit = () => voiceL.forEach(f => f());
export const UploadHandler = { promptToUpload: (...a) => G.__uploads.push(a) };
export const UserStore = { getCurrentUser: () => ({ id: "me" }), getUser: id => ({ id, username: id.toUpperCase() }) };
export const VoiceStateStore = { getVoiceStatesForChannel: id => Object.fromEntries((G.__members[id] ?? []).map(u => [u, {}])), addChangeListener() { }, removeChangeListener() { } };
