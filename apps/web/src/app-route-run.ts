import type { AppProvider, AppService } from './app-config';
import { webFeedReason } from './feed-failure';
import type { PlaybackFailure } from './playback-failure';
import type { RunEffect, RunEvent, RunFeedView } from './route-engine-host';
import type { FailureRoute, FeedFailure, RouteStartupStatus, RouteTransportEvidence, ViewerStop } from '../../../build/core/web/tachiai_core_web.js';

// What the app's playback and accounts need from the shared route engine
// (core-route-ownership.md), wherever it runs: in the desktop app's main
// process (app-route-desktop.ts) or on this page in a browser
// (app-route-page.ts).
export interface AppRoutes {
  // The setup's provider instances with their ordered routes; names gives a
  // saved route's display name where this page keeps them.
  settings(providers: readonly AppProvider[], names?: (id: string) => string | undefined): Promise<void>;
  // Whether this app could carry an instance's traffic over one of its
  // routes: a browser only over a configured System network.
  configured(provider: AppProvider): boolean;
  // Each provider's current route ('system' or a saved route's id) and its
  // name, once it carries the provider; undefined where routes are per
  // instance (a browser: System network).
  current(service: AppService): { route: string; name: FailureRoute } | undefined;
  // The status line of the engine's latest walk for a provider, the instance
  // it walked and its place in main's sequence of walk progress, where
  // routes are per provider (desktop main).
  walk?(service: AppService): { instanceId: string; status: RouteStartupStatus; progress: number } | undefined;
  // A provider read failed: the network error of the provider's latest
  // request that failed since `since` (wall clock) as transport evidence,
  // where main sees the requests (desktop).
  evidence?(service: AppService, since: number): Promise<RouteTransportEvidence | undefined>;
  // That read's route (`ordinal` of the instance's routes) was unavailable:
  // main walks on from the instance's next route. False when it does not.
  advance?(instanceId: string, service: AppService, ordinal: number): Promise<boolean>;
  // Whether this app runs saved routes (the desktop app).
  readonly runsSavedRoutes: boolean;
  // An account or catalog operation of an instance, bound to its current
  // route (R4). Each request is admitted first; a changed route list refuses
  // the binding for good, and the next operation binds again.
  admission(instanceId: string, service: AppService): AppRouteAdmission;
  // Watch's startup walk for the selected instances, with each status line.
  startup(instances: readonly { instanceId: string; service: AppService }[],
    progress: (status: RouteStartupStatus, final: boolean) => void, signal?: AbortSignal): Promise<AppRouteStartup | undefined>;
  // Waits until this provider's route carries its traffic (desktop).
  ready(service: AppService): Promise<boolean>;
  // Whether a route a previous playback run released is still stopping, so
  // Watch waits, as Android's picker does (desktop main's route sidecars).
  stopping?(): boolean;
  // Whether a released route's stop was unconfirmed (desktop main's cleanup
  // timeout), which blocks playback until the app restarts, as Android's
  // ROUTE_CLEANUP_UNCONFIRMED does.
  cleanupUnconfirmed?(): boolean;
  subscribe(changed: () => void): () => void;
}
export interface AppRouteAdmission { admit(signal?: AbortSignal): Promise<boolean>; close(): void }
export interface AppRouteStartup {
  // The playback run, from the startup's scopes: A is feed 0 and B feed 1.
  play(feeds: readonly { feed: number; instanceId: string; service: AppService }[]): Promise<AppRouteRun | undefined>;
  cancel(): void;
}

// A playback run's view on this page: the engine's failures for its feeds,
// their route lines and pane notices, and its effects for the viewer.
export class AppRouteRun {
  private readonly imposed = new Map<number, FeedFailure>();
  private readonly views = new Map<number, RunFeedView>();
  private readonly listeners = new Set<(effects: RunEffect[]) => void>();
  private readonly viewListeners = new Set<() => void>();
  private stopped = false;
  // A stopViewer effect, latched for a viewer that is not open yet, and the
  // engine's first reason.
  stopRequested = false;
  stopReason?: ViewerStop;
  get ended(): boolean { return this.stopped; }
  constructor(readonly id: number, private readonly send: (event: RunEvent) => void, private readonly end: () => void) {}

  // From the engine: effects in order, and the feeds whose views changed.
  receive(effects: readonly RunEffect[] = [], views: readonly RunFeedView[] = []): void {
    if (this.stopped) return;
    for (const effect of effects) {
      if (effect.kind === 'failFeeds') for (const feed of effect.feeds) this.imposed.set(feed, effect.failure);
      if (effect.kind === 'retryFeeds') for (const feed of effect.feeds) this.imposed.delete(feed);
      if (effect.kind === 'stopViewer') { this.stopRequested = true; this.stopReason ??= effect.reason; }
    }
    for (const view of views) this.views.set(view.feed, view);
    if (effects.length) for (const listener of [...this.listeners]) { try { listener([...effects]); } catch {} }
    if (views.length) for (const listener of [...this.viewListeners]) { try { listener(); } catch {} }
  }

  // The failure the engine put on a feed, until it retries it.
  failure(feed: number): FeedFailure | undefined { return this.imposed.get(feed); }
  view(feed: number): RunFeedView | undefined { return this.views.get(feed); }
  event(event: RunEvent): void { if (!this.stopped) this.send(event); }
  subscribe(listener: (effects: RunEffect[]) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  onViews(listener: () => void): () => void { this.viewListeners.add(listener); return () => { this.viewListeners.delete(listener); }; }
  stop(): void { if (this.stopped) return; this.stopped = true; this.listeners.clear(); this.viewListeners.clear(); this.end(); }
}

// An engine failure as this page's playback failure: its reason, the routes
// it names and the closed reason its startup selected no route.
export function engineFailure(failure: FeedFailure): PlaybackFailure {
  return { stage: 'unknown', phase: 'setup', reason: webFeedReason(failure.reason),
    ...(failure.httpStatus === null ? {} : { httpStatus: failure.httpStatus }),
    ...(failure.routes.length ? { routes: failure.routes.map(route => ({ ...route })) } : {}),
    ...(failure.startup === null ? {} : { startup: failure.startup }) };
}

// A feed's own failure as the engine's input: a closed reason and bounded
// numbers only. Route names and startup refusals are the engine's. A player
// that reports its own failure record names its failure's category too, as
// Android's does, never a player's own code (#722).
export function coreFailure(failure: FeedFailure, player = false): FeedFailure {
  return { reason: failure.reason, httpStatus: failure.httpStatus,
    player: player && failure.player ? { category: failure.player.category, code: null } : null, transientPreparation: failure.transientPreparation,
    scheduledStartEpochMs: failure.reason === 'notLiveYet' ? failure.scheduledStartEpochMs : null, routes: [], startup: null };
}
