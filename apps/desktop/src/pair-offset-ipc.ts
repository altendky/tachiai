import type { IpcMain, WebContents } from 'electron';
import { parsePairOffsetPreference, validPairOffsetKey, validPairOffsetLegacyKey } from '#shared/pair-offset-record';
import { checkingModel } from './core.js';
import type { PairOffsetStore } from './pair-offset-store.js';
import { fromAppFrame } from './route-ipc.js';

// The pair offsets bridge's channels. The preload (preload.cts) uses the same names.
export const PAIR_OFFSET_CHANNELS = {
  read: 'tachiai:pair-offsets:read',
  save: 'tachiai:pair-offsets:save',
} as const;

const preference = (value: unknown): boolean => { try { parsePairOffsetPreference(checkingModel(), value); return true; } catch { return false; } };

// Registers the bridge's handlers. Like the routes bridge, every call is
// refused unless it comes from the app's top frame with exactly the expected
// arguments. The page reads or saves one pair's record by its opaque key (a
// read may add the pair's former key, drift 18); the other pairs' records
// never leave this process.
export function installPairOffsetIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, store: PairOffsetStore): void {
  const handle = (channel: string, valid: (args: unknown[]) => boolean, run: (args: any[]) => Promise<unknown>) =>
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !valid(args)) throw Error('Refused');
      return run(args);
    });
  handle(PAIR_OFFSET_CHANNELS.read, args => (args.length === 1 || (args.length === 2 && validPairOffsetLegacyKey(checkingModel(), args[1]))) &&
    validPairOffsetKey(checkingModel(), args[0]), args => store.read(...args as [string]));
  handle(PAIR_OFFSET_CHANNELS.save, args => args.length === 2 && validPairOffsetKey(checkingModel(), args[0]) && preference(args[1]),
    ([key, value]) => store.save(key, value));
}
