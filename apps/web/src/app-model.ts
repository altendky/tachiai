// The shared data model (packages/model) as its own WebAssembly module,
// tachiai_model_web. The page loads its browser build only where the model
// is used (app-model-loader.ts); desktop main loads its Node build
// (apps/desktop/src/core.ts). Both builds export the same functions.
//
// Rules for every call: strings must be well-formed UTF-16, because the
// binding would silently replace a lone surrogate; opaque handles are freed
// as soon as their public part and any needed secret are read; and a thrown
// model error is recognized by its name and mapped to existing UI text by
// the caller.
export type TachiaiModel = typeof import('../../../build/core/node/tachiai_model_web.js');

// Lone surrogates: `\p{Cs}` with the `u` flag matches only unpaired halves.
export const wellFormed = (value: string): boolean => !/\p{Cs}/u.test(value);

// The model's canonical lowercase UUID (is_canonical_uuid), as every platform
// checks an id, revision or token it reads back (#1500).
// Nothing is one without a loaded model.
export type UuidModel = Pick<TachiaiModel, 'isCanonicalUuid'>;
export const canonicalUuid = (model: UuidModel | undefined, value: unknown): value is string =>
  typeof value === 'string' && model !== undefined && model.isCanonicalUuid(value);

// The `detail` of a model error named `name`, or undefined for any other
// failure (a binding TypeError, or a module that failed to load).
export function modelError<T>(error: unknown, name: string): T | undefined {
  return error instanceof Error && error.name === name && 'detail' in error ? error.detail as T : undefined;
}

// Runs `work` with an opaque handle and always frees it.
export function withHandle<H extends { free(): void }, T>(handle: H, work: (handle: H) => T): T {
  try { return work(handle); } finally { handle.free(); }
}
