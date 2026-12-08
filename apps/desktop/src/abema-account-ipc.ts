import type { IpcMain, WebContents } from 'electron';
import { validAbemaInstanceId } from './abema-account-policy.js';
import type { AbemaAccounts } from './abema-account.js';
import { fromAppFrame } from './route-ipc.js';

const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The ABEMA account bridge's channels. The preload (preload.cts) uses the same names.
export const ABEMA_ACCOUNT_CHANNELS = {
  status: 'tachiai:abema-account:status',
  load: 'tachiai:abema-account:load',
  connect: 'tachiai:abema-account:connect',
  signInAgain: 'tachiai:abema-account:sign-in-again',
  cancel: 'tachiai:abema-account:cancel',
  finish: 'tachiai:abema-account:finish',
  check: 'tachiai:abema-account:check',
  forget: 'tachiai:abema-account:forget',
  remove: 'tachiai:abema-account:remove',
  myList: 'tachiai:abema-account:my-list',
  history: 'tachiai:abema-account:history',
  foreground: 'tachiai:abema-account:foreground',
  changed: 'tachiai:abema-account:changed',
} as const;

// Registers the bridge's handlers. Like the routes bridge, every call is
// refused unless it comes from the app's top frame with exactly one provider
// instance id. Only UI state leaves; the account id and bearer never do.
export function installAbemaAccountIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, accounts: AbemaAccounts): void {
  const handle = (channel: string, run: (instanceId: string) => unknown) => ipc.handle(channel, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 1 || !validAbemaInstanceId(args[0])) throw Error('Refused');
    return run(args[0]);
  });
  const started = (work: Promise<boolean>) => { void work.catch(() => {}); return { ok: true }; };
  handle(ABEMA_ACCOUNT_CHANNELS.status, id => accounts.status(id));
  // Each action starts and returns at once; its progress arrives as changes.
  handle(ABEMA_ACCOUNT_CHANNELS.load, id => started(accounts.check(id, true)));
  handle(ABEMA_ACCOUNT_CHANNELS.check, id => started(accounts.check(id)));
  handle(ABEMA_ACCOUNT_CHANNELS.connect, id => started(accounts.connect(id)));
  handle(ABEMA_ACCOUNT_CHANNELS.signInAgain, id => started(accounts.connect(id, true)));
  handle(ABEMA_ACCOUNT_CHANNELS.forget, id => started(accounts.forget(id)));
  // The app deleted this provider instance.
  handle(ABEMA_ACCOUNT_CHANNELS.remove, async id => ({ ok: await accounts.remove(id) }));
  handle(ABEMA_ACCOUNT_CHANNELS.cancel, id => ({ ok: accounts.cancel(id) }));
  // Finish connection (#1249): verifies a captured grant nothing else verifies.
  handle(ABEMA_ACCOUNT_CHANNELS.finish, id => ({ ok: accounts.finish(id) }));
  // The app's page was hidden (false) or shown again (true), as Android's
  // account section leaves and returns to the foreground (#1245).
  ipc.handle(ABEMA_ACCOUNT_CHANNELS.foreground, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 1 || typeof args[0] !== 'boolean') throw Error('Refused');
    accounts.setForeground(args[0]); return { ok: true };
  });
  // One page of My List or History: the instance id and null, or the
  // previous page's single-use token. Only entries' public identities and
  // titles leave.
  for (const kind of ['myList', 'history'] as const) ipc.handle(ABEMA_ACCOUNT_CHANNELS[kind], (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 2 || !validAbemaInstanceId(args[0]) ||
      args[1] !== null && (typeof args[1] !== 'string' || !TOKEN.test(args[1]))) throw Error('Refused');
    return accounts[kind](args[0], args[1] as string | null);
  });
}
