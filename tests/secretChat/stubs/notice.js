export function notice(title, text, tone, opts = {}) { __ENV__.notes.push({ title, text, tone, opts }); }
