export const get = async k => __ENV__.ds.get(k);
export const set = async (k, v) => { __ENV__.ds.set(k, v); };
