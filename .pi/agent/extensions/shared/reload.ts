declare global {
  var __piSurviveReload: Map<string, unknown> | undefined;
}

export function surviveReload<T>(key: string, init: () => T): T {
  globalThis.__piSurviveReload ??= new Map();
  const store = globalThis.__piSurviveReload;

  if (!store.has(key)) store.set(key, init());

  // SAFETY: each key has one call site, so the stored value is what that call's init returned.
  return store.get(key) as T;
}
