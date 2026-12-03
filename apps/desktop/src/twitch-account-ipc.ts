import type { IpcMain, WebContents } from 'electron';
import { validateTwitchAppGrant, validateTwitchAppStored, validTwitchAppInstance, validTwitchAppRevision } from '#shared/twitch-app-grant';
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

const checked = (check: () => unknown): boolean => { try { check(); return true; } catch { return false; } };

// Registers the bridge's handlers. Like the routes bridge, every call is
// refused unless it comes from the app's top frame with exactly the expected
// arguments: one provider instance id, and for a replacement the expected
// revision and a grant the shared record rules accept. The page reads and
// writes one instance's record at a time; Twitch requests stay in the page.
// After a change, the instance id (only) goes to the other app windows, as
// the browser's BroadcastChannel tells its other tabs.
export function installTwitchAccountIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, store: TwitchAccountStore): void {
  const handle = (channel: string, valid: (args: unknown[]) => boolean, run: (args: any[]) => Promise<TwitchAccountResult<unknown>>, changes = false) =>
    ipc.handle(channel, async (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !validTwitchAppInstance(args[0]) || !valid(args)) throw Error('Refused');
      const result = await run(args);
      if (changes && result.ok && result.value !== null && result.value !== 'kept')
        for (const contents of appWindows) if (contents !== event.sender && isAppUrl(contents.getURL())) contents.send(TWITCH_ACCOUNT_CHANNELS.changed, args[0]);
      return result;
    });
  handle(TWITCH_ACCOUNT_CHANNELS.read, args => args.length === 1, ([id]) => store.read(id));
  handle(TWITCH_ACCOUNT_CHANNELS.replace, args => args.length === 3 && (args[1] === null || validTwitchAppRevision(args[1])) &&
    (args[2] === null || checked(() => validateTwitchAppGrant(args[2]))), ([id, revision, grant]) => store.replace(id, revision, grant), true);
  handle(TWITCH_ACCOUNT_CHANNELS.clear, args => args.length === 1, ([id]) => store.clear(id), true);
  handle(TWITCH_ACCOUNT_CHANNELS.migrate, args => args.length === 2 && checked(() => validateTwitchAppStored(args[1], args[0] as string)),
    ([id, record]) => store.migrate(id, record), true);
}
