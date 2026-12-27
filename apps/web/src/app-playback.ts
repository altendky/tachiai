import type { AppPlayback, AppWatchStartup } from './app-main';
import { displayNames, sameResource, streamTitle, type AppChoice, type AppConfiguredSource, type AppResource, type AppService, type AppSide } from './app-config';
import { createAppViewer, type AppViewer } from './app-viewer';
import { loadPickerCore, pickerPlayable, pickerPlaybackKind } from './app-picker';
import { appSourceId, AppQualityStore } from './app-quality-store';
import { TwitchProviderPlayer, type TwitchFeedRetirement } from './twitch-provider-player';
import type { TwitchAppAccountReason } from './twitch-app-account';
import { prepareTwitchAppSource } from './twitch-app-source';
import type { TwitchAccountRequests } from './twitch-app-catalog';
import { abemaAppRuntimeAvailable } from './abema-app-runtime';
import { abemaAppResourceScope } from './abema-app-scope';
import { prepareAbemaAppLive, prepareAbemaAppReplay } from './abema-app-guest';
import { desktopAbemaPlayback } from './app-abema-playback-desktop';
import { AbemaProviderFrame } from './abema-provider-frame';
import { failureObservation, PlaybackFailureError, type FailureObservationCore, type PlaybackFailure } from './playback-failure';
import { webFeedReason } from './feed-failure';
import { coreFailure, engineFailure, type AppRouteRun, type AppRoutes } from './app-route-run';
import { PageAppRoutes } from './app-route-page';
import { renderText } from './core-text';
import { diagnostic } from './diagnostics';
import type { Observation, PlayerSession, TimingCore } from './player';
import type { RunFeedSample } from './route-engine-host';
import type { FeedAiringLookup, Side } from './pair';
import type { AppChannelAiring } from './abema-app-discovery';
import { AppCatalogError } from './app-services';
import { PairOffsetIdentity, type PairOffsetFeed, type PairOffsetStore } from './pair-offset';
import type { QualityDefaults, QualityStore } from './quality-store';
import type { ReplayPositionStore } from './replay-position-record';
import { ScrubPreviewLoader } from './scrub-previews';
import { abemaScrubPreviewSource, loadScrubPreviewCore, twitchScrubPreviewSource } from './scrub-preview-sources';

// One selected feed: its configured item (base) and what it plays. A
// collection plays the episode chosen under it (#550), with its own viewer
// identity, so one collection can feed A and B with different episodes.
interface Feed { id: string; base: AppConfiguredSource; source: AppConfiguredSource }

export interface AppPlaybackAccount extends TwitchAccountRequests {
  current(): boolean;
  onInvalidated(changed: () => void): () => void;
  // The viewer's periodic re-check of its saved grant (Android's
  // checkAuthorization): a replaced or unreadable one invalidates it.
  checkStored?(): Promise<boolean>;
  // Only the closed reason is read, for the viewer's Status diagnostics.
  observe?(): { reason?: TwitchAppAccountReason };
}
export interface AppPlaybackAccounts {
  get(instanceId: string): AppPlaybackAccount | undefined;
  subscribe(changed: () => void): () => void;
  retain?(instanceId: string): () => void;
  // A waiting ABEMA channel's scheduled program now and next (#560).
  airing?(instanceId: string, resource: AppResource, signal: AbortSignal): Promise<AppChannelAiring>;
}

// A playing feed's player, through which the route engine can stop it: a
// failure the engine puts on the feed (its route failed, a switch retires
// it, or its provider or stream was removed) replaces the player's own and
// ends its requests. Each attempt first waits until its provider's route
// carries its traffic. `lease`: whether the viewer still holds the feed and
// the engine's route lease for it (no failure the engine put on it).
// A prepared feed whose player reached the end of its media fails as the
// core's ended reason for its playback kind (#553), as Android's
// endedFeedFailure: "This replay has ended." with Play again, or "This
// broadcast has ended.". The web has no advertisement signal, so no end is
// an advertisement's.
type RoutedSessionCore = FailureObservationCore & Pick<TimingCore, 'feedEndedReason'>;
type PickerPlaybackKind = NonNullable<ReturnType<typeof pickerPlaybackKind>>;
class RoutedSession implements PlayerSession {
  private imposed?: PlaybackFailure;
  private ended?: PlaybackFailure;
  private routed = false;
  constructor(private readonly core: RoutedSessionCore, private readonly inner: PlayerSession, private readonly ready: () => Promise<boolean>,
    private readonly changed: () => void, private readonly abort: () => void, private readonly lease: () => boolean,
    private readonly kind: PickerPlaybackKind | undefined) {}
  get surface() { return this.inner.surface; }
  async load() { await this.ready(); this.routed = true; return this.imposed ? 'failed' : this.inner.load(); }
  // Waiting for its route is admission too.
  admitting() { return !this.imposed && (!this.routed || this.inner.admitting?.() === true); }
  // The provider still admits its playback: its route lease stands and the
  // player's own grant (account, viewing deadline) is current, as Android's
  // feed session canContinue.
  admitted() {
    try { return !this.imposed && this.lease() && this.inner.admitted?.() !== false; } catch { return false; }
  }
  observe() {
    const value = this.inner.observe();
    // Its end closes its player, as Android closes an ended feed's session.
    const reason = !this.imposed && !this.ended && value.state === 'ready' && value.ended === true ?
      this.core.feedEndedReason(true, false, this.kind ?? null) : undefined;
    if (reason) { this.ended = { stage: 'media', phase: 'media', reason: webFeedReason(reason) }; this.abort(); this.changed(); }
    return this.imposed || this.ended ? { ...value, state: 'failed' as const } : value;
  }
  failure() { return this.imposed ?? this.ended ?? this.inner.failure?.(); }
  // The player's evidence for its own failure; an engine failure or the
  // feed's end has none.
  failureEvidence() { return this.imposed || this.ended ? undefined : this.inner.failureEvidence?.(); }
  // The engine's failure, or the feed's end, is the feed's one observation;
  // otherwise the player's own, in order, for the core's failure latch.
  failureObservations() {
    const own = this.imposed ?? this.ended;
    if (own) return [failureObservation(this.core, own)];
    const observed = this.inner.failureObservations?.();
    if (observed) return observed;
    const failure = this.inner.failure?.();
    return failure ? [failureObservation(this.core, failure)] : [];
  }
  // A later engine failure replaces an earlier one (a switch's retirement,
  // then its exhaustion).
  impose(failure: PlaybackFailure) { const first = !this.imposed; this.imposed = failure; if (first) this.abort(); this.changed(); }
  play() { return this.inner.play(); }
  pause() { this.inner.pause(); }
  seekRelative(...args: Parameters<PlayerSession['seekRelative']>) { return this.inner.seekRelative(...args); }
  seekLiveDefault() { return this.inner.seekLiveDefault(); }
  setGain(volume: number, muted: boolean) { this.inner.setGain(volume, muted); }
  setQuality(id?: number) { return this.inner.setQuality(id); }
  relativePlan(delta: bigint) { return this.inner.relativePlan(delta); }
  setQualityPreferences(...args: Parameters<PlayerSession['setQualityPreferences']>) { return this.inner.setQualityPreferences(...args); }
  dispose() { return this.inner.dispose(); }
}

// One selected feed's route bookkeeping: A is the engine's feed 0 and B feed 1.
interface FeedRoute {
  side: Side; feed: number; feedId: string; source: AppConfiguredSource;
  // Live or a replay, by the core's picker kind (#1497), as Android's slot kind.
  kind: PickerPlaybackKind | undefined;
  attempt: number; imposed?: number; reported?: { attempt: number; state: 'ready' | 'failed' };
  // The next attempt only shows the engine's failure, or carries the user's
  // Retry after every route failed (the core's retry plan) to the engine.
  showing?: boolean; routeRetry?: boolean;
  session?: RoutedSession; controller: AbortController;
  // Its ABEMA source's timeline thumbnails (#673), from its last preparation.
  timeline?: string;
  // A retry's ABEMA account check (#1856), as Android's pane shows it, and
  // the readiness message for the attempt it failed.
  accountCheck?: { attempt: number; renewing: boolean };
  accountMessage?: { attempt: number; text: string };
}

// A feed's player for its retry burst, as Android's diagnostic snapshot: its
// own clock (content time on a live window, the position on a replay) and
// whether it plays as asked. A failure without a player is an idle error.
function feedSample(feed: Observation | undefined, failed: boolean, playWhenReady: boolean): RunFeedSample | null {
  if (!feed) return failed ? { activity: 'idle', playing: false, playWhenReady, error: true, clockMs: null, liveClock: null } : null;
  const clock = feed.positionMs === undefined ? undefined : Math.round((feed.windowStartMs ?? 0) + feed.positionMs);
  return { activity: feed.state === 'ready' ? 'ready' : feed.state === 'loading' ? 'buffering' : 'idle',
    playing: feed.state === 'ready' && !feed.paused, playWhenReady, error: feed.state === 'failed',
    clockMs: clock !== undefined && Number.isSafeInteger(clock) && clock >= 0 ? clock : null, liveClock: feed.live ?? null };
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
  private configurationChanged?: (sources: readonly AppConfiguredSource[] | undefined, instances?: readonly string[]) => void;
  private readonly listeners = new Set<() => void>();
  // Remembered pair offsets (#897) and replay positions (#655 part 2): the
  // desktop app's stores, or the browser's. The shared route engine: in
  // desktop main, or on this page in a browser. Scrub previews (#673): only
  // where the page can read the preview hosts (the desktop app).
  constructor(private readonly accounts: AppPlaybackAccounts, readonly routes: AppRoutes = new PageAppRoutes(),
    private readonly offsets?: PairOffsetStore, private readonly positions?: ReplayPositionStore, private readonly scrubPreviews = false) {
    window.addEventListener('pagehide', () => { this.page.abort(); clearTimeout(this.abemaRetry); }, { once: true });
  }
  private changed = () => { for (const listener of this.listeners) listener(); };
  // instances: the setup's provider instances, so a removed stream is told
  // from a removed provider, which the route engine reports itself.
  configChanged(sources: readonly AppConfiguredSource[] | undefined, instances?: readonly string[]) {
    this.abemaConfigured = sources?.some(source => source.service === 'abema') === true;
    this.probeAbema();
    this.configurationChanged?.(sources, instances);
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
      else if (!this.page.signal.aborted) void loadPickerCore().then(core => {
        const { runtimeProbeRetries, runtimeProbeRetryMs } = core.playbackLimits();
        if (attempt < runtimeProbeRetries && !this.page.signal.aborted) this.abemaRetry = setTimeout(() => this.probeAbema(attempt + 1), runtimeProbeRetryMs);
      }, () => {});
    });
  }
  subscribe(changed: () => void) {
    this.listeners.add(changed); const off = this.accounts.subscribe(changed), offRoutes = this.routes.subscribe(changed);
    return () => { this.listeners.delete(changed); off(); offRoutes(); };
  }
  // Android's onPause with the viewer open (#1249): the viewer stops as Stop
  // stops it, saving its replay positions and releasing its players, routes,
  // media session and keep-awake.
  background() { void this.viewer?.stop(true).catch(() => {}); }
  // Android's recovery category once players could not confirm cleanup.
  recovery(): string | undefined {
    return this.failedCleanup || this.viewer?.blocked ? 'PLAYBACK_CLEANUP_UNCONFIRMED' : undefined;
  }
  async watch(selection: Record<AppSide, AppChoice | null>, sources: readonly AppConfiguredSource[], startup?: AppWatchStartup): Promise<string | void> {
    // The picker's rules decide what plays (the shared core's, #991); each
    // feed is checked again here. Accounts, routes and the ABEMA runtime are
    // checked in the feeds' startup, as on Android.
    const core = await loadPickerCore();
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
    const a = chosen('A'), chosenB = chosen('B');
    // Each feed has its own viewer identity, so the route engine can tell A
    // from B; the same item on both sides keeps its quality defaults.
    const b = chosenB && a && chosenB.id === a.id ? { ...chosenB, id: `${chosenB.base.instanceId}:${crypto.randomUUID()}` } : chosenB;
    const feeds = [a, b].filter(feed => feed !== undefined);
    if (!feeds.length || selection.A && (!a || !pickerPlayable(core, a.source.service, a.source.resource)) ||
      selection.B && (!b || !pickerPlayable(core, b.source.service, b.source.resource))) throw Error('Selected stream unavailable.');
    // Android's startup (ProviderRouteStartup): each selected instance's
    // routes are walked in order by the shared route engine, with its status
    // lines on the picker. A walk that finds no working route still opens
    // the viewer, where the feed names its route (#955); nothing falls back
    // to the System network unless it is configured.
    const slots = ([['A', a], ['B', b]] as const).flatMap(([side, feed]) => feed ? [{ side, feed: side === 'A' ? 0 : 1, ...feed }] : []);
    const instances = slots.filter((slot, index) => slots.findIndex(other => other.source.instanceId === slot.source.instanceId) === index)
      .map(({ source }) => ({ instanceId: source.instanceId, service: source.service }));
    const begun = await this.routes.startup(instances, (status, final) => startup?.progress({ status, final }), startup?.signal);
    if (!begun || startup?.signal.aborted) { begun?.cancel(); throw Error(startup?.signal.aborted ? 'Playback stopped.' : 'Selected stream unavailable.'); }
    // Android's account readiness for each ABEMA instance once its routes
    // are chosen (#969): an expired saved account is renewed first, with
    // the picker's renewing line; one that is not ready stops Watch with
    // its message. Desktop only: a browser has no saved ABEMA account.
    const abemaPlayback = desktopAbemaPlayback();
    for (const { instanceId } of abemaPlayback ? instances.filter(instance => instance.service === 'abema') : []) {
      // Only an instance whose walk chose a route, as Android's targets: a
      // failed ABEMA startup fails its own feed in the viewer.
      const walked = this.routes.walk?.('abema');
      if (walked?.instanceId === instanceId && walked.status.kind !== 'using' && walked.status.kind !== 'usingSignIn') continue;
      const readiness = await abemaPlayback!.readiness(instanceId, startup?.signal ?? this.page.signal,
        () => startup?.notice?.(renderText(core.abemaAccountReadinessText('handoff')!)));
      if (startup?.signal.aborted) { begun.cancel(); throw Error('Playback stopped.'); }
      if (readiness !== 'ready') { begun.cancel(); return renderText(core.abemaAccountReadinessText(readiness)!); }
    }
    const run: AppRouteRun | undefined = await begun.play(slots.map(({ feed, source }) => ({ feed, instanceId: source.instanceId, service: source.service })));
    if (!run) throw Error('Selected stream unavailable.');
    const catalogue = new Map(sources.map(source => [appSourceId(source), structuredClone(source)]));
    for (const feed of feeds) catalogue.set(feed.id, structuredClone(feed.source));
    // A chosen episode's collection, whose names choose its title's glossary.
    const collections = new Map(feeds.map(feed => [feed.id, feed.base]));
    const lifetime = new AbortController(), subscriptions: Array<() => void> = [];
    const routed = new Map<string, FeedRoute>(slots.map(slot => [slot.id, { side: slot.side, feed: slot.feed, feedId: slot.id, source: slot.source,
      kind: pickerPlaybackKind(core, slot.source.service, slot.source.resource), attempt: 0, controller: new AbortController() }]));
    const byFeed = (feed: number) => [...routed.values()].find(entry => entry.feed === feed);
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
    // Settings changed during playback (R12): the route engine moves a feed
    // whose route was edited or removed, and stops one whose provider was
    // removed. The core decides, as on Android, which feeds' streams were
    // deleted (#1381): only those stop here. An edited link keeps playing
    // what its feed already has, and an unreadable setup is ignored.
    this.configurationChanged = (updated, providers) => {
      const instances = updated === undefined ? null : (providers ?? []).map(instanceId => ({ instanceId,
        streamIds: updated.filter(source => source.instanceId === instanceId).map(source => source.id) }));
      for (const { id, base } of feeds) {
        if (!core.configuredStreamRemoved(base.instanceId, base.id, instances)) continue;
        run.event({ kind: 'streamRemoved', feed: routed.get(id)!.feed });
      }
    };
    const retire = async () => { lifetime.abort(); this.configurationChanged = undefined; for (const off of subscriptions.splice(0)) off(); run.stop(); };
    let entered = false;
    // The viewer's timing core, for the core's waiting rules.
    let timing: TimingCore | undefined;
    const engineView = (id: string | undefined) => { const entry = id === undefined ? undefined : routed.get(id); return entry && run.view(entry.feed); };
    // Scrub previews (#673) for a replay feed, as Android's: an ABEMA replay
    // or catch-up whose preparation named its timeline thumbnails, or a
    // Twitch video. Their requests are the page's, so they take the feed's
    // provider route.
    const previewCore = this.scrubPreviews ? await loadScrubPreviewCore().catch(() => undefined) : undefined;
    const scrubPreviews = previewCore && new ScrubPreviewLoader(previewCore, side => {
      const entry = [...routed.values()].find(value => value.side === side);
      if (!entry || entry.kind !== 'replay' || !current()) return undefined;
      if (entry.source.service === 'abema') return entry.timeline === undefined ? undefined : abemaScrubPreviewSource(previewCore, entry.timeline);
      return twitchScrubPreviewSource(previewCore, entry.source.resource.identity);
    });
    const header = document.querySelector<HTMLElement>('.app-header')!;
    const viewer = this.viewer = createAppViewer({
      sources: [...catalogue.entries()].map(([id, source]) => ({ id, kind: 'provider' as const, channel: source.resource.intent === 'CHANNEL', provider: source.service,
        // Android's label: the model's display names, then the title, joined
        // by the core (#1381). The title is shown as provider text (#643):
        // read at each render, so a translation replaces it once ready.
        get label() {
          const names = displayNames(source.providerName, source.service);
          return core.viewerSourceLabel(names.primary, names.type ?? null,
            startup?.title?.(collections.get(id) ?? source, source) ?? streamTitle(core, source, source.service));
        } })),
      qualityStore: store,
      ...(scrubPreviews ? { scrubPreviews } : {}),
      // Status names each feed's route (#732): the route engine's line, which
      // follows the feed through its startup walk and any switch.
      routeName: id => { const status = engineView(id)?.status; return status ? renderText(core.routeStatusLineText(status)) : undefined; },
      ...(this.offsets ? { pairOffsets: { store: this.offsets, identity: selected => {
        const feed = (id: string): PairOffsetFeed => {
          const source = catalogue.get(id);
          if (!source) throw Error('Selected stream unavailable.');
          return { instanceId: source.instanceId, providerId: source.service, resourceKind: source.resource.kind,
            identity: source.resource.identity, intent: source.resource.intent };
        };
        return PairOffsetIdentity.forPair(feed(selected.A), feed(selected.B));
      } } } : {}),
      // Each item's public catalog identity, as Android's CatalogResource:
      // provider, resource kind, identity and intent; its playback kind is the
      // core's picker feed kind (#1497), so an ABEMA slot is a replay.
      ...(this.positions ? { replayPositions: { store: this.positions, item: id => {
        const source = catalogue.get(id), playback = source && pickerPlaybackKind(core, source.service, source.resource);
        return source && playback && { playback,
          resource: { providerId: source.service, kind: source.resource.kind, identity: source.resource.identity, intent: source.resource.intent } };
      } } } : {}),
      // An account that is missing or no longer current fails its own feed.
      lifecycle: { canWatch: () => current(), retire,
        retried: id => { const entry = routed.get(id); if (entry) run.event({ kind: 'manualRetry', feed: entry.feed }); },
        burstsCancelled: () => run.event({ kind: 'burstsCancelled' }),
        // A cancelled automatic attempt left its feed as it failed; that
        // failure was reported, and its retired player has no session.
        attemptCancelled: id => {
          const entry = routed.get(id);
          if (entry) { entry.reported = { attempt: entry.attempt, state: 'failed' }; entry.session = undefined; }
        },
        // The engine's view of a feed for the core's retry decisions (#1308).
        route: id => {
          const entry = routed.get(id), view = engineView(id);
          return entry && { moving: view?.moving === true, exhausted: run.failure(entry.feed)?.reason === 'routesExhausted' };
        },
        routeRetry: id => { const entry = routed.get(id); if (entry) entry.routeRetry = true; },
        // A waiting ABEMA channel's schedule (#560), as Android's lookup, over
        // the instance's route. A failure is the catalog's, as the core reads it.
        airing: id => {
          const source = catalogue.get(id), accounts = this.accounts;
          if (!source || source.service !== 'abema' || source.resource.intent !== 'CHANNEL' || !accounts.airing) return undefined;
          return signal => accounts.airing!(source.instanceId, source.resource, AbortSignal.any([signal, lifetime.signal])).then(
            (airing): FeedAiringLookup => ({ kind: 'found', current: airing.current, next: airing.next }),
            (error): FeedAiringLookup => error instanceof AppCatalogError && error.failure === 'UNSUPPORTED' ? { kind: 'unsupported' } :
              { kind: 'failed', retryAtEpochMs: error instanceof AppCatalogError ? error.retryAtMs ?? null : null });
        },
        // A waiting channel's airing title, as provider text like its label (#1906).
        providerText: (id, text) => {
          const source = catalogue.get(id);
          return source && startup?.providerText ? startup.providerText(collections.get(id) ?? source, source, text) : text;
        } },
      // Each feed's route run for its pane: a switch's notice and move, and
      // its automatic retry burst.
      routes: { pane: id => {
        const view = engineView(id), entry = id === undefined ? undefined : routed.get(id);
        const check = entry?.accountCheck?.attempt === entry?.attempt ? entry?.accountCheck : undefined;
        const message = entry?.accountMessage?.attempt === entry?.attempt ? entry?.accountMessage : undefined;
        return view && { notice: view.pane, moving: view.moving, recovery: view.recovery,
          ...(check ? { accountCheck: check.renewing ? 'renewing' as const : 'checking' as const } : {}),
          ...(message ? { accountMessage: message.text } : {}) };
      } },
      factory: (publicSource, core, changed) => {
        timing = core;
        const source = catalogue.get(publicSource.id), account = source && accountOwners.get(source.instanceId), entry = routed.get(publicSource.id);
        if (publicSource.kind !== 'provider' || !source || !entry || !current()) throw Error('Selected stream unavailable.');
        entry.attempt++; entry.session = undefined;
        // The engine's failure for this feed stands until it retries it; the
        // user's Retry after every route failed walks them again.
        const imposed = run.failure(entry.feed), showing = entry.showing, routeRetry = entry.routeRetry;
        entry.showing = false; entry.routeRetry = false;
        if (imposed) {
          entry.imposed = entry.attempt;
          if (!routeRetry || imposed.reason !== 'routesExhausted' || showing) throw new PlaybackFailureError('Selected stream unavailable.', engineFailure(imposed), core);
          run.event({ kind: 'userRetry', feed: entry.feed });
          throw new PlaybackFailureError('Selected stream unavailable.', engineFailure({ ...imposed, reason: 'routeSwitching', routes: [] }), core);
        }
        if (source.service === 'twitch' && !account) throw new PlaybackFailureError('Selected stream unavailable.', { stage: 'account', phase: 'setup', reason: 'login-missing' });
        const feedOwner = entry.controller = new AbortController();
        const owned = () => current() && !feedOwner.signal.aborted && (source.service !== 'twitch' || account?.current() === true);
        const signal = AbortSignal.any([lifetime.signal, feedOwner.signal]);
        // Whether this provider's requests go through a configured route, not
        // the System network: its media requests then have the core's routed
        // limits, as Android's routed connection (#1263).
        const viaRoute = () => { const route = this.routes.current(source.service)?.route; return route !== undefined && route !== 'system'; };
        // The route engine's lease on this feed: its run still plays and has
        // put no failure on it (a failed or switching route, a removed stream).
        const lease = () => owned() && !run.ended && run.failure(entry.feed) === undefined;
        const routedSession = (inner: PlayerSession, ready = () => this.routes.ready(source.service)) => entry.session = new RoutedSession(core, inner, ready,
          changed, () => feedOwner.abort(), lease, entry.kind);
        if (source.service === 'abema') {
          const scope = abemaAppResourceScope(publicSource.id, source.resource), attempt = entry.attempt;
          // Desktop plays with the saved ABEMA account (#1856), held by main.
          const abemaPlayback = desktopAbemaPlayback();
          // Android's feed retry checks the account before the feed is
          // created, showing "Checking account connection…" (or renewing) in
          // its pane; one that is not ready fails the feed with its readiness
          // message.
          const ready = async () => {
            const routedReady = await this.routes.ready(source.service);
            if (!abemaPlayback || publicSource.accountCheck !== true || signal.aborted) return routedReady;
            entry.accountCheck = { attempt, renewing: false }; changed();
            let readiness;
            try {
              readiness = await abemaPlayback.readiness(source.instanceId, signal,
                () => { if (entry.accountCheck?.attempt === attempt) { entry.accountCheck.renewing = true; changed(); } });
            } finally { if (entry.accountCheck?.attempt === attempt) entry.accountCheck = undefined; changed(); }
            if (readiness !== 'ready' && !signal.aborted && entry.attempt === attempt) {
              entry.accountMessage = { attempt, text: renderText(core.abemaAccountReadinessText(readiness)!) };
              entry.session?.impose({ stage: 'account', phase: 'setup', reason: 'abema-account-unavailable',
                ...(readiness === 'temporaryFailure' ? { transientPreparation: true } : {}) });
            }
            return routedReady;
          };
          return routedSession(new AbemaProviderFrame(publicSource, core, changed, requestSignal => {
            // The saved account's lease ends with the feed's player (its
            // lifetime, `requestSignal`) or attempt; main ending it (Forget,
            // another sign-in, its expiry, a lapsed Premium) fails the feed,
            // as Android's account monitor does.
            const account = abemaPlayback?.link(source.instanceId, AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]), () => {
              if (entry.attempt === attempt) entry.session?.impose({ stage: 'account', phase: 'media', reason: 'abema-account-unavailable' });
            });
            const options = { signal: AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]), outcomes: core,
              requestMs: core.abemaRequestLimits().requestMs, timeline: (prefix: string | undefined) => { if (owned()) entry.timeline = prefix; },
              ...(account ? { account } : {}) };
            return scope.mode === 'live' ? prepareAbemaAppLive(scope, options) : prepareAbemaAppReplay(scope, options);
          }, { scope, signal, current: owned, routed: viaRoute }), ready);
        }
        return routedSession(new TwitchProviderPlayer(publicSource, core, changed, {
          resource: { kind: source.resource.intent === 'VIDEO' ? 'replay' : 'live', identity: source.resource.identity },
          signal, current: owned, routed: viaRoute,
          retirement: (): TwitchFeedRetirement | undefined => {
            if (!retiredByAccount.has(publicSource.id) && account?.current() !== false) return { kind: 'cancelled' };
            const reason = account?.observe?.().reason;
            return { kind: 'account', ...(reason === undefined ? {} : { reason }) };
          },
          // Account validity is rechecked by each source request and provider
          // invalidation retires the presentation. No diagnostic viewing cutoff.
          remainingMs: () => owned() ? core.playbackLimits().preparationMs : 0,
          // A live channel's check also updates its status in the picker (#1223).
          // A waiting period's first check may also read an offline
          // channel's scheduled start (#587), as the pair's attempt allows.
          freshSource: (requestSignal, progress) => prepareTwitchAppSource(account!, source.resource, AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]), progress,
            live => { if (current()) startup?.liveChecked?.(source.instanceId, source.resource, live); }, publicSource.startLookup === true),
        }));
      },
      onEnter: () => { entered = true; header.hidden = true; startup?.entered(); },
      onExit: result => { header.hidden = false; this.failedCleanup ||= !result.cleanupConfirmed; startup?.exited(); },
    });
    for (const [instanceId, account] of accountOwners) subscriptions.push(account.onInvalidated(() => {
      for (const { id, source } of feeds) if (source.instanceId === instanceId) { retiredByAccount.add(id); routed.get(id)!.controller.abort(); }
    }));
    // The engine's effects on this viewer's feeds.
    const impose = (entry: FeedRoute, failure: PlaybackFailure) => {
      entry.imposed = entry.attempt;
      if (entry.session) entry.session.impose(failure);
      // A feed without a player shows the engine's failure on its next attempt.
      else { entry.showing = true; viewer.reopen(entry.side); }
    };
    subscriptions.push(run.subscribe(effects => {
      for (const effect of effects) switch (effect.kind) {
        case 'failFeeds': for (const feed of effect.feeds) { const entry = byFeed(feed); if (entry) impose(entry, engineFailure(effect.failure)); } break;
        case 'retireFeeds':
          for (const feed of effect.feeds) {
            const entry = byFeed(feed); if (!entry) continue;
            entry.imposed = entry.attempt; entry.session?.impose({ stage: 'unknown', phase: 'setup', reason: 'route-switching' });
          }
          // Each retired feed's requests ended with its attempt's signal.
          run.event({ kind: 'feedsRetired', switch: effect.switch, confirmed: true });
          break;
        // A manual retry is the feed the user's Retry moved (Android's RetryKind.MANUAL).
        case 'retryFeeds': for (const feed of effect.feeds) { const entry = byFeed(feed); if (entry) viewer.retry(entry.side, effect.retry === 'manual' ? 'user' : 'automatic'); } break;
        // "Now using Tokyo 2" once a moved feed plays again, as Android's announce.
        case 'notice': if (effect.notice.kind === 'nowUsing') viewer.announce(renderText(core.routeNoticeText(effect.notice))); break;
        case 'stopViewer': diagnostic('viewer', [['event', 'STOPPED'], ['reason', effect.reason]]); void viewer.stop().catch(() => {}); break;
      }
      viewer.refresh();
    }));
    subscriptions.push(run.onViews(() => viewer.refresh()));
    // What each feed does, for the engine: each health sample of its player
    // (its retry burst's evidence of recent and sustained playback, which
    // the core judges), ready, failed, and the viewer's pause. The viewer
    // looks every tick and samples each player's health less often, both at
    // the core's cadences, as Android's viewer tick (#1543).
    const { viewerTickMs, healthSampleMs, authorizationPollMs } = core.playbackLimits();
    let paused = false, lastSample = -Infinity, lastAuthorization = -Infinity, authorizing = false;
    // Android's authorization re-check: one at a time, each account with a
    // feed playing reads its saved grant again. A replaced or unreadable
    // grant invalidates the account, which retires its feeds (above).
    const checkAuthorization = (now: number) => {
      if (authorizing || now - lastAuthorization < authorizationPollMs) return;
      const owners = new Set([...routed.values()].flatMap(entry => {
        const account = entry.session && accountOwners.get(entry.source.instanceId); return account ? [account] : [];
      }));
      if (!owners.size) return;
      authorizing = true; lastAuthorization = now;
      void (async () => {
        try { for (const account of owners) if (current()) await account.checkStored?.().catch(() => false); }
        finally { authorizing = false; }
      })();
    };
    const observe = () => {
      const state = viewer.observe();
      if (!current() || state?.mode !== 'viewer') return;
      const now = performance.now(), sampling = now - lastSample >= healthSampleMs;
      if (sampling) lastSample = now;
      if (paused !== !state.desiredPlaying) { paused = !state.desiredPlaying; run.event({ kind: 'paused', paused }); }
      for (const entry of routed.values()) {
        const feed = state.feeds[entry.side], failure = state.feedFailures[entry.side];
        const attempt = state.selected[entry.side] === entry.feedId && entry.attempt !== 0 && !state.retrying[entry.side];
        if (sampling) run.event({ kind: 'feedObserved', feed: entry.feed, blocked: state.busy,
          sample: attempt ? feedSample(feed, failure !== undefined, state.desiredPlaying) : null });
        if (!attempt) continue;
        if (feed?.state === 'ready') {
          if (entry.reported?.attempt !== entry.attempt) {
            entry.reported = { attempt: entry.attempt, state: 'ready' }; run.event({ kind: 'feedReady', feed: entry.feed });
            diagnostic('viewer', [['slot', entry.side], ['provider', entry.source.service], ['event', 'READY'], ['attempt', entry.attempt]]);
          }
        } else if ((feed?.state === 'failed' || !feed && failure) && failure && entry.imposed !== entry.attempt &&
            !(entry.reported?.attempt === entry.attempt && entry.reported.state === 'failed')) {
          entry.reported = { attempt: entry.attempt, state: 'failed' };
          // The player's evidence for its retry burst (#722), when it has any.
          const evidence = entry.session?.failureEvidence();
          const reported = coreFailure(failure, evidence !== undefined);
          // Android's slot=A failure=… http=… line.
          diagnostic('viewer', [['slot', entry.side], ['provider', entry.source.service], ['failure', reported.reason],
            ['http', reported.httpStatus ?? 0], ['attempt', entry.attempt]]);
          run.event({ kind: 'feedFailed', feed: entry.feed, failure: reported,
            waiting: timing?.feedWaitingSignal(failure, entry.source.resource.intent === 'CHANNEL') != null,
            retryable: current(), live: pickerPlaybackKind(core, entry.source.service, entry.source.resource) === 'live',
            ...(evidence ? { playerFailure: evidence.playerFailure, periodBoundaryAgeMs: evidence.periodBoundaryAgeMs } : {}) });
        }
      }
      checkAuthorization(now);
    };
    const observer = setInterval(observe, viewerTickMs);
    subscriptions.push(() => clearInterval(observer));
    try {
      if (startup?.signal.aborted) throw Error('Playback stopped.');
      // The engine may stop the viewer as its run starts.
      if (!run.stopRequested) await viewer.watch({ A: a?.id, B: b?.id });
    }
    finally {
      await retire(); for (const release of releases) release?.(); this.failedCleanup ||= viewer.blocked;
      if (entered) header.hidden = false;
      await store.close().catch(() => {}); this.active = false; this.changed();
    }
    // Android's viewerStopMessage: why the engine stopped the viewer. Feed
    // retirement is confirmed as it happens here, so a cleanup names the route.
    const reason = run.stopReason;
    const line = reason && core.playbackStoppedText(core.viewerStopNotice(reason, false), viewer.blocked);
    return line ? renderText(line) : reason && '';
  }
}
