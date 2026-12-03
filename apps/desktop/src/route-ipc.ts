import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { RouteManager } from './route-manager.js';
import type { RouteStore } from './route-store.js';
import { appFrameSender, validRouteAssignments, validRouteId, validRouteName, validRouteProvider, validRouteText } from './policy.js';

// The routes bridge's channels. The preload (preload.cts) uses the same names.
export const ROUTE_CHANNELS = {
  list: 'tachiai:routes:list',
  add: 'tachiai:routes:add',
  remove: 'tachiai:routes:remove',
  assign: 'tachiai:routes:assign',
  ready: 'tachiai:routes:ready',
  kinds: 'tachiai:routes:kinds',
  hold: 'tachiai:routes:hold',
  release: 'tachiai:routes:release',
  changed: 'tachiai:routes:changed',
} as const;

// Only the main frame of one of the app's own windows, at the app origin.
export function fromAppFrame(event: IpcMainInvokeEvent, appWindows: ReadonlySet<WebContents>): boolean {
  const frame = event.senderFrame, main = event.sender.mainFrame;
  return appFrameSender(frame ? { url: frame.url, origin: frame.origin,
    top: frame.parent === null && frame.processId === main.processId && frame.routingId === main.routingId } : undefined,
  appWindows.has(event.sender));
}

// Registers the bridge's handlers. Every call is refused unless it comes from
// the app's top frame and has exactly the expected, bounded arguments. Saved
// routes leave as summaries only; private configuration stays in this process.
// The page reports which route each provider uses, and may wait for one.
// Its playback holds a provider's current route under a playback session id
// it chooses; a window's holds are released when its page navigates or
// reloads, its renderer is gone, or it is destroyed, so none outlives it.
export function installRouteIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, store: RouteStore, routes: RouteManager): void {
  const watched = new WeakSet<WebContents>();
  const owner = (sender: WebContents, session: string) => {
    const prefix = `${sender.id}/`;
    if (!watched.has(sender)) {
      watched.add(sender);
      const release = () => { void routes.releaseAll(prefix); };
      sender.on('did-navigate', release);
      sender.on('render-process-gone', release);
      sender.once('destroyed', release);
    }
    return prefix + session;
  };
  const target = (value: unknown) => value === 'system' || validRouteId(value);
  const handle = (channel: string, valid: (args: unknown[]) => boolean, run: (sender: WebContents, args: any[]) => Promise<unknown>) =>
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !valid(args)) throw Error('Refused');
      return run(event.sender, args);
    });
  handle(ROUTE_CHANNELS.list, args => args.length === 0, () => store.list());
  handle(ROUTE_CHANNELS.kinds, args => args.length === 0, async () => [...routes.kinds]);
  handle(ROUTE_CHANNELS.add, args => args.length === 2 && validRouteName(args[0]) && validRouteText(args[1]),
    (_sender, [name, text]) => store.add(name, text));
  handle(ROUTE_CHANNELS.remove, args => args.length === 1 && validRouteId(args[0]), (_sender, [id]) => store.remove(id));
  handle(ROUTE_CHANNELS.assign, args => args.length === 1 && validRouteAssignments(args[0]),
    async (_sender, [assignments]) => { await routes.assign({ abema: assignments.abema, twitch: assignments.twitch }); return { ok: true }; });
  handle(ROUTE_CHANNELS.ready, args => args.length === 2 && validRouteProvider(args[0]) && validRouteId(args[1]),
    async (_sender, [provider, routeId]) => ({ ok: await routes.ready(provider, routeId) }));
  handle(ROUTE_CHANNELS.hold, args => args.length === 3 && validRouteId(args[0]) && validRouteProvider(args[1]) && target(args[2]),
    async (sender, [session, provider, route]) => ({ ok: await routes.hold(owner(sender, session), provider, route) }));
  handle(ROUTE_CHANNELS.release, args => (args.length === 1 || args.length === 2 && validRouteProvider(args[1])) && validRouteId(args[0]),
    async (sender, [session, provider]) => { await routes.release(owner(sender, session), provider); return { ok: true }; });
}
