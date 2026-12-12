import type { IpcMain, WebContents } from 'electron';
import { parseReplayPositionItems, parseReplayPositions } from '#shared/replay-position-record';
import { checkingModel } from './core.js';
import type { ReplayPositionStore } from './replay-position-store.js';
import { fromAppFrame } from './route-ipc.js';

// The replay positions bridge's channels. The preload (preload.cts) uses the same names.
export const REPLAY_POSITION_CHANNELS = {
  read: 'tachiai:replay-positions:read',
  record: 'tachiai:replay-positions:record',
  forget: 'tachiai:replay-positions:forget',
} as const;

const valid = (check: () => unknown): boolean => { try { check(); return true; } catch { return false; } };

// Registers the bridge's handlers. Like the routes bridge, every call is
// refused unless it comes from the app's top frame with exactly the expected
// arguments. The page reads, records or forgets the items it plays by their
// opaque keys; other items' positions never leave this process.
export function installReplayPositionIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, store: ReplayPositionStore): void {
  const handle = (channel: string, check: (args: unknown[]) => boolean, run: (args: any[]) => Promise<unknown>) =>
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !check(args)) throw Error('Refused');
      return run(args);
    });
  handle(REPLAY_POSITION_CHANNELS.read, args => args.length === 1 && valid(() => parseReplayPositionItems(checkingModel(), args[0], true)),
    ([items]) => store.read(items));
  handle(REPLAY_POSITION_CHANNELS.record, args => args.length === 1 && valid(() => parseReplayPositions(checkingModel(), args[0])),
    ([positions]) => store.record(positions));
  handle(REPLAY_POSITION_CHANNELS.forget, args => args.length === 1 && valid(() => parseReplayPositionItems(checkingModel(), args[0])),
    ([items]) => store.forget(items));
}
