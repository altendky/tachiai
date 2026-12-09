import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { RunEvent } from '#shared/route-engine-host';
import type { RouteManager } from './route-manager.js';
import type { RouteStore } from './route-store.js';
import {
  appFrameSender, validRouteId, validRouteInstances, validRouteNumber, validRouteProvider, validRouteText, validRunEvent,
  validRunFeeds, validStartupInstances, type PageEventCore, type RouteLimitModel,
} from './policy.js';

// The routes bridge's channels. The preload (preload.cts) uses the same names.
export const ROUTE_CHANNELS = {
  list: 'tachiai:routes:list',
  add: 'tachiai:routes:add',
  remove: 'tachiai:routes:remove',
  kinds: 'tachiai:routes:kinds',
  settings: 'tachiai:routes:settings',
  ready: 'tachiai:routes:ready',
  current: 'tachiai:routes:current',
  evidence: 'tachiai:routes:evidence',
  advance: 'tachiai:routes:advance',
  bind: 'tachiai:routes:bind',
  check: 'tachiai:routes:check',
  unbind: 'tachiai:routes:unbind',
  startup: 'tachiai:routes:startup',
  cancel: 'tachiai:routes:cancel',
  play: 'tachiai:routes:play',
  event: 'tachiai:routes:event',
  stop: 'tachiai:routes:stop',
  changed: 'tachiai:routes:changed',
  progress: 'tachiai:routes:progress',
  run: 'tachiai:routes:run',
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
//
// The page reports its provider instances' ordered routes; main's route
// engine (route-manager.ts) decides which route carries each provider. The
// page waits for a provider's route, binds an account or catalog operation to
// it, runs Watch's startup walk with its status lines, and reports its
// playback run's feed events, receiving the run's effects and each feed's
// route line on the run channel. A window's startups, runs and bindings end
// when its page navigates or reloads, its renderer is gone, or it is
// destroyed.
export function installRouteIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, store: RouteStore, routes: RouteManager,
  core: PageEventCore, model: () => RouteLimitModel): void {
  const watched = new WeakSet<WebContents>();
  const startups = new Map<string, AbortController>();
  const owner = (sender: WebContents) => {
    const prefix = `${sender.id}/`;
    if (!watched.has(sender)) {
      watched.add(sender);
      const release = () => {
        for (const [key, controller] of startups) if (key.startsWith(prefix)) { controller.abort(); startups.delete(key); }
        routes.release(prefix);
      };
      sender.on('did-navigate', release);
      sender.on('render-process-gone', release);
      sender.once('destroyed', release);
    }
    return prefix;
  };
  const send = (sender: WebContents, channel: string, value: unknown) => { if (!sender.isDestroyed()) sender.send(channel, value); };
  const handle = (channel: string, valid: (args: unknown[]) => boolean, run: (sender: WebContents, args: any[]) => Promise<unknown>) =>
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !valid(args)) throw Error('Refused');
      return run(event.sender, args);
    });
  handle(ROUTE_CHANNELS.list, args => args.length === 0, () => store.list());
  handle(ROUTE_CHANNELS.kinds, args => args.length === 0, async () => [...routes.kinds]);
  handle(ROUTE_CHANNELS.add, args => args.length === 2 && store.validName(args[0]) && validRouteText(model(), args[1]),
    (_sender, [name, text]) => store.add(name, text));
  handle(ROUTE_CHANNELS.remove, args => args.length === 1 && validRouteId(args[0]), (_sender, [id]) => store.remove(id));
  handle(ROUTE_CHANNELS.settings, args => args.length === 1 && validRouteInstances(model(), args[0]),
    async (_sender, [instances]) => { await routes.settings(instances); return { ok: true }; });
  handle(ROUTE_CHANNELS.ready, args => args.length === 1 && validRouteProvider(args[0]),
    async (_sender, [provider]) => ({ ok: await routes.ready(provider) }));
  handle(ROUTE_CHANNELS.current, args => args.length === 0,
    async () => ({ ...routes.current(), walks: routes.walkStatuses(), stopping: routes.routesStopping(),
      cleanupUnconfirmed: routes.routeCleanupUnconfirmed() }));
  // A failed provider read's transport evidence: the provider's network
  // error since the read began (a wall-clock time), never its URL.
  handle(ROUTE_CHANNELS.evidence, args => args.length === 2 && validRouteProvider(args[0]) && validRouteNumber(args[1]),
    async (_sender, [provider, since]) => ({ ok: true, evidence: await routes.readEvidence(provider, since) }));
  // That read showed its route unavailable: main walks on from the instance's next route.
  handle(ROUTE_CHANNELS.advance, args => args.length === 3 && validRouteId(args[0]) && validRouteProvider(args[1]) && validRouteNumber(args[2]),
    async (_sender, [instanceId, provider, ordinal]) => ({ ok: routes.advance(instanceId, provider, ordinal) }));
  handle(ROUTE_CHANNELS.bind, args => args.length === 2 && validRouteId(args[0]) && validRouteProvider(args[1]), async (sender, [instanceId, provider]) => {
    const binding = await routes.bind(owner(sender), instanceId, provider);
    return binding === undefined ? { ok: false } : { ok: true, binding };
  });
  handle(ROUTE_CHANNELS.check, args => args.length === 1 && validRouteNumber(args[0]),
    async (sender, [binding]) => ({ ok: await routes.check(owner(sender), binding) }));
  handle(ROUTE_CHANNELS.unbind, args => args.length === 1 && validRouteNumber(args[0]),
    async (sender, [binding]) => { routes.unbind(owner(sender), binding); return { ok: true }; });
  // Watch's startup under a token the page chooses; its status lines arrive
  // on the progress channel with the same token.
  handle(ROUTE_CHANNELS.startup, args => args.length === 2 && validRouteId(args[0]) && validStartupInstances(core, args[1]), async (sender, [token, instances]) => {
    const key = owner(sender) + token;
    if (startups.has(key)) return { ok: false };
    const controller = new AbortController();
    startups.set(key, controller);
    // The answer repeats every status line, which the page may otherwise
    // read only after the answer.
    const progress: unknown[] = [];
    try {
      const scopes = await routes.startup(key, instances, (instanceId, status, final) => {
        const line = { startup: token, instanceId, status, final };
        progress.push(line); send(sender, ROUTE_CHANNELS.progress, line);
      }, controller.signal);
      return { ok: scopes !== undefined, progress };
    } finally { if (startups.get(key) === controller) startups.delete(key); }
  });
  // Stop during startup, or a finished startup that will not play.
  handle(ROUTE_CHANNELS.cancel, args => args.length === 1 && validRouteId(args[0]), async (sender, [token]) => {
    const key = owner(sender) + token;
    startups.get(key)?.abort(); startups.delete(key);
    routes.release(key);
    return { ok: true };
  });
  // The run's effects and route lines may arrive before this answer.
  handle(ROUTE_CHANNELS.play, args => args.length === 2 && validRouteId(args[0]) && validRunFeeds(core, args[1]), async (sender, [token, feeds]) => {
    const prefix = owner(sender);
    const run = routes.play(prefix, prefix + token, feeds, id => ({
      effects: effects => send(sender, ROUTE_CHANNELS.run, { run: id, effects }),
      feeds: views => send(sender, ROUTE_CHANNELS.run, { run: id, feeds: views }),
    }));
    return run === undefined ? { ok: false } : { ok: true, run };
  });
  handle(ROUTE_CHANNELS.event, args => args.length === 2 && validRouteNumber(args[0]) && validRunEvent(core, args[1]),
    async (sender, [run, event]) => ({ ok: routes.event(owner(sender), run, event as RunEvent) }));
  handle(ROUTE_CHANNELS.stop, args => args.length === 1 && validRouteNumber(args[0]),
    async (sender, [run]) => { routes.stopPlayback(owner(sender), run); return { ok: true }; });
}
