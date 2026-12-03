import type { AppPlayback } from './app-main';
import { serviceTitle, streamTitle, type AppChoice, type AppConfiguredSource, type AppService, type AppSide } from './app-config';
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
import { PairOffsetIdentity, type PairOffsetFeed, type PairOffsetStore } from './pair-offset';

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
}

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
  // Remembered pair offsets (#897): the desktop app's store, or the browser's.
  constructor(private readonly accounts: AppPlaybackAccounts, private readonly routes?: AppPlaybackRoutes,
    private readonly offsets?: PairOffsetStore) {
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
  unavailableReason(source: AppConfiguredSource) {
    if (this.failedCleanup || this.viewer?.blocked) return 'Playback recovery required. The previous players could not confirm cleanup.';
    if (!this.routeUsable(source)) return 'The selected route is unavailable. Review it in Providers.';
    if (source.service !== 'twitch') return 'ABEMA playback is not available yet.';
    if (this.accounts.get(source.instanceId)?.current()) return 'This configured stream is not supported. Choose another stream in Providers.';
    return 'Connect Twitch in Providers before playback.';
  }
  private routeUsable(source: AppConfiguredSource): boolean {
    const route = source.routes[0];
    return route === 'system' || route !== undefined && this.routes?.usable(route) === true;
  }
  available(source: AppConfiguredSource): boolean {
    if (this.failedCleanup || this.viewer?.blocked || this.active || !this.routeUsable(source)) return false;
    if (source.service === 'abema') {
      // Episodes, live channels and broadcast slots ("channelId/slotId", #885).
      // Whether a channel or slot is DRM, open or airing is only known when
      // its feed is prepared, which then refuses it as Android does.
      const { kind, intent, identity } = source.resource, id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
      return this.abemaReady && (kind === 'episode' && intent === 'VIDEO' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(identity) ||
        kind === 'channel' && intent === 'CHANNEL' && id.test(identity) ||
        kind === 'slot' && intent === 'BROADCAST' && identity.split('/').length === 2 && identity.split('/').every(part => id.test(part)));
    }
    return (source.resource.kind === 'video' && source.resource.intent === 'VIDEO' && /^[1-9][0-9]{0,31}$/.test(source.resource.identity) ||
      source.resource.kind === 'channel' && source.resource.intent === 'CHANNEL' && /^[a-z0-9_]{1,64}$/.test(source.resource.identity) ||
      source.resource.kind === 'broadcaster' && source.resource.intent === 'CHANNEL' && /^[1-9][0-9]{0,31}$/.test(source.resource.identity)) && this.accounts.get(source.instanceId)?.current() === true;
  }
  async watch(selection: Record<AppSide, AppChoice | null>, sources: readonly AppConfiguredSource[]): Promise<void> {
    if (this.active || this.failedCleanup || this.viewer?.blocked) throw Error('Viewer unavailable.');
    const chosen = (side: AppSide) => { const choice = selection[side];
      return choice ? sources.find(source => source.instanceId === choice.instanceId && source.id === choice.itemId) : undefined; };
    // One feed may play alone, as on Android (#888); the empty slot gets no
    // player, preparation or route.
    const a = chosen('A'), b = chosen('B'), feeds = [a, b].filter(source => source !== undefined);
    if (!feeds.length || selection.A && (!a || !this.available(a)) || selection.B && (!b || !this.available(b))) throw Error('Selected stream unavailable.');
    // A desktop route carries all of its provider's hosts for the whole app,
    // so both feeds of one provider must use the same first route.
    const plan = new Map<AppService, string>();
    for (const source of feeds) {
      const route = source.routes[0], prior = plan.get(source.service);
      if (prior !== undefined && prior !== route) throw Error('Selected stream unavailable.');
      plan.set(source.service, route);
    }
    const catalogue = new Map(sources.map(source => [appSourceId(source), structuredClone(source)]));
    const lifetime = new AbortController(), subscriptions: Array<() => void> = [];
    const feedOwners = new Map(feeds.map(source => [appSourceId(source), new AbortController()]));
    const retiredByAccount = new Set<string>();
    const store = new AppQualityStore([...catalogue.keys()]);
    const accountOwners = new Map(feeds.filter(source => source.service === 'twitch').map(source => [source.instanceId, this.accounts.get(source.instanceId)!]));
    const releases = [...accountOwners.keys()].map(id => this.accounts.retain?.(id));
    this.active = true;
    const current = () => !lifetime.signal.aborted;
    this.configurationChanged = updated => {
      for (const source of feeds) {
        const replacement = updated?.find(candidate => appSourceId(candidate) === appSourceId(source));
        // Native public deletion does not revoke an already-running session.
        // A changed captured route/resource or unreadable setup cannot grant IO.
        if (updated === undefined || replacement && (JSON.stringify(replacement.routes) !== JSON.stringify(source.routes) ||
            JSON.stringify(replacement.resource) !== JSON.stringify(source.resource))) feedOwners.get(appSourceId(source))!.abort();
      }
    };
    const retire = async () => { lifetime.abort(); this.configurationChanged = undefined; for (const off of subscriptions.splice(0)) off(); };
    let entered = false;
    const header = document.querySelector<HTMLElement>('.app-header')!;
    const viewer = this.viewer = createAppViewer({
      sources: [...catalogue.entries()].map(([id, source]) => ({ id, kind: 'provider' as const,
        label: `${source.providerName}${source.providerName.toLowerCase().includes(serviceTitle(source.service).toLowerCase()) ? '' : ' · ' + serviceTitle(source.service)} · ${streamTitle(source, source.service)}` })),
      qualityStore: store,
      ...(this.offsets ? { pairOffsets: { store: this.offsets, identity: selected => {
        const feed = (id: string): PairOffsetFeed => {
          const source = catalogue.get(id);
          if (!source) throw Error('Selected stream unavailable.');
          return { instanceId: source.instanceId, providerId: source.service, resourceKind: source.resource.kind,
            identity: source.resource.identity, intent: source.resource.intent, kind: source.resource.intent === 'VIDEO' ? 'REPLAY' : 'LIVE' };
        };
        return PairOffsetIdentity.forPair(feed(selected.A), feed(selected.B));
      } } } : {}),
      lifecycle: { canWatch: () => current() && [...accountOwners.values()].every(account => account.current()), retire },
      factory: (publicSource, core, changed) => {
        const source = catalogue.get(publicSource.id), account = source && accountOwners.get(source.instanceId);
        if (publicSource.kind !== 'provider' || !source || source.service === 'twitch' && !account || !current()) throw Error('Selected stream unavailable.');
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
      onEnter: () => { entered = true; header.hidden = true; },
      onExit: result => { header.hidden = false; this.failedCleanup ||= !result.cleanupConfirmed; },
    });
    for (const [instanceId, account] of accountOwners) subscriptions.push(account.onInvalidated(() => {
      for (const source of feeds) if (source.instanceId === instanceId) { retiredByAccount.add(appSourceId(source)); feedOwners.get(appSourceId(source))!.abort(); }
    }));
    // In the desktop app playback holds each provider's route, as an Android
    // playback run owns its route session: a route change or deletion waits
    // until the provider's feeds have all stopped, and none falls back to
    // System network meanwhile.
    const session = crypto.randomUUID(), routes = this.routes, held = new Set<AppService>();
    const releaseRoute = (service: AppService) => { if (held.delete(service)) routes?.release?.(session, service); };
    for (const service of plan.keys()) {
      const owners = feeds.filter(source => source.service === service).map(source => feedOwners.get(appSourceId(source))!);
      for (const owner of owners) owner.signal.addEventListener('abort', () => { if (owners.every(other => other.signal.aborted)) releaseRoute(service); }, { once: true });
    }
    try {
      for (const [service, route] of plan) {
        if (routes?.hold) { if (!await routes.hold(session, service, route)) throw Error('Selected stream unavailable.'); held.add(service); }
        // Each provider's imported route carries its traffic before any feed.
        if (route !== 'system' && !await routes?.ready(service, route)) throw Error('Selected stream unavailable.');
      }
      await viewer.watch({ A: a && appSourceId(a), B: b && appSourceId(b) });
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
