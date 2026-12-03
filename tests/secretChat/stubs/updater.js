export function updateMessage(ch, id, fields) { __ENV__.updates.push(id); __ENV__.store.merge(ch, id, fields); }
