export function notice(title, text, tone, opts) { globalThis.__notes.push({ title, text, tone, opts }); }
export function closeNotice() { }
