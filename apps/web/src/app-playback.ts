import type { AppPlayback, AppWatchStartup } from './app-main';
import { sameResource, serviceTitle, streamTitle, type AppChoice, type AppConfiguredSource, type AppService, type AppSide } from './app-config';
import { createAppViewer, type AppViewer } from './app-viewer';
import { appSourceId, AppQualityStore } from './app-quality-store';
import { TwitchProviderPlayer, type TwitchFeedRetirement } from './twitch-provider-player';
import type { TwitchAppAccountReason } from './twitch-app-account';
import { prepareTwitchAppSource } from './twitch-app-source';
import type { TwitchAccountRequests } from './twitch-app-catalog';
import { abemaAppRuntimeAvailable } from './abema-app-runtime';
import { abemaAppResourceScope } from './abema-app-scope';
import { prepareAbemaAppLive, prepareAbemaAppReplay } from './abema-app-guest';
import { AbemaProviderFrame } from './abema-provider-frame';
import { PlaybackFailureError } from './playback-failure';
import { PairOffsetIdentity, type PairOffsetFeed, type PairOffsetStore } from './pair-offset';
import type { QualityDefaults, QualityStore } from './quality-store';
import type { ReplayPositionStore } from './replay-position-record';

// One selected feed: its configured item (base) and what it plays. A
// collection plays the episode chosen under it (#550), with its own viewer
// identity, so one collection can feed A and B with different episodes.
interface Feed { id: string; base: AppConfiguredSource; source: AppConfiguredSource }

export interface AppPlaybackAccount extends TwitchAccountRequests {
  current(): boolean;
  onInvalidated(changed: () => void): () => void;
  // Only the closed reason is read, for the viewer's Status diagnostics.
  observe?(): { reason?: TwitchAppAccountReason };
}
export interface AppPlaybackAccounts {
  get(instanceId: string): AppPlaybackAccount | undefined;
  subscribe(changed: () => void): () => void;
  retain?(instanceId: string): () => void;
}

// Imported routes the app can run itself (the desktop app). A browser has
// none, so only the system network is available there.
export interface AppPlaybackRoutes {
  usable(routeId: string): boolean;
  ready(service: AppService, routeId: string): Promise<boolean>;
  subscribe(changed: () => void): () => void;
  // Playback holds each provider's route from Watch until its feeds stop, so
  // route changes wait for the next Watch (DesktopAppRoutes.hold).
  hold?(session: string, service: AppService, route: string): Promise<boolean>;
  release?(session: string, service?: AppService): void;
  // Saved routes' display names, for the viewer's Status route lines.
  summaries?(): Promise<readonly { id: string; name: string }[]>;
}

const stoppable = (ready: Promise<boolean>, signal?: AbortSignal) => !signal ? ready : new Promise<boolean>(resolve => {
  if (signal.aborted) { resolve(false); return; }
  signal.addEventListener('abort', () => resolve(false), { once: true }); void ready.then(resolve, () => resolve(false));
});

export class BrowserAppPlayback implements AppPlayback {
  private viewer?: AppViewer;
  private failedCleanup = false;
  private active = false;
  private abemaReady = false;
  private abemaConfigured = false;
  private abemaProbe?: Promise<void>;
  private abemaRetry?: ReturnType<typeof setTimeout>;
  private readonly page = new AbortController();
  private configurationChanged?: (sources: readonly AppConfiguredSource[] | undefined) => void;
  private readonly listeners = new Set<() => void>();
  // Remembered pair offsets (#897) and replay positions (#655 part 2): the
  // desktop app's stores, or the browser's.
  constructor(private readonly accounts: AppPlaybackAccounts, private readonly routes?: AppPlaybackRoutes,
    private readonly offsets?: PairOffsetStore, private readonly positions?: ReplayPositionStore) {
    window.addEventListener('pagehide', () => { this.page.abort(); clearTimeout(this.abemaRetry); }, { once: true });
  }
  private changed = () => { for (const listener of this.listeners) listener(); };
  configChanged(sources: readonly AppConfiguredSource[] | undefined) {
    this.abemaConfigured = sources?.some(source => source.service === 'abema') === true;
    this.probeAbema();
    this.configurationChanged?.(sources);
  }
  // The runtime is checked once ABEMA is configured, after its route is
  // reported: the desktop app fetches the pinned files then, through that
  // route (#886). A failed check is retried a few times while ABEMA stays
  // configured, since a route may take a while to start.
  private probeAbema(attempt = 0) {
    if (this.abemaReady || this.abemaProbe || !this.abemaConfigured || this.page.signal.aborted) return;
    clearTimeout(this.abemaRetry); this.abemaRetry = undefined;
    this.abemaProbe = abemaAppRuntimeAvailable({ signal: this.page.signal }).then(ready => {
      this.abemaProbe = undefined;
      if (ready) { this.abemaReady = true; this.changed(); }
      else if (attempt < 3 && !this.page.signal.aborted) this.abemaRetry = setTimeout(() => this.probeAbema(attempt + 1), 30000);
    });
  }
  subscribe(changed: () => void) {
    this.listeners.add(changed); const off = this.accounts.subscribe(changed), offRoutes = this.routes?.subscribe(changed);
    return () => { this.listeners.delete(changed); off(); offRoutes?.(); };
  }
  // Android's recovery category once players could not confirm cleanup.
  recovery(): string | undefined {
    return this.failedCleanup || this.viewer?.blocked ? 'PLAYBACK_CLEANUP_UNCONFIRMED' : undefined;
  }
  // Whether a configured resource is one this app plays, as Android's
  // supportedConfigured* checks. Accounts, routes and the ABEMA runtime are
  // checked after Watch, in the feeds' startup, as on Android.
  available(source: AppConfiguredSource): boolean {
    if (source.service === 'abema') {
      // Episodes, live channels and broadcast slots ("channelId/slotId", #885).
      // Whether a channel or slot is DRM, open or airing is only known when
      // its feed is prepared, which then refuses it as Android does.
      const { kind, intent, identity } = source.resource, id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
      return (kind === 'episode' && intent === 'VIDEO' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(identity) ||
        kind === 'channel' && intent === 'CHANNEL' && id.test(identity) ||
        kind === 'slot' && intent === 'BROADCAST' && identity.split('/').length === 2 && identity.split('/').every(part => id.test(part)));
    }
    return (source.resource.kind === 'video' && source.resource.intent === 'VIDEO' && /^[1-9][0-9]{0,31}$/.test(source.resource.identity) ||
      source.resource.kind === 'channel' && source.resource.intent === 'CHANNEL' && /^[a-z0-9_]{1,64}$/.test(source.resource.identity) ||
      source.resource.kind === 'broadcaster' && source.resource.intent === 'CHANNEL' && /^[1-9][0-9]{0,31}$/.test(source.resource.identity));
  }
  async watch(selection: Record<AppSide, AppChoice | null>, sources: readonly AppConfiguredSource[], startup?: AppWatchStartup): Promise<void> {
    if (this.active || this.failedCleanup || this.viewer?.blocked) throw Error('Viewer unavailable.');
    const chosen = (side: AppSide): Feed | undefined => {
      const choice = selection[side], base = choice ? sources.find(source => source.instanceId === choice.instanceId && source.id === choice.itemId) : undefined;
      if (!choice || !base) return undefined;
      if (base.resource.intent !== 'COLLECTION') return { id: appSourceId(base), base, source: base };
      const episode = choice.episode;
      if (!episode || !sameResource(episode.collection, base.resource)) return undefined;
      return { id: `${base.instanceId}:${crypto.randomUUID()}`, base,
        source: { ...structuredClone(base), resource: structuredClone(episode.episode), title: episode.title } };
    };
    // One feed may play alone, as on Android (#888); the empty slot gets no
    // player, preparation or route.
    const a = chosen('A'), b = chosen('B'), feeds = [a, b].filter(feed => feed !== undefined);
    if (!feeds.length || selection.A && (!a || !this.available(a.source)) || selection.B && (!b || !this.available(b.source))) throw Error('Selected stream unavailable.');
    // A desktop route carries all of its provider's hosts for the whole app,
    // so both feeds of one provider must use the same first route.
    const plan = new Map<AppService, string>();
    for (const { source } of feeds) {
      const route = source.routes[0], prior = plan.get(source.service);
      if (prior !== undefined && prior !== route) { startup?.progress({ phase: 'routes-differ', service: source.service }); throw Error('Selected stream unavailable.'); }
      plan.set(source.service, route);
    }
    const catalogue = new Map(sources.map(source => [appSourceId(source), structuredClone(source)]));
    for (const feed of feeds) catalogue.set(feed.id, structuredClone(feed.source));
    const lifetime = new AbortController(), subscriptions: Array<() => void> = [];
    const feedOwners = new Map(feeds.map(feed => [feed.id, new AbortController()]));
    const retiredByAccount = new Set<string>();
    // An episode keeps its collection item's quality defaults.
    const bases = new Map(feeds.filter(feed => feed.id !== appSourceId(feed.base)).map(feed => [feed.id, appSourceId(feed.base)]));
    const saved = new AppQualityStore([...catalogue.keys()].filter(id => !bases.has(id)));
    const aliased = (defaults: QualityDefaults) => {
      const result = { ...defaults }; for (const [id, base] of bases) if (defaults[base]) result[id] = defaults[base]; return result;
    };
    const store: QualityStore & { close(): Promise<void> } = { read: async () => aliased(await saved.read()),
      save: async (id, kind, request) => aliased(await saved.save(bases.get(id) ?? id, kind, request)),
      subscribe: changed => saved.subscribe(changed), close: () => saved.close() };
    // A Twitch feed without a connected account fails in the viewer, as on Android.
    const accountOwners = new Map(feeds.filter(feed => feed.source.service === 'twitch').flatMap(({ source }) => {
      const account = this.accounts.get(source.instanceId); return account ? [[source.instanceId, account] as const] : [];
    }));
    const releases = [...accountOwners.keys()].map(id => this.accounts.retain?.(id));
    this.active = true;
    const current = () => !lifetime.signal.aborted;
    this.configurationChanged = updated => {
      for (const { id, base } of feeds) {
        const replacement = updated?.find(candidate => appSourceId(candidate) === appSourceId(base));
        // Native public deletion does not revoke an already-running session.
        // A changed captured route/resource or unreadable setup cannot grant IO.
        if (updated === undefined || replacement && (JSON.stringify(replacement.routes) !== JSON.stringify(base.routes) ||
            JSON.stringify(replacement.resource) !== JSON.stringify(base.resource))) feedOwners.get(id)!.abort();
      }
    };
    const retire = async () => { lifetime.abort(); this.configurationChanged = undefined; for (const off of subscriptions.splice(0)) off(); };
    let entered = false;
    // Status names each feed's route (#732): its configured display name, or
    // System network. Playback keeps its first route until the viewer stops.
    const routeNames = new Map<string, string>();
    for (const { id, source } of feeds) if (source.routes[0] === 'system') routeNames.set(id, 'System network');
    if (feeds.some(({ source }) => source.routes[0] !== 'system')) void this.routes?.summaries?.().then(saved => {
      for (const { id, source } of feeds) {
        const name = saved.find(route => route.id === source.routes[0])?.name;
        if (name !== undefined) routeNames.set(id, name);
      }
    }, () => {});
    const header = document.querySelector<HTMLElement>('.app-header')!;
    const viewer = this.viewer = createAppViewer({
      sources: [...catalogue.entries()].map(([id, source]) => ({ id, kind: 'provider' as const, channel: source.resource.intent === 'CHANNEL',
        label: `${source.providerName}${source.providerName.toLowerCase().includes(serviceTitle(source.service).toLowerCase()) ? '' : ' · ' + serviceTitle(source.service)} · ${streamTitle(source, source.service)}` })),
      qualityStore: store,
      routeName: id => routeNames.get(id),
      ...(this.offsets ? { pairOffsets: { store: this.offsets, identity: selected => {
        const feed = (id: string): PairOffsetFeed => {
          const source = catalogue.get(id);
          if (!source) throw Error('Selected stream unavailable.');
          return { instanceId: source.instanceId, providerId: source.service, resourceKind: source.resource.kind,
            identity: source.resource.identity, intent: source.resource.intent, kind: source.resource.intent === 'VIDEO' ? 'REPLAY' : 'LIVE' };
        };
        return PairOffsetIdentity.forPair(feed(selected.A), feed(selected.B));
      } } } : {}),
      // Each item's public catalog identity, as Android's CatalogResource:
      // provider, resource kind, identity and intent; a VIDEO plays as a replay.
      ...(this.positions ? { replayPositions: { store: this.positions, item: id => {
        const source = catalogue.get(id);
        return source && { playback: source.resource.intent === 'VIDEO' ? 'replay' as const : 'live' as const,
          resource: { providerId: source.service, kind: source.resource.kind, identity: source.resource.identity, intent: source.resource.intent } };
      } } } : {}),
      // An account that is missing or no longer current fails its own feed.
      lifecycle: { canWatch: () => current(), retire },
      factory: (publicSource, core, changed) => {
        const source = catalogue.get(publicSource.id), account = source && accountOwners.get(source.instanceId);
        if (publicSource.kind !== 'provider' || !source || !current()) throw Error('Selected stream unavailable.');
        if (source.service === 'twitch' && !account) throw new PlaybackFailureError('Selected stream unavailable.', { stage: 'account', phase: 'setup', reason: 'login-missing' });
        const feedOwner = feedOwners.get(publicSource.id); if (!feedOwner) throw Error('Selected stream unavailable.');
        const owned = () => current() && !feedOwner.signal.aborted && (source.service !== 'twitch' || account?.current() === true);
        const signal = AbortSignal.any([lifetime.signal, feedOwner.signal]);
        if (source.service === 'abema') {
          const scope = abemaAppResourceScope(publicSource.id, source.resource);
          return new AbemaProviderFrame(publicSource, core, changed, requestSignal => {
            const options = { signal: AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]) };
            return scope.mode === 'live' ? prepareAbemaAppLive(scope, options) : prepareAbemaAppReplay(scope, options);
          }, { scope, signal, current: owned });
        }
        return new TwitchProviderPlayer(publicSource, core, changed, {
          resource: { kind: source.resource.intent === 'VIDEO' ? 'replay' : 'live', identity: source.resource.identity },
          signal, current: owned,
          retirement: (): TwitchFeedRetirement | undefined => {
            if (!retiredByAccount.has(publicSource.id) && account?.current() !== false) return { kind: 'cancelled' };
            const reason = account?.observe?.().reason;
            return { kind: 'account', ...(reason === undefined ? {} : { reason }) };
          },
          // Account validity is rechecked by each source request and provider
          // invalidation retires the presentation. No diagnostic viewing cutoff.
          remainingMs: () => owned() ? 30000 : 0,
          freshSource: (requestSignal, progress) => prepareTwitchAppSource(account!, source.resource, AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]), progress),
        });
      },
      onEnter: () => { entered = true; header.hidden = true; startup?.entered(); },
      onExit: result => { header.hidden = false; this.failedCleanup ||= !result.cleanupConfirmed; startup?.exited(); },
    });
    for (const [instanceId, account] of accountOwners) subscriptions.push(account.onInvalidated(() => {
      for (const { id, source } of feeds) if (source.instanceId === instanceId) { retiredByAccount.add(id); feedOwners.get(id)!.abort(); }
    }));
    // In the desktop app playback holds each provider's route, as an Android
    // playback run owns its route session: a route change or deletion waits
    // until the provider's feeds have all stopped, and none falls back to
    // System network meanwhile.
    const session = crypto.randomUUID(), routes = this.routes, held = new Set<AppService>();
    const releaseRoute = (service: AppService) => { if (held.delete(service)) routes?.release?.(session, service); };
    for (const service of plan.keys()) {
      const owners = feeds.filter(feed => feed.source.service === service).map(feed => feedOwners.get(feed.id)!);
      for (const owner of owners) owner.signal.addEventListener('abort', () => { if (owners.every(other => other.signal.aborted)) releaseRoute(service); }, { once: true });
    }
    try {
      // Each provider's imported route carries its traffic before any feed,
      // held for this playback. Only its first route is tried; Stop during
      // startup ends the wait.
      for (const [service, route] of plan) {
        const step = { service, route, count: feeds.find(feed => feed.source.service === service)!.source.routes.length };
        startup?.progress({ ...step, phase: 'trying' });
        if (routes?.hold) {
          if (!await stoppable(routes.hold(session, service, route), startup?.signal)) {
            if (startup?.signal.aborted) throw Error('Playback stopped.');
            startup?.progress({ ...step, phase: 'failed' }); throw Error('Selected stream unavailable.');
          }
          held.add(service);
        }
        const ready = route === 'system' || routes?.usable(route) === true && await stoppable(routes.ready(service, route), startup?.signal);
        if (startup?.signal.aborted) throw Error('Playback stopped.');
        if (!ready) { startup?.progress({ ...step, phase: 'failed' }); throw Error('Selected stream unavailable.'); }
        startup?.progress({ ...step, phase: 'selected' });
      }
      if (startup?.signal.aborted) throw Error('Playback stopped.');
      await viewer.watch({ A: a?.id, B: b?.id });
    }
    finally {
      await retire(); for (const release of releases) release?.(); this.failedCleanup ||= viewer.blocked;
      // The whole session, including a hold whose answer was lost.
      if (routes?.hold) { held.clear(); routes.release?.(session); }
      if (entered) header.hidden = false;
      await store.close().catch(() => {}); this.active = false; this.changed();
    }
  }
}
