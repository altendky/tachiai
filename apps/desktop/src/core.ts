import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The shared Rust core for the main process: the Node build of the same wasm
// the interface uses (scripts/build-web-core.sh). Its functions take and
// return plain objects typed by the generated declarations. The route
// manager runs its route engine (route-manager.ts), and ABEMA renewal uses its
// account schedules (abema-account.ts).
export type TachiaiCore = typeof import('../../../build/core/node/tachiai_core_web.js');

const here = dirname(fileURLToPath(import.meta.url));

// Packaged apps carry it in the app archive beside dist/ (electron-builder.yml);
// unpackaged runs and tests use the repository build.
export const coreDirectory = (packaged: boolean) =>
  packaged ? join(here, '..', 'core') : join(here, '..', '..', '..', 'build', 'core', 'node');

export function loadCore(directory = coreDirectory(false)): TachiaiCore {
  return createRequire(import.meta.url)(join(directory, 'tachiai_core_web.js')) as TachiaiCore;
}
