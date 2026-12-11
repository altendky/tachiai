import type { TachiaiModel } from './app-model';

// Loads the model's browser module on first use: reading or changing the
// saved setup, adding or looking up a link, and importing or reading saved
// routes. Playback itself uses the playback core (tachiai_core_web).
let loading: Promise<TachiaiModel> | undefined, loaded: TachiaiModel | undefined;
export function loadAppModel(): Promise<TachiaiModel> {
  return loading ??= (async () => {
    const model: typeof import('../../../build/core/web/tachiai_model_web.js') =
      await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_model_web.js`);
    await model.default();
    return loaded = model;
  })().catch(error => { loading = undefined; throw error; });
}

// The model once it has loaded, for checks that cannot wait: the app's entry
// (app-entry.ts) loads it before anything starts, and until then they refuse.
export function loadedAppModel(): TachiaiModel | undefined { return loaded; }

// Supplies an already loaded build instead, for Node test runs of this
// source, which has no page to load the browser module from.
export function provideAppModel(model: TachiaiModel): void { loading = Promise.resolve(loaded = model); }
