import type { IpcMain, WebContents } from 'electron';
import { twitchAppDocumentLimit, validTwitchAppInstance, validTwitchAppRevision } from '#shared/twitch-app-grant';
import { checkingModel } from './core.js';
import { isAppUrl } from './policy.js';
import { fromAppFrame } from './route-ipc.js';
import type { TwitchAccountResult, TwitchAccountStore } from './twitch-account-store.js';

// The Twitch account bridge's channels. The preload (preload.cts) uses the same names.
export const TWITCH_ACCOUNT_CHANNELS = {
  read: 'tachiai:twitch-account:read',
  replace: 'tachiai:twitch-account:replace',
  clear: 'tachiai:twitch-account:clear',
  migrate: 'tachiai:twitch-account:migrate',
  changed: 'tachiai:twitch-account:changed',
} as const;

// The former record's bound: the largest JSON the former store accepted.
const FORMER_LIMIT = 16384;
const formerSize = (value: unknown): boolean => { try { return JSON.stringify(value).length <= FORMER_LIMIT; } catch { return false; } };

// Registers the bridge's handlers. Like the routes bridge, every call is
// refused unless it comes from the app's top frame with exactly the expected
// arguments: one provider instance id, and for a replacement the expected
// revision and a document; the store checks every document with the shared
// model (#991). The page reads and
// writes one instance's record at a time; Twitch requests stay in the page.
// After a change, the instance id (only) goes to the other app windows, as
// the browser's BroadcastChannel tells its other tabs.
export function installTwitchAccountIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, store: TwitchAccountStore): void {
  const handle = (channel: string, valid: (args: unknown[]) => boolean, run: (args: any[]) => Promise<TwitchAccountResult<unknown>>, changes = false) =>
    ipc.handle(channel, async (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !validTwitchAppInstance(checkingModel(), args[0]) || !valid(args)) throw Error('Refused');
      const result = await run(args);
      if (changes && result.ok && result.value !== null && result.value !== 'kept')
        for (const contents of appWindows) if (contents !== event.sender && isAppUrl(contents.getURL())) contents.send(TWITCH_ACCOUNT_CHANNELS.changed, args[0]);
      return result;
    });
  handle(TWITCH_ACCOUNT_CHANNELS.read, args => args.length === 1, ([id]) => store.read(id));
  handle(TWITCH_ACCOUNT_CHANNELS.replace, args => args.length === 3 && (args[1] === null || validTwitchAppRevision(checkingModel(), args[1])) &&
    typeof args[2] === 'string' && args[2].length <= twitchAppDocumentLimit(checkingModel()), ([id, revision, document]) => store.replace(id, revision, document), true);
  handle(TWITCH_ACCOUNT_CHANNELS.clear, args => args.length === 1, ([id]) => store.clear(id), true);
  handle(TWITCH_ACCOUNT_CHANNELS.migrate, args => args.length === 2 && formerSize(args[1]),
    ([id, record]) => store.migrate(id, record), true);
}
