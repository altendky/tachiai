import type { IpcMain, WebContents } from 'electron';
import { validAbemaInstanceId } from './abema-account-policy.js';
import { canonicalId } from './core.js';
import type { AbemaPlaybackAccounts } from './abema-playback-account.js';
import { fromAppFrame } from './route-ipc.js';

// The ABEMA playback account bridge's channels (#1856). The preload
// (preload.cts) uses the same names.
export const ABEMA_PLAYBACK_CHANNELS = {
  readiness: 'tachiai:abema-playback:readiness',
  cancel: 'tachiai:abema-playback:cancel',
  acquire: 'tachiai:abema-playback:acquire',
  program: 'tachiai:abema-playback:program',
  slot: 'tachiai:abema-playback:slot',
  release: 'tachiai:abema-playback:release',
  renewing: 'tachiai:abema-playback:renewing',
  ended: 'tachiai:abema-playback:ended',
} as const;

// A language tag and a time zone, as the page's guest names them for its
// media token; the core's request grammar decides the rest.
const LANGUAGE = /^[A-Za-z0-9-]{1,35}$/, TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,128}$/;
// Broadcast slot and channel identities; the core decides the rest.
const IDENTITY = /^[A-Za-z0-9_-]{1,64}$/, EPISODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Registers the bridge's handlers. Every call is refused unless it comes from
// the app's top frame with exactly its bounded arguments. Only the user ID,
// the bearer's device ID and the media token leave, with an opaque lease;
// the bearer never does.
export function installAbemaPlaybackIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, accounts: AbemaPlaybackAccounts): void {
  // A readiness check in progress, by the page's token, so the page can end it.
  const checks = new Map<string, AbortController>();
  // Each page's lease owner: how it is told a lease ended, and the signal a
  // reload or close aborts, which drops its leases and any still being made.
  const owners = new Map<WebContents, { told: (lease: string) => void; gone: AbortController }>();
  const owner = (sender: WebContents) => {
    let current = owners.get(sender);
    if (!current) {
      const told = (lease: string) => { if (!sender.isDestroyed()) sender.send(ABEMA_PLAYBACK_CHANNELS.ended, lease); };
      const made = current = { told, gone: new AbortController() };
      owners.set(sender, made);
      const drop = () => { made.gone.abort(); accounts.releaseAll(told); if (owners.get(sender) === made) owners.delete(sender); };
      sender.once('destroyed', drop);
      sender.once('did-navigate', drop);
    }
    return current;
  };
  // At most this many readiness checks wait at once.
  const MAXIMUM_CHECKS = 8;
  ipc.handle(ABEMA_PLAYBACK_CHANNELS.readiness, async (event, ...args: unknown[]) => {
    const [instanceId, token] = args;
    if (!fromAppFrame(event, appWindows) || args.length !== 2 || !validAbemaInstanceId(instanceId) || !canonicalId(token) || checks.has(token) ||
      checks.size >= MAXIMUM_CHECKS)
      throw Error('Refused');
    const controller = new AbortController(), sender = event.sender;
    checks.set(token, controller);
    try {
      return { readiness: await accounts.readiness(instanceId, controller.signal, () => {
        if (!sender.isDestroyed()) sender.send(ABEMA_PLAYBACK_CHANNELS.renewing, token);
      }) };
    } finally { checks.delete(token); }
  });
  ipc.handle(ABEMA_PLAYBACK_CHANNELS.cancel, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 1 || !canonicalId(args[0])) throw Error('Refused');
    checks.get(args[0])?.abort(); return { ok: true };
  });
  ipc.handle(ABEMA_PLAYBACK_CHANNELS.acquire, async (event, ...args: unknown[]) => {
    const [instanceId, language, timeZone] = args;
    if (!fromAppFrame(event, appWindows) || args.length !== 3 || !validAbemaInstanceId(instanceId) ||
      typeof language !== 'string' || !LANGUAGE.test(language) || typeof timeZone !== 'string' || !TIME_ZONE.test(timeZone)) throw Error('Refused');
    // The page's own abort ends the lease through release; a page that goes
    // away drops its leases, and a lease made after that is released at once.
    const { told, gone } = owner(event.sender);
    const answer = await accounts.acquire(instanceId, language, timeZone, gone.signal, told);
    if (gone.signal.aborted) { if (answer.kind === 'account') accounts.release(answer.lease); throw Error('Refused'); }
    return answer;
  });
  ipc.handle(ABEMA_PLAYBACK_CHANNELS.program, (event, ...args: unknown[]) => {
    const [lease, episodeId] = args;
    if (!fromAppFrame(event, appWindows) || args.length !== 2 || !canonicalId(lease) || typeof episodeId !== 'string' || !EPISODE.test(episodeId))
      throw Error('Refused');
    return accounts.program(lease, episodeId);
  });
  ipc.handle(ABEMA_PLAYBACK_CHANNELS.slot, (event, ...args: unknown[]) => {
    const [lease, channelId, slotId] = args;
    if (!fromAppFrame(event, appWindows) || args.length !== 3 || !canonicalId(lease) || typeof channelId !== 'string' || !IDENTITY.test(channelId) ||
      typeof slotId !== 'string' || !IDENTITY.test(slotId)) throw Error('Refused');
    return accounts.slot(lease, channelId, slotId);
  });
  ipc.handle(ABEMA_PLAYBACK_CHANNELS.release, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 1 || !canonicalId(args[0])) throw Error('Refused');
    return { ok: accounts.release(args[0]) };
  });
}
