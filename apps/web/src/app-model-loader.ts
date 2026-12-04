import type { TachiaiModel } from './app-model';

// Loads the model's browser module on first use, only where setup needs it:
// adding or looking up a link, and importing or reading saved routes. The
// viewer loads only the playback core (tachiai_core_web), never this module.
let loading: Promise<TachiaiModel> | undefined;
export function loadAppModel(): Promise<TachiaiModel> {
  return loading ??= (async () => {
    const model: typeof import('../../../build/core/web/tachiai_model_web.js') =
      await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_model_web.js`);
    await model.default();
    return model;
  })().catch(error => { loading = undefined; throw error; });
}

// Supplies an already loaded build instead, for Node test runs of this
// source, which has no page to load the browser module from.
export function provideAppModel(model: TachiaiModel): void { loading = Promise.resolve(model); }
