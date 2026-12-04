export const secretMode = async () => globalThis.__secretMode ?? "plain";
export const sealText = async (c, t) => "SEALED:" + t;
