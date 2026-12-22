import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TachiaiModel } from '#shared/app-model';

// The shared Rust core for the main process: the Node builds of the same wasm
// modules the interface uses (scripts/build-web-core.sh). Their functions
// take and return plain objects typed by the generated declarations. The
// route manager runs the core's route engine (route-manager.ts), ABEMA renewal
// uses its account schedules (abema-account.ts), and the data model parses
// and restores saved routes (route-store.ts).
export type TachiaiCore = typeof import('../../../build/core/node/tachiai_core_web.js');
export type { TachiaiModel };

const here = dirname(fileURLToPath(import.meta.url));

// Packaged apps carry them in the app archive beside dist/ (electron-builder.yml);
// unpackaged runs and tests use the repository build.
export const coreDirectory = (packaged: boolean) =>
  packaged ? join(here, '..', 'core') : join(here, '..', '..', '..', 'build', 'core', 'node');

export function loadCore(directory = coreDirectory(false)): TachiaiCore {
  return createRequire(import.meta.url)(join(directory, 'tachiai_core_web.js')) as TachiaiCore;
}

// The model's directory main.ts names (the repository build until then, as
// in tests). A store built without its own loader reads the model from here,
// so the packaged app never looks for the repository build (#1918).
let modelDirectory: string | undefined, checkModel: TachiaiModel | undefined;
export function useModelDirectory(directory: string): void { modelDirectory = directory; }

export function loadModel(directory = modelDirectory ?? coreDirectory(false)): TachiaiModel {
  return createRequire(import.meta.url)(join(directory, 'tachiai_model_web.js')) as TachiaiModel;
}

// Whether `value` is the model's canonical lowercase UUID (is_canonical_uuid,
// #1500): a provider instance, route, revision or token id.
export const checkingModel = (): TachiaiModel => (checkModel ??= loadModel(modelDirectory));
export const canonicalId = (value: unknown): value is string =>
  typeof value === 'string' && checkingModel().isCanonicalUuid(value);
