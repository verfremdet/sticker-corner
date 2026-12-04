export const settings = { get store() { return globalThis.__SET; }, use: () => globalThis.__SET };
export function onCaptionsSettingChanged(f) { globalThis.__capHook = f; }
