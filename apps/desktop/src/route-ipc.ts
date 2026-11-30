import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { RouteSessions } from './route-sessions.js';
import type { RouteStore } from './route-store.js';
import { appFrameSender, validRouteId, validRouteName, validRouteProvider, validRouteText } from './policy.js';

// The routes bridge's channels. The preload (preload.cts) uses the same names.
export const ROUTE_CHANNELS = {
  list: 'tachiai:routes:list',
  add: 'tachiai:routes:add',
  remove: 'tachiai:routes:remove',
  start: 'tachiai:routes:start',
  stop: 'tachiai:routes:stop',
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
export function installRouteIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, store: RouteStore, sessions: RouteSessions): void {
  const handle = (channel: string, valid: (args: unknown[]) => boolean, run: (sender: WebContents, args: any[]) => Promise<unknown>) =>
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !valid(args)) throw Error('Refused');
      return run(event.sender, args);
    });
  handle(ROUTE_CHANNELS.list, args => args.length === 0, () => store.list());
  handle(ROUTE_CHANNELS.add, args => args.length === 2 && validRouteName(args[0]) && validRouteText(args[1]),
    (_sender, [name, text]) => store.add(name, text));
  handle(ROUTE_CHANNELS.remove, args => args.length === 1 && validRouteId(args[0]), (_sender, [id]) => store.remove(id));
  handle(ROUTE_CHANNELS.start, args => args.length === 2 && validRouteProvider(args[0]) && validRouteId(args[1]),
    async (sender, [provider, routeId]) => {
      const token = await sessions.start(sender.id, provider, routeId);
      return token ? { ok: true, token } : { ok: false };
    });
  handle(ROUTE_CHANNELS.stop, args => args.length === 1 && validRouteId(args[0]),
    async (sender, [token]) => ({ ok: await sessions.stop(sender.id, token) }));
}
