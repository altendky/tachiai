// Runs the shared core's route ownership engine for one host (design:
// docs/src/project/core-route-ownership.md): the desktop main process with its
// Node build, or the plain web page with its browser build. The host sends
// events in, one at a time, and carries out the returned effects in order;
// completions come back as later events. Decisions stay in the core: this
// module only queues events, keeps the engine's state, delivers its wake-ups
// and, for playback runs, drives each feed's automatic retry burst (the feed
// engine's feedAutoRecoveryApply) and passes the run's effects on.
//
// No DOM and no Node APIs: desktop main compiles this file too
// (tsconfig.shared.json).
import type {
  FeedAutoRecoveryDecision, FeedPaneRecovery, FeedAutoRecoveryEvent, FeedAutoRecoveryOutcome, FeedAutoRecoveryState, FeedFailure,
  FeedPlaybackSample, PlayerFailureEvidence, RetryKind, RouteAnswer, RouteDiagnostic, RouteEffect, RouteEngineApplied, RouteEngineState, RouteEvent, RouteFeedSlot, RouteFeedTransport,
  RouteNotice, RouteQuery, RouteRunState, RouteService, RouteStatusLine, RouteStep, RoutingCapabilities, RunScope, ViewerStop,
} from '../../../build/core/web/tachiai_core_web.js';

// The core functions a host needs; the Node and browser builds both have them.
export interface RouteCore {
  routeEngineApply(capabilities: RoutingCapabilities, state: RouteEngineState | null | undefined, steps: RouteStep[]): RouteEngineApplied;
  routeFor(state: RouteEngineState, query: RouteQuery): RouteAnswer;
  routeFeedMoving(run: RouteRunState, feed: number): boolean;
  feedAutoRecoveryApply(state: FeedAutoRecoveryState | null | undefined, events: FeedAutoRecoveryEvent[]): { state: FeedAutoRecoveryState; outcomes: FeedAutoRecoveryOutcome[] };
}

// Desktop: one route per service for the whole app (UX-014, D2). The plain
// web: per instance, with every saved route unrunnable (D4).
export const PER_SERVICE: RoutingCapabilities = {
  abema: { granularity: 'perService', sharedEffectiveRoute: false },
  twitch: { granularity: 'perService', sharedEffectiveRoute: false },
};
export const PER_INSTANCE: RoutingCapabilities = {
  abema: { granularity: 'perInstance', sharedEffectiveRoute: false },
  twitch: { granularity: 'perInstance', sharedEffectiveRoute: false },
};

const monotonic = () => Math.floor(globalThis.performance?.now?.() ?? Date.now());

// The engine and its event queue. Events posted while effects run are applied
// after the current one, in order, so effect handlers may post completions
// directly. `settled` runs once the queue is empty.
export class RouteEngineHost {
  private state: RouteEngineState;
  private readonly queue: RouteEvent[] = [];
  private draining = false;
  private closed = false;
  private wake?: ReturnType<typeof setTimeout>;
  constructor(private readonly core: RouteCore, private readonly capabilities: RoutingCapabilities,
    private readonly effect: (effect: RouteEffect) => void, private readonly settled: () => void = () => {},
    readonly now: () => number = monotonic) {
    this.state = core.routeEngineApply(capabilities, null, []).state;
  }

  post(...events: RouteEvent[]): void {
    if (this.closed) return;
    this.queue.push(...events);
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length && !this.closed) {
        const event = this.queue.shift()!;
        const applied = this.core.routeEngineApply(this.capabilities, this.state, [{ nowMs: this.now(), event, queries: [] }]);
        this.state = applied.state;
        for (const effect of applied.results[0]?.effects ?? []) {
          if (effect.kind === 'scheduleWake') { this.schedule(effect.atMs); continue; }
          try { this.effect(effect); } catch {}
        }
      }
    } finally { this.draining = false; }
    try { this.settled(); } catch {}
  }

  query(query: RouteQuery): RouteAnswer { return this.core.routeFor(this.state, query); }
  get engine(): RouteEngineState { return this.state; }

  // A late Tick is harmless: every deadline compares with the clock it gets.
  private schedule(atMs: number): void {
    clearTimeout(this.wake);
    this.wake = setTimeout(() => {
      this.wake = undefined;
      this.post({ kind: 'tick' });
      // A timer may fire a moment early on this clock; the engine then keeps
      // the same deadline and asks for no new wake.
      const at = this.state.wakeMs;
      if (!this.wake && !this.closed && at !== null) this.schedule(at);
    }, Math.max(0, atMs - this.now() + 1));
  }

  close(): void { this.closed = true; this.queue.length = 0; clearTimeout(this.wake); this.wake = undefined; }
}

// What a playback run's viewer does for the engine: fail feeds with a
// failure, retry them (after a route switch, the user's Retry after
// exhaustion, or an automatic attempt of the retry burst), retire them for a
// switch and answer feedsRetired, show a notice or stop.
export type RunEffect =
  | { kind: 'failFeeds'; feeds: number[]; failure: FeedFailure }
  | { kind: 'retryFeeds'; feeds: number[]; retry: RetryKind | 'automatic' }
  | { kind: 'retireFeeds'; switch: number; feeds: number[] }
  | { kind: 'notice'; notice: RouteNotice }
  | { kind: 'stopViewer'; reason: ViewerStop };
// A feed's route line in Status, its pane notice during a switch, whether a
// switch is moving it, and its automatic retry burst as its pane shows it.
export interface RunFeedView { feed: number; status: RouteStatusLine | null; pane: RouteNotice | null; moving: boolean; recovery: FeedPaneRecovery }
export interface RunSink { effects(effects: RunEffect[]): void; feeds(views: RunFeedView[]): void }
// A feed's player as the viewer sees it (null: no player for its current
// attempt), for its retry burst: the core's FeedPlaybackSample, which the
// burst's host stamps with its own clock. clockMs: the feed's own clock.
export type RunFeedSample = Pick<FeedPlaybackSample, 'activity' | 'playing' | 'playWhenReady' | 'error' | 'clockMs' | 'liveClock'>;
// What the viewer reports. feedObserved: each observation of a feed's
// player, as Android's recordPlaybackHealth feeds its retry burst; blocked: a
// pair operation holds playback. retryable: the feed can still be retried and
// the viewer is not closing. A failed feed's player evidence, when its player
// knows it (#722): its own failure record and how long ago its live stream
// crossed a period boundary, sent together.
export type RunEvent =
  | { kind: 'feedReady'; feed: number }
  | { kind: 'feedFailed'; feed: number; failure: FeedFailure; waiting: boolean; retryable: boolean; live: boolean;
    playerFailure?: PlayerFailureEvidence | null; periodBoundaryAgeMs?: number | null }
  | { kind: 'feedObserved'; feed: number; sample: RunFeedSample | null; blocked: boolean }
  | { kind: 'userRetry'; feed: number }
  // The user's Retry or a waiting check retries the feed itself.
  | { kind: 'manualRetry'; feed: number }
  | { kind: 'paused'; paused: boolean }
  // Play, Pause or a timing action ended every feed's automatic retry
  // burst (the core's feed_retry_burst_cancelled, #1315).
  | { kind: 'burstsCancelled' }
  | { kind: 'streamRemoved'; feed: number }
  | { kind: 'feedsRetired'; switch: number; confirmed: boolean };

// automatic: an automatic attempt was dispatched and has not settled, so
// the feed's pane names it; the viewer's own Retry is not one.
interface Burst { state: FeedAutoRecoveryState | null; timer?: ReturnType<typeof setTimeout>; member: number; automatic?: boolean }
interface Run {
  sink: RunSink; service: Map<number, RouteService>; paused: boolean;
  bursts: Map<number, Burst>; pending: RunEffect[]; views: Map<number, string>;
}

// Playback runs on one engine: their events in, and their effects out to each
// run's sink, batched per drain. `evidence` is the service's most recent
// transport failure, if the host observes any (desktop: Chromium's network
// errors for that provider's hosts).
export class RouteRuns {
  private readonly runs = new Map<number, Run>();
  private requests = 0;
  // `diagnostic` hears each route switch's closed diagnostic (#1206).
  constructor(private readonly host: () => RouteEngineHost, private readonly core: RouteCore,
    private readonly evidence: (service: RouteService) => RouteFeedTransport | undefined = () => undefined,
    private readonly diagnostic: (diagnostic: RouteDiagnostic) => void = () => {}) {}

  has(run: number): boolean { return this.runs.has(run); }

  start(run: number, feeds: RouteFeedSlot[], scopes: RunScope[], sink: RunSink): void {
    this.runs.set(run, { sink, service: new Map(feeds.map(feed => [feed.feed, feed.service])), paused: false,
      bursts: new Map(feeds.map(feed => [feed.feed, { state: null, member: 1 }])), pending: [], views: new Map() });
    this.host().post({ kind: 'playbackStarted', run, feeds, scopes, read: { kind: 'unchanged' } });
  }

  stop(run: number): void {
    const state = this.runs.get(run);
    if (!state) return;
    for (const burst of state.bursts.values()) clearTimeout(burst.timer);
    this.runs.delete(run);
    this.host().post({ kind: 'playbackStopped', run });
  }

  stopAll(): void { for (const run of [...this.runs.keys()]) this.stop(run); }

  private burst(run: Run, feed: number, events: FeedAutoRecoveryEvent[]): FeedAutoRecoveryOutcome[] {
    const burst = run.bursts.get(feed);
    if (!burst) return [];
    const applied = this.core.feedAutoRecoveryApply(burst.state, events);
    burst.state = applied.state;
    return applied.outcomes;
  }

  // A feed's attempt settled: an automatic one is no longer running.
  private settle(run: Run, feed: number): void { const burst = run.bursts.get(feed); if (burst) burst.automatic = false; }

  // The burst's pending attempt, once due, retries the feed on its route.
  private arm(id: number, feed: number): void {
    const run = this.runs.get(id), burst = run?.bursts.get(feed), due = burst?.state?.pending?.dueMs;
    if (!run || !burst || due === undefined) return;
    clearTimeout(burst.timer);
    burst.timer = setTimeout(() => {
      burst.timer = undefined;
      if (this.runs.get(id) !== run) return;
      const [outcome] = this.burst(run, feed, [{ kind: 'takeDue', nowMs: this.host().now() }]);
      // A timer may fire a moment before its due time on this clock.
      if (outcome?.kind !== 'request' || !outcome.request) { if (burst.state?.pending) this.arm(id, feed); return; }
      burst.member++; burst.automatic = true;
      run.sink.effects([{ kind: 'retryFeeds', feeds: [feed], retry: 'automatic' }]);
      this.views(id, run);
    }, Math.max(0, due - this.host().now() + 1));
  }

  event(id: number, event: RunEvent): void {
    const run = this.runs.get(id), host = this.host(), now = host.now();
    if (!run) return;
    switch (event.kind) {
      case 'feedReady': this.settle(run, event.feed); host.post({ kind: 'feedReady', run: id, feed: event.feed }); return;
      case 'feedObserved': {
        const burst = run.bursts.get(event.feed);
        if (!burst) return;
        // The burst's own evidence: a minute of sustained progress resets its
        // count (its rolling history stays) and ends the route recovery
        // pass, as Android's processRouteNotices.
        const [, sustained] = this.burst(run, event.feed, [{ kind: 'observe', member: burst.member, nowMs: now, blocked: event.blocked,
          playingAd: false, sample: event.sample && { ...event.sample, observedAtMs: now, sampleAgeMs: 0, released: false, suppressed: false,
            renderedFrames: null, decoderGeneration: null } }, { kind: 'sustained', nowMs: now }]);
        if (sustained?.kind === 'answer' && sustained.value) host.post({ kind: 'feedHealthy', run: id, feed: event.feed, sustained: true });
        return;
      }
      case 'userRetry': host.post({ kind: 'userRetry', run: id, feed: event.feed }); return;
      // It ends the automatic retry burst, as Android's requestFeedRetry.
      case 'manualRetry': {
        const burst = run.bursts.get(event.feed); clearTimeout(burst?.timer);
        if (burst) { burst.member++; burst.automatic = false; }
        this.burst(run, event.feed, [{ kind: 'cancel' }]); this.views(id, run); return;
      }
      case 'paused': run.paused = event.paused; host.post({ kind: 'playbackPaused', run: id, paused: event.paused }); return;
      // Each burst's pending attempt is dropped and its count starts again,
      // as Android's cancelRetryPlaybackIntent. An attempt already
      // dispatched runs on; its pane no longer names it.
      case 'burstsCancelled':
        for (const [feed, burst] of run.bursts) { clearTimeout(burst.timer); burst.timer = undefined; this.burst(run, feed, [{ kind: 'cancel' }]); }
        this.views(id, run); return;
      case 'streamRemoved': {
        const burst = run.bursts.get(event.feed); clearTimeout(burst?.timer); this.burst(run, event.feed, [{ kind: 'cancel' }]);
        host.post({ kind: 'streamRemoved', run: id, feed: event.feed }); return;
      }
      case 'feedsRetired': host.post({ kind: 'feedsRetired', run: id, switch: event.switch, confirmed: event.confirmed }); return;
      case 'feedFailed': {
        const service = run.service.get(event.feed), burst = run.bursts.get(event.feed);
        if (!service || !burst) return;
        this.settle(run, event.feed);
        // The core decides which transport failure is recent enough to count,
        // for the burst and for the engine alike.
        const transport = this.evidence(service);
        // Whether the feed played just before it failed is the burst's own,
        // from its observations. The burst's restoreOffset is not used here:
        // the viewer gives the core's retry intent its own incident restore
        // (#1308).
        const [outcome] = this.burst(run, event.feed, [{ kind: 'failed', member: burst.member, failure: event.failure, live: event.live,
          allowRecovery: !run.paused, restoreOffset: true, nowMs: now, authorizationRefreshSupported: false, transientAccountReadiness: false,
          request: ++this.requests,
          evidence: { transport: transport ? { stage: 'requestOpen', ageMs: transport.ageMs, failure: transport.evidence.failure, cause: 'io',
            localCancellation: transport.evidence.localCancellation } : null,
          http: event.failure.httpStatus !== null ? { stage: 'requestOpen', ageMs: 0, status: event.failure.httpStatus } : null,
          player: event.playerFailure ?? null, periodBoundaryAgeMs: event.periodBoundaryAgeMs ?? null } }]);
        const decision: FeedAutoRecoveryDecision = outcome?.kind === 'decision' ? outcome.decision : 'skipped';
        if (decision === 'scheduled') this.arm(id, event.feed);
        host.post({ kind: 'feedFailed', run: id, feed: event.feed, failure: { failure: event.failure, transport: transport ?? null, decision,
          waiting: event.waiting, retryable: event.retryable } });
      }
    }
  }

  // An engine effect for a run, or false when it is not one.
  handle(effect: RouteEffect): boolean {
    if (!('run' in effect)) return false;
    const run = this.runs.get(effect.run);
    switch (effect.kind) {
      case 'failFeeds':
        for (const feed of effect.feeds) { const burst = run?.bursts.get(feed); clearTimeout(burst?.timer); if (run) this.burst(run, feed, [{ kind: 'cancel' }]); }
        run?.pending.push({ kind: 'failFeeds', feeds: effect.feeds, failure: effect.failure }); return true;
      case 'retryFeeds':
        if (run) for (const feed of effect.feeds) {
          const burst = run.bursts.get(feed); clearTimeout(burst?.timer);
          if (!burst) continue;
          burst.member++;
          // A route switch's first attempt spends no burst; a manual Retry starts afresh.
          this.burst(run, feed, effect.retry === 'routeSwitched'
            ? [{ kind: 'routeSwitched', restoreOffset: true, nowMs: this.host().now(), request: ++this.requests }] : [{ kind: 'cancel' }]);
        }
        run?.pending.push({ kind: 'retryFeeds', feeds: effect.feeds, retry: effect.retry }); return true;
      case 'retireFeeds':
        // A viewer that is gone has nothing left to retire.
        if (!run) { queueMicrotask(() => this.host().post({ kind: 'feedsRetired', run: effect.run, switch: effect.switch, confirmed: true })); return true; }
        for (const feed of effect.feeds) { const burst = run.bursts.get(feed); clearTimeout(burst?.timer); this.burst(run, feed, [{ kind: 'cancel' }]); }
        run.pending.push({ kind: 'retireFeeds', switch: effect.switch, feeds: effect.feeds }); return true;
      case 'notice': run?.pending.push({ kind: 'notice', notice: effect.notice }); return true;
      case 'stopViewer': run?.pending.push({ kind: 'stopViewer', reason: effect.reason }); return true;
      case 'applySharedRoute':
        // No platform that runs this module shares one route process-wide.
        queueMicrotask(() => this.host().post({ kind: 'sharedRouteApplied', run: effect.run, switch: effect.switch, ok: true })); return true;
      case 'diagnostic': try { this.diagnostic(effect.diagnostic); } catch {} return true;
      default: return false;
    }
  }

  // After each drain: each run's batched effects, then its feeds' changed
  // views.
  settled(): void {
    for (const [id, run] of this.runs) {
      const effects = run.pending.splice(0);
      if (effects.length) try { run.sink.effects(effects); } catch {}
      this.views(id, run);
    }
  }

  // A run's feeds whose route lines, pane notices, moves or retry bursts changed.
  private views(id: number, run: Run): void {
    const host = this.host(), state = host.engine.runs.find(candidate => candidate.run === id);
    const changed: RunFeedView[] = [];
    for (const feed of run.service.keys()) {
      const answer = host.query({ kind: 'feed', run: id, feed }), burst = run.bursts.get(feed);
      const view: RunFeedView = { feed, status: answer.kind === 'feed' ? answer.status : null, pane: answer.kind === 'feed' ? answer.pane : null,
        // The core's rule, as Android's ViewerRouteRun.moving: in the active
        // switch or queued for one.
        moving: state !== undefined && this.core.routeFeedMoving(state, feed),
        recovery: { attempt: burst?.state?.automaticAttemptActive && burst.automatic ? burst.state.attemptCount : null,
          pending: !!burst?.state?.pending, exhausted: !!burst?.state?.exhausted } };
      const key = JSON.stringify(view);
      if (run.views.get(feed) !== key) { run.views.set(feed, key); changed.push(view); }
    }
    if (changed.length) try { run.sink.feeds(changed); } catch {}
  }
}
