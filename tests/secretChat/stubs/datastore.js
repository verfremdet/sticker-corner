const wait = () => __ENV__.dsDelay ? new Promise(r => setTimeout(r, __ENV__.dsDelay)) : null;
export const get = async k => { await wait(); if (__ENV__.dsFail) throw new Error("IndexedDB antwortet nicht"); return __ENV__.ds.get(k); };
export const set = async (k, v) => { if (__ENV__.dsFail) throw new Error("IndexedDB antwortet nicht"); __ENV__.ds.set(k, v); };
