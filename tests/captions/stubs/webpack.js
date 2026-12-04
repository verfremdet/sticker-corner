export const findStoreLazy = name => new Proxy({}, { get: (_, k) => globalThis.__stores[name]?.[k] });
export const findComponentByCodeLazy = () => () => null;
