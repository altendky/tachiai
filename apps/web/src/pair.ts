import { Harness, type CommandResult, type Observation, type PlayerFactory, type PlayerSession, type RelativePlan, type Source, type TimingCore } from './player';
import { copyRequest, validRequest, type QualityKind, type QualityRequest } from './quality';
import { FixtureQualityStore, type QualityDefaults, type QualityStore } from './quality-store';
import { feedFailureOf, playbackFailureView, type PlaybackFailure } from './playback-failure';
import { feedFailure, reportedObservation, type FeedFailure } from './feed-failure';
import type { FeedRetryOrigin, FeedRetryPlan, FeedWaitingEvent, FeedWaitingKind, FeedWaitingOutcome, FeedWaitingState, SkipHoldRefusal,
  ViewerStatus, ViewerTransportMode } from '../../../build/core/web/tachiai_core_web.js';
import { PairOffsetDeviationGuard, PairOffsetRun, type PairOffsetCommand, type PairOffsetReadback, type PairOffsets } from './pair-offset';
import { START_OVER_MS, UNAVAILABLE_PLAN, coreSide, feedSamples, moved, timingSample, webSide } from './viewer-transport';
import { renderText } from './core-text';
import type { ReplayPositionStore, StoredReplayPosition } from './replay-position-record';
import type { EventMarkNotice, EventMarksEvent, EventMarksOutcome, EventMarksState, FeedSample, MarkAlignment, PairMoveEvent, PairMoveKind, PairSkipPlan, PlaybackItem,
  PairOffsetCommandOrigin, PlaybackKind, ReplayPositionSaverState, ReplayResumeLoadState, SeekOutcome, TimingSample } from '../../../build/core/web/tachiai_core_web.js';

export type Side = 'A' | 'B';
export const SIDES: readonly Side[] = ['A', 'B'];
export interface PairLifecycle {
  canWatch(selected: Readonly<Record<Side, string | undefined>>): boolean;
  retire(): Promise<void>;
  // The user's Retry or a waiting check retries this feed, which ends its
  // automatic retry burst (Android's requestFeedRetry).
  retried?(sourceId: string): void;
  // The route engine's view of a feed: a route switch is moving it, or it
  // found every configured route failed.
  route?(sourceId: string): { moving: boolean; exhausted: boolean } | undefined;
  // The user's Retry after every route failed: the engine walks them again
  // and retries the feed itself. The feed's next attempt carries it.
  routeRetry?(sourceId: string): void;
}
export const TIMING_STEPS = [100, 250, 500, 1000, 5000] as const;
export interface Mix { overall: number; balance: number; muteA: boolean; muteB: boolean }
export interface Position { x: number; y: number }
export interface Rect { left: number; top: number; width: number; height: number }
export interface PairObservation {
  mode: 'sources' | 'viewer';
  selected: Record<Side, string | undefined>;
  feeds: Record<Side, Observation | undefined>;
  results: Record<Side, CommandResult | undefined>;
  // Closed, privacy-safe classification of each failed feed (Status panel).
  failures: Record<Side, PlaybackFailure | undefined>;
  // Each failed feed's reported failure (the core's), which its pane shows.
  feedFailures: Record<Side, FeedFailure | undefined>;
  // A feed waiting for its show to go live (#587).
  waiting: Record<Side, FeedWaitingView | undefined>;
  // When a channel's not-airing or not-open refusal was observed (#557).
  notAiringCheckedAt: Record<Side, number | undefined>;
  desiredPlaying: boolean;
  busy: boolean;
  stopping: boolean;
  retrying: Record<Side, boolean>;
  // Whether each feed can be retried now (the core's feed_retry_available).
  retryAvailable: Record<Side, boolean>;
  mix: Mix;
  primary: Side;
  floating: Position;
  fitVideo: boolean;
  requestedAdjustmentMs: number;
  adjustmentValid: boolean;
  status: CommandResult | 'stopped' | 'background' | 'cleanup-failed';
  qualityStore: 'loading' | 'ready' | 'failed';
  savingQuality: boolean;
  qualityMessage?: 'save-failed' | 'read-failed' | 'video-saved' | 'audio-saved' | 'video-reset' | 'audio-reset';
  qualityApplication: Record<Side, CommandResult | undefined>;
  watchAllowed: boolean;
  // The remembered pair offset, when this viewer saves them (#897).
  pairOffset?: PairOffsetReadback;
  // Replay and live navigation (#655, #660): the position row's feed, Start
  // over's replay, whether Live shows and would move nothing, and each live
  // feed's Back to live in ⋯ More (true: enabled).
  transport?: TransportTarget;
  startOver?: TransportTarget;
  liveView: boolean;
  atLive: boolean;
  backToLive: Record<Side, boolean | undefined>;
  // A skip, Live, Start over or Back to live is settling.
  skipping: boolean;
  // This viewer's move holds the pair.
  holding: boolean;
  // A feed seeking to its remembered position: that position (#655 part 2).
  resuming: Record<Side, number | undefined>;
  // Which controller runs the transport, from the ready feeds (the core's
  // rule, UX-027), and whether a ready feed's play is requested.
  transportMode: ViewerTransportMode;
  // Each feed the transport runs over: ready, not failed or waiting.
  attached: Record<Side, boolean>;
  transportPlaying: boolean;
  // The latest Play the viewer ran itself as a feed joined (its preparation,
  // or a saved offset's restore), as Android's playReadyFeeds; `rejoin`: a
  // retried feed joined its still-playing partner (#737).
  autoPlay?: AutoPlay;
  // The Status line the latest skip, Live or Start over left (the shared
  // core's, as Android's NativeMixedPair sets it).
  moveStatus?: MoveStatus;
}

export interface AutoPlay { count: number; result: CommandResult; rejoin: boolean }
export interface MoveStatus { count: number; status: ViewerStatus }

// The position row's feed: the primary feed of a pair, else the other. On a
// live feed the bar spans its window up to its live point (durationMs) and
// the position reads as the distance behind it (#660). anyLive: a selected
// feed is live.
export interface TransportTarget { side: Side; positionMs: number; durationMs: number; live: boolean; anyLive: boolean }
// A move's plan; reason: why a pair refused after holding both feeds, naming the feed.
export interface PairMove { plan: PairSkipPlan; reason?: SkipHoldRefusal }
// Mark (#973): each side's Mark, whether both feeds can be marked now, and
// the line under the Mark buttons.
export interface MarkView { marked: Record<Side, boolean>; canMark: boolean; notice: EventMarkNotice }
// A timing adjustment (Advance, or Mark's alignment): its plan's outcome,
// whether the 6:00 delay limit or the windows' combined room refused it,
// and whether both feeds were held.
export interface TimingAttempt {
  kind: 'nudge' | 'align'; deltaMs: number; planned: SeekOutcome; delayLimited: boolean; availableMs: number | null; held: boolean;
}
// Remembered replay positions (#655 part 2): the store and each selected
// source's public catalog item (none: nothing is remembered for it).
export interface ReplayPositions {
  readonly store: ReplayPositionStore;
  item(sourceId: string): PlaybackItem | undefined;
}

export interface FeedWaitingView { kind: FeedWaitingKind; startEpochMs?: number; lastCheckedEpochMs?: number; notOpen: boolean }

// Each feed's gain from the shared core's mix (#991): a pair's centre-unity
// profile, or a single feed at the overall volume. The core computes in
// single precision, as Android's Float player volume does; a media element's
// volume is a double, so the gain is rounded back to the decimal the mix
// means (0.8, not 0.800000011920929). Every mix gain has at most four
// decimals, well within six.
const gainDecimal = (gain: number) => Math.round(gain * 1e6) / 1e6;
export function gains(core: TimingCore, mix: Mix, paired = true): Record<Side, number> {
  const { a, b } = core.viewerMixGains(mix, paired);
  return { A: gainDecimal(a), B: gainDecimal(b) };
}

// As Android's READY: the feed's media can play and is not seeking. A
// metadata-only element can still have its first seek replaced, for example
// by Shaka's own start-position seek, which lands after its load resolves.
function mediaReady(player: PlayerSession | undefined): boolean {
  const surface = player?.surface;
  return !!player && !player.observe().seeking &&
    (!(surface instanceof HTMLVideoElement) || surface.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA);
}

// The elapsed clock for waiting checks, in whole milliseconds as the core takes.
const elapsedMs = () => Math.floor(performance.now());
// A uniform jitter sample from 0 to the core's JITTER_SCALE.
const waitingJitter = () => Math.floor(Math.random() * 1_000_001);

// Bounds the wait for a fresh feed's media before its position is restored.
const RESTORE_READY_TIMEOUT_MS = 10_000;

// Waits until a freshly loaded feed's media is ready, the feed stops being
// current or ready, or the bound passes.
function untilMediaReady(player: PlayerSession, current: () => boolean): Promise<'ready' | 'stopped' | 'timed-out'> {
  return new Promise((resolve) => {
    const started = performance.now();
    const check = () => {
      const result = !current() || player.observe().state !== 'ready' ? 'stopped' : mediaReady(player) ? 'ready' :
        performance.now() - started >= RESTORE_READY_TIMEOUT_MS ? 'timed-out' : undefined;
      if (result) { clearInterval(timer); resolve(result); }
    };
    const timer = window.setInterval(check, 50);
    check();
  });
}

// The shared core's bounds (#991), with TwoFeedViewerState's defaults;
// geometry never changes ownership. The web has no floating-size menu
// (UX-009), so the floating feed keeps the default Medium size.
export function pairBounds(core: TimingCore, width: number, height: number, landscape: boolean, primary: Side,
  floating: Position, aspectA = 16 / 9, aspectB = 16 / 9,
  floatingRight = width, floatingBottom = height, floatingTop = 0): Record<Side, Rect> {
  // As Android, the core takes whole pixels.
  const px = (value: number) => Math.max(0, Math.round(value));
  const { a, b } = core.twoFeedBounds({ width: px(width), height: px(height), landscape, primaryA: primary === 'A',
    aspectA, aspectB, floatingX: floating.x, floatingY: floating.y, floatingTop: px(floatingTop),
    floatingRight: px(floatingRight), floatingBottom: px(floatingBottom), floatingSize: 'medium' });
  return { A: a, B: b };
}

// Provider-free controller milestone. Sources come from a closed fixture catalogue,
// never pasted URLs, tokens or account records. Full product UI remains separate.
export class PairFixture {
  readonly slots: Record<Side, Harness>;
  private readonly sources: Map<string, Source>;
  private selected: Record<Side, string | undefined> = { A: undefined, B: undefined };
  private results: Record<Side, CommandResult | undefined> = { A: undefined, B: undefined };
  private positions: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private retrying: Record<Side, boolean> = { A: false, B: false };
  private feedRuns: Record<Side, number> = { A: 0, B: 0 };
  private generation = 0;
  private playGeneration = 0;
  private pendingPlay?: number;
  private preparing: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private timing?: object;
  private mode: 'sources' | 'viewer' = 'sources';
  private desiredPlaying = false;
  private autoPlay: AutoPlay | undefined;
  private stopping = false;
  private cleanupFailed = false;
  private mix: Mix = { overall: 50, balance: 50, muteA: false, muteB: false };
  private primary: Side = 'A';
  private floating: Position = { x: 1, y: 0 };
  private fitVideo = true;
  private adjustment = 0;
  private adjustmentValid = true;
  private status: PairObservation['status'] = 'stopped';
  private defaults: QualityDefaults = {};
  private overrides: Record<Side, Partial<Record<QualityKind, QualityRequest>>> = { A: {}, B: {} };
  private qualityStore: PairObservation['qualityStore'] = 'loading';
  private qualityMessage?: PairObservation['qualityMessage'];
  private qualitySave?: object;
  private qualityApplication: PairObservation['qualityApplication'] = { A: undefined, B: undefined };
  private readGeneration = 0;
  private readonly store: QualityStore;
  private presentationActive = false;
  private retirement?: Promise<void>;
  private released = false;
  private readonly unsubscribe: void | (() => void);
  private offsetRun?: PairOffsetRun;
  private offsetToken?: { a: unknown; b: unknown };
  private offsetScheduled = false;
  // A joining feed held while the pair's saved offset loads or is restored.
  private offsetDeferredPlay = false;
  // Moved-feed recovery (Android's PairOffsetDeviationGuard) for this viewer
  // run, and a revision of the pair's settled timing moves, which supersede
  // its frozen relationship as Android's timing settlements do.
  private offsetDeviation?: PairOffsetDeviationGuard;
  private settlements = 0;
  // Waiting for live shows (#587): each slot's state in the core, the feed
  // run whose failure it has seen, and the one-second ticker that runs its checks.
  private waiting: Record<Side, FeedWaitingState | null> = { A: null, B: null };
  private waitingChecks = 0;
  private failedRuns: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private notAiring: Record<Side, { run: number; at: number } | undefined> = { A: undefined, B: undefined };
  private waitingTimer?: ReturnType<typeof setInterval>;
  // Replay and live navigation (#655, #660): the settling move, when it
  // started, and announcements for the viewer to show.
  private move?: object;
  private moveStartedAt = -Infinity;
  private movedStatus?: MoveStatus;
  private announcements: string[] = [];
  // Remembered replay positions (#655 part 2): each slot's stored key, the
  // load of the saved positions, the saved position each slot may still
  // resume, the saver, and each slot's resume.
  private positionKeys: Record<Side, string | undefined> = { A: undefined, B: undefined };
  private positionsLoad?: Promise<void>;
  private saved: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private saver?: ReplayPositionSaverState;
  private saveTimer?: ReturnType<typeof setInterval>;
  // A slot that finished preparing; only its positions are remembered.
  private prepared: Record<Side, boolean> = { A: false, B: false };
  private resumeFromSaved: Record<Side, boolean> = { A: false, B: false };
  private resuming: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private resumed: Record<Side, { positionMs: number; durationMs: number } | undefined> = { A: undefined, B: undefined };
  private resumeNoticePending = false;
  // A resume that did not finish loading in time fails its feed.
  private resumeTimedOut: Record<Side, boolean> = { A: false, B: false };
  // Timing (#973): the last adjustment's plan. Mark: the marks of the
  // current players, the last alignment's message and a counter of mark changes.
  private attempt?: TimingAttempt;
  private marks: EventMarksState | null = null;
  private markPlayers?: { a: PlayerSession | undefined; b: PlayerSession | undefined };
  private markMessage: MarkAlignment | null = null;
  private markGeneration = 0;
  // The last timing adjustment's plan, for its status text.
  get lastTiming(): TimingAttempt | undefined { return this.attempt && { ...this.attempt }; }
  get revision(): number { return this.generation; }
  get cleanupConfirmed(): boolean { return this.mode === 'sources' && !this.stopping && !this.cleanupFailed; }

  // Detach a retired controller; actual media cleanup is acknowledged separately.
  release(): void {
    if (this.mode !== 'sources' || this.stopping) throw new Error('Viewer still owns playback.');
    if (this.released) return;
    this.released = true; ++this.readGeneration;
    this.stopWaiting(); this.stopSaving();
    if (typeof this.unsubscribe === 'function') this.unsubscribe();
  }

  constructor(private readonly core: TimingCore, mounts: Record<Side, HTMLElement>, sources: readonly Source[],
    private readonly changed: () => void,
    store?: QualityStore, factory?: PlayerFactory, private readonly lifecycle?: PairLifecycle,
    private readonly offsets?: PairOffsets, private readonly replayPositions?: ReplayPositions) {
    if (sources.some(source => source.kind !== 'fixture') && (!store || !factory || !lifecycle))
      throw new Error('Provider presentation dependencies required.');
    this.store = store ?? new FixtureQualityStore(sources.map(source => source.id));
    this.sources = new Map(sources.map((source) => [source.id, source]));
    this.slots = {
      A: new Harness(core, mounts.A, () => this.publish(), factory),
      B: new Harness(core, mounts.B, () => this.publish(), factory),
    };
    this.unsubscribe = this.store.subscribe(() => { if (!this.released) void this.reloadDefaults(); });
    void this.reloadDefaults();
  }

  private async reloadDefaults(): Promise<void> {
    if (this.released) return;
    const read = ++this.readGeneration;
    try {
      const values = await this.store.read();
      if (read !== this.readGeneration) return;
      this.defaults = values; this.qualityStore = 'ready';
      if (this.qualityMessage === 'read-failed') this.qualityMessage = undefined;
      this.applyQuality();
    } catch {
      if (read !== this.readGeneration) return;
      this.qualityStore = 'failed'; this.qualityMessage = 'read-failed';
    }
    this.publish();
  }

  readQuality(side: Side, kind: QualityKind) {
    const streamDefault = this.defaults[this.selected[side] ?? '']?.[kind] ?? null;
    const feedOverride = this.overrides[side][kind];
    return { streamDefault: copyRequest(streamDefault),
      feedOverride: feedOverride === undefined ? undefined : copyRequest(feedOverride),
      effective: copyRequest(feedOverride === undefined ? streamDefault : feedOverride),
      scope: feedOverride === undefined ? 'Stream default' : 'Feed override (this session)' };
  }

  private applyQuality(): void {
    if (this.mode !== 'viewer' || this.timing || this.qualitySave) return;
    for (const side of SIDES) {
      const player = this.slots[side].current;
      if (player?.observe().state === 'ready') this.qualityApplication[side] = player.setQualityPreferences({
        video: this.readQuality(side, 'video').effective, audio: this.readQuality(side, 'audio').effective });
    }
  }

  setQualityOverride(side: Side, kind: QualityKind, request: QualityRequest | undefined): CommandResult {
    if (this.mode !== 'viewer' || this.timing || this.qualitySave || this.qualityStore !== 'ready') return 'unavailable';
    if (request !== undefined && !validRequest(request, kind)) return 'invalid';
    if (request === undefined) delete this.overrides[side][kind];
    else this.overrides[side][kind] = copyRequest(request);
    // As Android's, a new choice replaces the panel's message.
    if (this.qualityMessage !== 'read-failed') this.qualityMessage = undefined;
    this.applyQuality(); this.publish(); return this.qualityApplication[side] ?? 'unavailable';
  }

  async saveQualityDefault(side: Side, kind: QualityKind, reset = false): Promise<CommandResult> {
    if (this.mode !== 'viewer' || this.timing || this.qualitySave || this.qualityStore !== 'ready') return 'unavailable';
    const id = this.selected[side];
    if (!id) return 'unavailable';
    const owner = {}, run = this.generation;
    this.qualitySave = owner; this.qualityMessage = undefined; this.publish();
    try {
      const values = await this.store.save(id, kind, reset ? null : this.readQuality(side, kind).effective);
      if (run !== this.generation || this.qualitySave !== owner) {
        // The write can commit after retirement. Adopt only a new store read
        // under its own current read generation, never the retired save's
        // snapshot, override, playback owner or result.
        await this.reloadDefaults();
        return 'cancelled';
      }
      // Supersede any older read, including a cross-tab notification in flight.
      ++this.readGeneration;
      this.defaults = values;
      this.qualityMessage = `${kind}-${reset ? 'reset' : 'saved'}`;
      return 'completed';
    } catch {
      if (run !== this.generation || this.qualitySave !== owner) return 'cancelled';
      this.qualityMessage = 'save-failed'; return 'failed';
    } finally {
      if (this.qualitySave === owner) {
        this.qualitySave = undefined;
        this.applyQuality(); this.publish();
      }
    }
  }

  private publish(): void {
    if (this.released) return;
    for (const side of SIDES) {
      const observation = this.slots[side].current?.observe();
      // A replay's last position counts once it has prepared (resumed), so a
      // Retry before then resumes its saved position (#655 part 2).
      if (observation?.state === 'ready' && observation.positionMs !== undefined && (this.prepared[side] || observation.live))
        this.positions[side] = observation.positionMs;
      // Each feed attempt's failure is decided once.
      if (this.feedFailed(side) && this.failedRuns[side] !== this.feedRuns[side]) {
        this.failedRuns[side] = this.feedRuns[side]; this.offsetRun?.feedFailed(); this.feedFailedOnce(side);
      }
    }
    if (this.offsetRun && !this.offsetScheduled) {
      this.offsetScheduled = true;
      queueMicrotask(() => { this.offsetScheduled = false; this.processOffset(); });
    }
    this.changed();
  }

  refresh(): void { this.publish(); }

  // Whether this slot's current feed attempt failed: its session, its player
  // could not be created, or its settled preparation failed.
  private feedFailed(side: Side): boolean {
    if (this.mode !== 'viewer' || this.selected[side] === undefined) return false;
    const current = this.slots[side].current;
    return (current ? current.observe().state === 'failed' : this.slots[side].failure !== undefined) ||
      this.results[side] === 'failed' && this.preparing[side] === undefined;
  }

  // The failure this slot reports: the core's failure latch over what its
  // session observed (which cause wins).
  private reportedFailure(side: Side): PlaybackFailure | undefined {
    const observed = this.slots[side].failureObservations.map(({ kind, failure }) =>
      ({ kind, failure: playbackFailureView(failure) ?? { stage: 'unknown' } as PlaybackFailure }));
    return reportedObservation(this.core, observed, failure => feedFailureOf(this.core, failure));
  }

  private feedFailure(side: Side): FeedFailure | undefined {
    if (!this.feedFailed(side) && this.results[side] !== 'failed') return undefined;
    // A resume that stopped loading, or never arrived (#747).
    if (this.resumeTimedOut[side] && !this.slots[side].current?.failure?.()) return feedFailure('preparationTimeout');
    return feedFailureOf(this.core, this.reportedFailure(side));
  }

  private applyWaiting(side: Side, events: FeedWaitingEvent[]): FeedWaitingOutcome[] {
    const applied = this.core.feedWaitingApply(this.waiting[side], events);
    this.waiting[side] = applied.state;
    return applied.outcomes;
  }
  private waitingActive(side: Side): boolean { return this.waiting[side]?.active === true; }

  // Android's updateWaiting: whether this failure keeps (or puts) the feed in
  // waiting. A channel's off-air refusal remembers when it was checked (#557).
  // The core's failure plan decides what else the failure does (#1308).
  private feedFailedOnce(side: Side): void {
    const failure = this.feedFailure(side), source = this.sources.get(this.selected[side] ?? '');
    if (!failure) return;
    const plan = this.core.feedFailurePlan({ failure, retryAvailable: this.retryAvailable(side), resumed: true,
      closing: this.released || this.stopping, explicitPlaybackHeld: !this.desiredPlaying });
    const channel = source?.kind === 'provider' && source.channel === true;
    // No web provider looks up a scheduled start, so every check counts as looked up.
    this.applyWaiting(side, [plan.waitingAllowed ? { kind: 'failed', failure, channel, lookedUp: true, nowElapsedMs: elapsedMs(),
      nowEpochMs: Date.now(), transientAccount: false, jitter: waitingJitter() } : { kind: 'cancel' }]);
    // Play again starts an ended replay from its beginning, not its last position.
    if (plan.forgetReplayPosition) this.positions[side] = undefined;
    this.notAiring[side] = plan.notAiringChecked ? { run: this.feedRuns[side], at: Date.now() } : undefined;
    this.syncWaiting();
  }

  // The ticker runs only while a feed waits in an open viewer.
  private syncWaiting(): void {
    const needed = !this.released && this.mode === 'viewer' && SIDES.some(side => this.waitingActive(side));
    if (needed && this.waitingTimer === undefined) this.waitingTimer = setInterval(() => this.processWaitingChecks(), 1000);
    else if (!needed && this.waitingTimer !== undefined) { clearInterval(this.waitingTimer); this.waitingTimer = undefined; }
  }

  private stopWaiting(): void {
    this.waiting = { A: null, B: null };
    this.failedRuns = { A: undefined, B: undefined }; this.notAiring = { A: undefined, B: undefined };
    this.syncWaiting();
  }

  // Each due check is an ordinary fresh retry of that feed only; the pane's
  // countdown and Last checked refresh with each pass.
  private processWaitingChecks(): void {
    if (this.released || this.mode !== 'viewer') { this.syncWaiting(); return; }
    const now = elapsedMs();
    for (const side of SIDES) {
      if (!this.waitingActive(side) || this.retrying[side] || !this.feedFailed(side)) continue;
      const check = ++this.waitingChecks, [due] = this.applyWaiting(side, [{ kind: 'takeDue', nowElapsedMs: now, check }]);
      if (due?.kind !== 'check' || due.check === null) continue;
      const plan = this.retryPlan(side, 'waitingCheck');
      if (plan.kind !== 'reopen') this.applyWaiting(side, [{ kind: 'deferred', check, nowElapsedMs: now }]);
      else void this.reopen(side, plan);
    }
    this.syncWaiting();
    this.publish();
  }

  // Check now (#587): checks at once and restarts the cadence.
  checkNow(side: Side): CommandResult {
    if (this.mode !== 'viewer' || !this.waitingActive(side)) return 'unavailable';
    const [checked] = this.applyWaiting(side, [{ kind: 'checkNow', nowElapsedMs: elapsedMs() }]);
    if (checked?.kind !== 'answer' || !checked.value) return 'unavailable';
    this.processWaitingChecks();
    return 'completed';
  }

  // The pane's recovery action, as Android's onRecoverFeed: a waiting feed
  // checks now; otherwise the failure's own action, if it has one.
  async recover(side: Side): Promise<CommandResult> { return this.requestRetry(side, 'pane'); }

  private watchAvailable(): boolean {
    // One or two selected feeds, as on Android (#888).
    if (this.released || this.stopping || this.cleanupFailed || this.qualityStore !== 'ready' || this.qualitySave || !this.selected.A && !this.selected.B) return false;
    try { return this.lifecycle?.canWatch({ ...this.selected }) ?? true; } catch { return false; }
  }

  observe(): PairObservation {
    return {
      mode: this.mode, selected: { ...this.selected },
      feeds: { A: this.slots.A.current?.observe(), B: this.slots.B.current?.observe() },
      results: { ...this.results },
      failures: { A: this.reportedFailure('A'), B: this.reportedFailure('B') },
      feedFailures: { A: this.feedFailure('A'), B: this.feedFailure('B') },
      waiting: { A: this.waitingView('A'), B: this.waitingView('B') },
      notAiringCheckedAt: { A: this.notAiringAt('A'), B: this.notAiringAt('B') },
      desiredPlaying: this.desiredPlaying,
      busy: this.timing !== undefined || this.offsetRun?.busy === true, stopping: this.stopping, retrying: { ...this.retrying },
      retryAvailable: { A: this.retryAvailable('A'), B: this.retryAvailable('B') },
      mix: { ...this.mix }, primary: this.primary, floating: { ...this.floating }, fitVideo: this.fitVideo,
      requestedAdjustmentMs: this.adjustment, adjustmentValid: this.adjustmentValid, status: this.status,
      qualityStore: this.qualityStore, savingQuality: this.qualitySave !== undefined, qualityMessage: this.qualityMessage,
      qualityApplication: { ...this.qualityApplication },
      watchAllowed: this.watchAvailable(),
      ...(this.offsetRun ? { pairOffset: this.offsetRun.readback(this.offsetBound() !== undefined) } : {}),
      ...this.navigation(),
      skipping: this.settling, holding: this.move !== undefined, resuming: { ...this.resuming },
      transportMode: this.core.viewerTransportMode(this.paired, this.attached('A'), this.attached('B')),
      attached: { A: this.attached('A'), B: this.attached('B') },
      transportPlaying: SIDES.some(side => this.attached(side) && this.slots[side].current?.observe().paused === false),
      ...(this.autoPlay ? { autoPlay: { ...this.autoPlay } } : {}),
      ...(this.movedStatus ? { moveStatus: { ...this.movedStatus } } : {}),
    };
  }

  // A feed the transport controls, as Android attaches a prepared member to
  // its controller until the feed fails: ready, and not failed or waiting.
  private attached(side: Side): boolean {
    return this.mode === 'viewer' && this.selected[side] !== undefined && this.slots[side].current?.observe().state === 'ready' &&
      !this.feedFailed(side) && !this.waitingActive(side);
  }

  // Records Play the viewer ran itself as a feed joined.
  private autoPlayed(result: CommandResult, rejoin = false): void {
    if (result === 'cancelled' || this.mode !== 'viewer') return;
    this.autoPlay = { count: (this.autoPlay?.count ?? 0) + 1, result, rejoin: rejoin && result === 'completed' };
    this.publish();
  }
  private joinPlay(): void { void this.play(true).then(result => this.autoPlayed(result)); }

  private waitingView(side: Side): FeedWaitingView | undefined {
    const state = this.waiting[side];
    if (!state?.active) return undefined;
    return { kind: state.kind, notOpen: state.notOpen, ...(state.startEpochMs === null ? {} : { startEpochMs: state.startEpochMs }),
      ...(state.lastCheckedEpochMs === null ? {} : { lastCheckedEpochMs: state.lastCheckedEpochMs }) };
  }
  private notAiringAt(side: Side): number | undefined {
    const value = this.notAiring[side];
    return value && value.run === this.feedRuns[side] && this.feedFailure(side) ? value.at : undefined;
  }

  assign(side: Side, id: string): CommandResult {
    if (this.mode !== 'sources' || id !== '' && !this.sources.has(id)) return 'invalid';
    this.selected[side] = id || undefined;
    this.publish();
    return 'completed';
  }

  async watch(): Promise<CommandResult> {
    if (!this.watchAvailable()) return 'unavailable';
    this.presentationActive = true; this.retirement = undefined;
    const run = ++this.generation;
    ++this.playGeneration;
    this.pendingPlay = undefined;
    this.preparing = { A: undefined, B: undefined };
    this.mode = 'viewer'; this.desiredPlaying = true; this.timing = undefined;
    this.overrides = { A: {}, B: {} };
    this.qualityApplication = { A: undefined, B: undefined };
    this.mix = { overall: 50, balance: 50, muteA: false, muteB: false };
    this.primary = 'A'; this.floating = { x: 1, y: 0 }; this.fitVideo = true;
    this.adjustment = 0; this.adjustmentValid = true;
    this.attempt = undefined; this.clearMarks(); this.markPlayers = undefined;
    this.offsetRun?.close(); this.offsetToken = undefined; this.offsetDeferredPlay = false;
    // Only a pair has a remembered offset; a single feed has none, as on Android.
    const { A, B } = this.selected;
    this.offsetRun = this.offsets && A !== undefined && B !== undefined ? new PairOffsetRun(this.core, this.offsets, { A, B }, () => this.publish()) : undefined;
    this.offsetDeviation = this.offsetRun && new PairOffsetDeviationGuard(this.core);
    this.positions = { A: undefined, B: undefined };
    this.results = { A: undefined, B: undefined };
    this.retrying = { A: false, B: false };
    this.stopWaiting();
    this.move = undefined; this.moveStartedAt = -Infinity; this.announcements = [];
    this.autoPlay = undefined; this.movedStatus = undefined;
    this.loadPositions(run);
    this.status = 'unavailable';
    this.publish();
    // An empty slot gets no player or preparation.
    const outcomes = await Promise.all(SIDES.filter((side) => this.selected[side]).map((side) => this.prepare(side, run)));
    if (run !== this.generation) return 'cancelled';
    this.status = outcomes.includes('completed') ? 'completed' : outcomes.includes('blocked') ? 'blocked' : 'failed';
    this.publish();
    return this.status;
  }

  private async prepare(side: Side, run: number, retrying = false, cleanupDeadlineMs?: number): Promise<CommandResult> {
    const feedRun = ++this.feedRuns[side];
    this.preparing[side] = feedRun;
    this.prepared[side] = false; this.resumeTimedOut[side] = false; this.resuming[side] = undefined;
    try { return await this.prepareFeed(side, run, feedRun, retrying, cleanupDeadlineMs); }
    finally {
      if (run === this.generation && this.preparing[side] === feedRun) {
        this.preparing[side] = undefined;
        this.reconcileBlockedPlay();
        this.publish();
      }
    }
  }

  private reconcileBlockedPlay(): void {
    if (!this.desiredPlaying || this.pendingPlay === this.playGeneration ||
        SIDES.some((side) => this.preparing[side] !== undefined)) return;
    if (SIDES.some((side) => this.results[side] === 'blocked') &&
        !SIDES.some((side) => {
          const feed = this.slots[side].current?.observe();
          return feed?.state === 'ready' && !feed.paused;
        })) this.desiredPlaying = false;
  }

  private async prepareFeed(side: Side, run: number, feedRun: number, retrying: boolean, cleanupDeadlineMs?: number): Promise<CommandResult> {
    const source = this.sources.get(this.selected[side] ?? '');
    if (!source) return 'invalid';
    const current = () => this.mode === 'viewer' && run === this.generation && feedRun === this.feedRuns[side];
    let outcome = await this.slots[side].open(source, cleanupDeadlineMs);
    if (!current()) return 'cancelled';
    // Cleanup left unconfirmed, at once or past a retry's deadline, stops
    // playback, as Android's PlaybackCleanupUnconfirmed.
    if (this.slots[side].cleanupFailed) {
      this.cleanupFailed = true;
      await this.stop();
      return 'failed';
    }
    const player = this.slots[side].current;
    // A waiting feed's show went live: it plays, even after a user pause (#587).
    let wake = false;
    if (outcome === 'completed' && player && this.waitingActive(side)) {
      this.applyWaiting(side, [{ kind: 'started' }]); this.syncWaiting();
      wake = !this.desiredPlaying; this.desiredPlaying = true;
    }
    if (outcome === 'completed' && player) {
      this.qualityApplication[side] = player.setQualityPreferences({ video: this.readQuality(side, 'video').effective, audio: this.readQuality(side, 'audio').effective });
      this.applyMix();
      const restore = retrying ? this.positions[side] : undefined;
      // Only a replay resumes a position; a live feed starts at its live
      // point, as on Android.
      if (player.observe().live !== true) {
        // A replay waits for its remembered position, then resumes it, or
        // a Retry this session's last position (#655 part 2).
        if (this.positionKeys[side] !== undefined) await this.positionsLoad;
        if (!current() || this.slots[side].current !== player) return 'cancelled';
        const target = restore === undefined && this.saved[side] === undefined ? null :
          this.core.replayResumeTargetMs(retrying, restore ?? null, this.saved[side] ?? null);
        if (target !== null && player.observe().seekable) outcome = await this.resume(side, player, target,
          !(retrying && restore !== undefined), () => current() && this.slots[side].current === player);
      }
      if (!current() || this.slots[side].current !== player) return 'cancelled';
      // As Android's pairOffsetBlocksPlay, the feed that completes the pair
      // waits for the saved offset to load and be restored, so the restore
      // happens before it plays. processOffset then restores or starts it.
      if (outcome === 'completed' && this.desiredPlaying && this.offsetGatesJoin(side)) this.offsetDeferredPlay = true;
      else if (outcome === 'completed' && this.desiredPlaying) {
        const playRun = this.playGeneration;
        // A retried feed rejoins a partner that plays on (Android's rejoin).
        const other = side === 'A' ? 'B' : 'A';
        const rejoin = this.retrying[side] && this.attached(other) && this.slots[other].current?.observe().paused === false;
        outcome = await player.play();
        if (!current() || this.slots[side].current !== player) return 'cancelled';
        if (playRun !== this.playGeneration) return 'completed';
        this.autoPlayed(outcome, rejoin);
      }
    }
    this.results[side] = outcome;
    // A saved position is resumed once; a later Retry uses this session's.
    if (outcome === 'completed' || outcome === 'blocked') { this.prepared[side] = true; this.saved[side] = undefined; }
    // The partner a user paused plays again too; a held saved-offset join
    // starts both itself once restored.
    if (wake && outcome === 'completed' && !this.offsetDeferredPlay) this.joinPlay();
    return outcome;
  }

  // An explicit Play or Pause supersedes an unstarted saved-offset restore, as on Android.
  async play(restoring = false): Promise<CommandResult> {
    if (this.mode !== 'viewer' || this.timing || !restoring && (this.offsetRun?.busy || this.move)) return 'unavailable';
    if (!restoring) this.offsetRun?.skipStartup();
    this.desiredPlaying = true; this.offsetDeferredPlay = false;
    const run = ++this.playGeneration, generation = this.generation;
    this.pendingPlay = run;
    this.publish();
    const players = SIDES.map((side) => ({ side, player: this.slots[side].current }))
      .filter((entry) => entry.player?.observe().state === 'ready');
    const outcomes = await Promise.all(players.map(async ({ side, player }) => {
      const outcome = await player!.play();
      if (generation !== this.generation || run !== this.playGeneration || this.slots[side].current !== player) return 'cancelled';
      this.results[side] = outcome;
      return outcome;
    }));
    if (generation !== this.generation || run !== this.playGeneration) return 'cancelled';
    this.pendingPlay = undefined;
    this.status = outcomes.includes('completed') ? 'completed' : outcomes.includes('blocked') ? 'blocked' : 'unavailable';
    this.reconcileBlockedPlay();
    this.publish();
    return this.status;
  }

  pause(): boolean {
    this.offsetRun?.skipStartup();
    const held = this.hold();
    this.savePositions(true);
    return held;
  }

  private hold(): boolean {
    this.desiredPlaying = false; this.offsetDeferredPlay = false;
    return this.holdFeeds();
  }

  // Pauses both feeds without changing the requested play state.
  private holdFeeds(): boolean {
    ++this.playGeneration;
    let held = true;
    for (const side of SIDES) {
      try { this.slots[side].current?.pause(); } catch { held = false; }
    }
    this.publish();
    return held;
  }

  setMix(update: Partial<Mix>): CommandResult {
    const next = { ...this.mix, ...update };
    const mix: Mix = { overall: next.overall, balance: next.balance, muteA: next.muteA, muteB: next.muteB };
    // As Android's, a mix is whole percentages in range.
    if (![mix.overall, mix.balance].every(Number.isSafeInteger) || typeof mix.muteA !== 'boolean' ||
        typeof mix.muteB !== 'boolean' || !this.core.viewerMixValid(mix)) return 'invalid';
    this.mix = mix;
    this.applyMix();
    this.publish();
    return 'completed';
  }

  // A single feed uses overall volume directly; a missing partner does not
  // halve it (NativePairViewer).
  private applyMix(): void {
    const gain = gains(this.core, this.mix, this.paired);
    this.slots.A.current?.setGain(gain.A, this.mix.muteA);
    this.slots.B.current?.setGain(gain.B, this.mix.muteB);
  }

  // Both feeds are selected; pair-only controls (Timing, mix, swap) need this.
  get paired(): boolean { return this.selected.A !== undefined && this.selected.B !== undefined; }

  swap(): void {
    if (!this.paired) return;
    this.primary = this.primary === 'A' ? 'B' : 'A';
    this.publish();
  }

  moveFloating(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this.floating = { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
    this.publish();
  }

  toggleFitVideo(): void {
    if (this.mode !== 'viewer') return;
    this.fitVideo = !this.fitVideo;
    this.publish();
  }

  async advance(side: Side, stepMs: number): Promise<CommandResult> {
    if (this.qualitySave) return 'unavailable';
    if (this.mode !== 'viewer' || this.timing || this.move || !TIMING_STEPS.some((value) => value === stepMs)) return 'unavailable';
    // An Advance replaces the last Mark's alignment message.
    this.markMessage = null; ++this.markGeneration;
    // A settled Advance updates the pair's remembered offset (#897).
    const delta = side === 'A' ? stepMs : -stepMs;
    if (this.offsetRun?.busy) return 'unavailable';
    this.offsetRun?.skipStartup();
    const token = this.offsetBound(), session = this.offsetRun?.session;
    const command = token && session?.planManual(token, delta);
    if (token && session && !command) { this.publish(); return 'unavailable'; }
    return this.adjust('nudge', delta, command || undefined);
  }

  // Turns the remembered pair offset on or off, as Android's Offset control.
  async setOffsetEnabled(enabled: boolean): Promise<CommandResult> {
    if (this.mode !== 'viewer' || this.timing || this.move || this.qualitySave || this.offsetRun?.busy) return 'unavailable';
    const token = this.offsetBound(), run = this.offsetRun, session = run?.session;
    if (!token || !run || !session) return 'unavailable';
    run.skipStartup();
    const command = session.planToggle(token, enabled);
    if (!command) { this.publish(); return 'unavailable'; }
    run.toggleRequested(enabled);
    return this.adjust('align', command.deltaMs, command);
  }

  // The current pair's offset token, bound once both feeds are ready. A
  // replaced feed is a new pair, whose applied offset is unknown.
  private offsetBound(): object | undefined {
    const session = this.offsetRun?.session, a = this.slots.A.current, b = this.slots.B.current;
    if (!session || this.mode !== 'viewer' || !a || !b || this.retrying.A || this.retrying.B ||
      a.observe().state !== 'ready' || b.observe().state !== 'ready') return undefined;
    if (this.offsetToken?.a !== a || this.offsetToken.b !== b) {
      // Bound once both have prepared, so a resumed pair's displacement is known.
      if (!this.prepared.A || !this.prepared.B) return undefined;
      const { baselineMs, restores } = this.resumeBaseline();
      this.offsetToken = { a, b }; this.offsetRun!.bind(this.offsetToken, baselineMs, restores);
    }
    return this.offsetToken;
  }

  // Whether the feed now ready on this side completes a pair whose saved
  // offset is still loading or may need restoring.
  private offsetGatesJoin(side: Side): boolean {
    const run = this.offsetRun, other = this.slots[side === 'A' ? 'B' : 'A'].current;
    return !!run && (run.loading || !!run.session) && other?.observe().state === 'ready';
  }

  // Once both feeds are prepared and ready, an enabled saved offset is tried
  // once; after a feed retry, once both play again (Android's processPairOffset).
  private processOffset(): void {
    const run = this.offsetRun;
    if (!run || this.released || this.mode !== 'viewer') return;
    const session = run.session;
    const settled = !this.timing && !this.move && !this.qualitySave && this.desiredPlaying && !run.busy &&
      !SIDES.some((side) => this.preparing[side] !== undefined);
    const ready = SIDES.every((side) => mediaReady(this.slots[side].current));
    if (session) {
      run.saveIfNeeded();
      const token = this.offsetBound();
      const now = Math.round(performance.now());
      if (token) {
        const a = this.slots.A.current?.observe(), b = this.slots.B.current?.observe();
        if (!this.timing && !this.move && !run.busy && session.state.enabledApplied) run.estimate.remember(this.sample('A'), this.sample('B'), now);
        // The shared core decides this pass (#1308, Android's
        // processPairOffset): whether a settled offset whose feeds later
        // moved on their own is watched and restored (OFFSET_RECOVERY), with
        // the same marked alignment, and how the saved offset starts. The web
        // has no advertisement signal, building delay or timeline correction.
        const step = this.core.pairOffsetRestoreStep({ allowStartup: true, desiredPlaying: this.desiredPlaying, playbackActive: true,
          explicitPlaybackHeld: false, pairBusy: this.timing !== undefined || this.move !== undefined, sessionBusy: run.busy,
          enabledApplied: session.state.enabledApplied, baselineLost: run.baselineLost, skipStartup: run.startupSkipped,
          allPrepared: this.prepared.A && this.prepared.B && !SIDES.some(side => this.preparing[side] !== undefined),
          anyFailed: SIDES.some(side => this.feedFailed(side)), feedsReady: ready,
          feedsPlaying: [a, b].every((value) => value?.state === 'ready' && !value.paused), restoreAwaitsPlay: false });
        const delta = this.offsetDeviation?.observe(token, this.playGeneration, this.settlements, step.recoveryRunning, this.sample('A'), this.sample('B'), now);
        const recovery = delta === undefined ? undefined : session.planRecovery(token, delta);
        if (recovery) {
          this.offsetDeviation!.attempted(now);
          void this.adjust('align', recovery.deltaMs, recovery);
          return;
        }
        const command = step.start === 'restart' ? session.planRestart(token, run.estimate.correctionMs(this.sample('A'), this.sample('B'), now)) :
          step.start === 'startup' ? session.planStartup(token) : undefined;
        if (command) { void this.adjust('align', command.deltaMs, command, true); return; }
      } else this.offsetDeviation?.observe(undefined, this.playGeneration, this.settlements, false, null, null, now);
    }
    // Nothing to restore: the held joining feed starts once it is ready.
    if (this.offsetDeferredPlay && settled && ready) this.joinPlay();
  }

  // Moves A relative to B by deltaMs (positive advances A) with one held
  // transaction, as NativeMixedPair: Advance moves one feed by the whole
  // step, choosing the feed with more live-window headroom (the core's
  // relative_nudge_plan); Mark, the Offset control and a remembered offset's
  // restore make the exact correction with the core's marked alignment, which
  // can split it across both windows. A refusal holds nothing. Otherwise
  // both feeds hold until every target settles; the pair then plays again if
  // both were playing, and stays paused after a failure.
  private async adjust(kind: 'nudge' | 'align', deltaMs: number, command?: PairOffsetCommand, restore = false): Promise<CommandResult> {
    const run = this.offsetRun;
    const settle = (outcome: CommandResult, accepted: boolean) => {
      if (!command || !run?.session) return;
      run.session.settle(command, outcome === 'completed' ? 'completed' : accepted ? 'uncertain' : 'refused');
      run.saveIfNeeded();
    };
    const attempt: TimingAttempt = this.attempt = { kind, deltaMs, planned: 'unavailable', delayLimited: false, availableMs: null, held: false };
    const a = this.slots.A.current, b = this.slots.B.current;
    if (!a || !b || a.observe().state !== 'ready' || b.observe().state !== 'ready') {
      settle('unavailable', false); this.publish(); return 'unavailable';
    }
    // A pair offset command adds what the core's rule says to the requested
    // total: a recovery restores the relationship and adds nothing.
    const adjustment = !Number.isSafeInteger(deltaMs) ? NaN : this.adjustment + (command ?
      this.core.pairOffsetRequestedDeltaMs(command.origin.toLowerCase() as PairOffsetCommandOrigin, deltaMs) : deltaMs);
    if (!Number.isSafeInteger(deltaMs) || !Number.isSafeInteger(adjustment)) {
      this.status = 'invalid'; settle('invalid', false); this.publish(); return 'invalid';
    }
    if (deltaMs === 0) {
      run?.estimate.clear(); attempt.planned = 'noChange';
      settle('completed', false); this.publish();
      if (restore && this.desiredPlaying) this.joinPlay();
      return 'completed';
    }
    const before = { A: this.sample('A'), B: this.sample('B') };
    let targets: Array<{ side: Side; movementMs: number }>;
    try { targets = this.plan(attempt, before); }
    catch { targets = []; attempt.planned = 'unavailable'; }
    if (!targets.length) {
      const refused: CommandResult = attempt.planned === 'adBlocked' ? 'ad-blocked' : attempt.planned === 'noChange' ? 'unchanged' :
        attempt.planned === 'outsideWindow' ? 'outside-window' : 'unavailable';
      this.status = refused; settle(refused, false); this.publish();
      // A refused restore lets the held joining feed play, unless the offset
      // is now unconfirmed: then playback waits for Play (OFFSET_UNCONFIRMED).
      if (restore && run?.session?.state.appliedOffsetMs !== null) { if (this.desiredPlaying) this.joinPlay(); }
      else if (restore) this.hold();
      return refused;
    }
    const owned = {}, generation = this.generation, wasValid = this.adjustmentValid;
    // A restore keeps the requested play state; explicit timing resumes only
    // when both feeds were playing (NativeMixedPair's resume).
    const resume = restore || this.desiredPlaying && SIDES.every(side => before[side]?.playRequested === true);
    this.timing = owned;
    // A retry of either feed supersedes the adjustment as it starts.
    const runs = { ...this.feedRuns };
    const current = () => this.generation === generation && this.timing === owned &&
      this.slots.A.current === a && this.slots.B.current === b && SIDES.every(side => this.feedRuns[side] === runs[side]);
    let accepted = 0, outcome: CommandResult = 'failed';
    try {
      if (!(resume ? this.holdFeeds() : this.hold())) { this.status = 'failed'; settle('failed', false); return 'failed'; }
      attempt.held = true;
      if (kind === 'align') {
        // Planned again on the held feeds, which must still be ready and
        // keep their clock kinds (live or replay).
        const held = { A: this.sample('A'), B: this.sample('B') };
        const fresh = SIDES.every(side => this.core.heldReady(held[side]) &&
          (held[side]!.live || held[side]!.dynamic) === (before[side]!.live || before[side]!.dynamic)) ?
          this.plan({ ...attempt }, held) : [];
        if (!fresh.length) { this.status = outcome = 'unavailable'; settle(outcome, false); return outcome; }
        targets = fresh;
      }
      // An attempted movement supersedes the retry estimate's relationship.
      run?.estimate.clear();
      const accept = () => {
        if (!current()) return;
        // The ledger takes the movement once every target was accepted;
        // until then one feed may have moved alone.
        if (++accepted === targets.length) { this.adjustment = adjustment; this.adjustmentValid = wasValid; }
        else this.adjustmentValid = false;
        this.publish();
      };
      // Exactly one attempt per target, including uncertain dispatch/settlement failure.
      const outcomes = await Promise.all(targets.map(target => {
        try { return this.slots[target.side].current!.seekRelative(BigInt(target.movementMs), true, accept); }
        catch { return Promise.resolve<CommandResult>('failed'); }
      }));
      outcome = outcomes.find(value => value !== 'completed') ?? 'completed';
      if (!current()) { settle('cancelled', accepted > 0); return 'cancelled'; }
      this.status = outcome;
      settle(outcome, accepted > 0);
      return outcome;
    } catch {
      if (!current()) { settle('cancelled', accepted > 0); return 'cancelled'; }
      this.status = 'failed';
      outcome = 'failed'; settle(outcome, accepted > 0);
      return 'failed';
    } finally {
      const owner = current();
      if (this.timing === owned) { this.timing = undefined; ++this.settlements; }
      this.applyQuality();
      if (owner) {
        if (restore) {
          // After a restore the pair plays, as on Android, unless the offset
          // is now unconfirmed: then playback waits for Play (OFFSET_UNCONFIRMED).
          if (outcome === 'completed' || !accepted && run?.session?.state.appliedOffsetMs !== null) {
            if (this.desiredPlaying) this.joinPlay();
          } else { this.desiredPlaying = false; this.offsetDeferredPlay = false; }
        } else if (outcome === 'completed' && resume) {
          if (this.desiredPlaying) void this.play(true);
        } else { this.desiredPlaying = false; this.offsetDeferredPlay = false; }
      } else if (this.generation === generation && this.timing === undefined && this.desiredPlaying && !this.offsetDeferredPlay) {
        // A retry replaced a held feed, which ends the adjustment unsettled:
        // its hold is released and the pair plays on as requested. The
        // replacement joins as any retried feed does, after the saved
        // offset's restore when it waits for one.
        void this.play(true);
      }
      this.publish();
    }
  }

  // The targets of a timing adjustment, from the core's plan; none when
  // refused, with the refusal recorded in the attempt.
  private plan(attempt: TimingAttempt, samples: Record<Side, TimingSample | null>): Array<{ side: Side; movementMs: number }> {
    const deltaMs = attempt.deltaMs;
    if (attempt.kind === 'nudge') {
      const plan = this.core.relativeNudgePlan(samples.A, samples.B, deltaMs);
      switch (plan.outcome) {
        case 'selected':
          attempt.planned = 'requested';
          return plan.side === null || plan.movementMs === null ? [] : [{ side: webSide(plan.side), movementMs: plan.movementMs }];
        case 'noChange': attempt.planned = 'noChange'; return [];
        case 'adBlocked': attempt.planned = 'adBlocked'; return [];
        case 'noFullStep':
          attempt.planned = 'outsideWindow';
          attempt.delayLimited = this.core.nudgeDelayLimited(samples.A, samples.B, deltaMs);
          return [];
        default: attempt.planned = 'unavailable'; return [];
      }
    }
    const plan = this.core.markedAlignmentPlan(samples.A, samples.B, deltaMs);
    attempt.planned = plan.outcome;
    attempt.delayLimited = plan.delayLimited;
    attempt.availableMs = plan.availableMagnitudeMs;
    return plan.outcome === 'requested' ? plan.targets.map(target => ({ side: webSide(target.side), movementMs: target.movementMs })) : [];
  }

  // ---- Mark (#973): the same event marked in both feeds ----

  // The marks belong to the current pair of players; a replaced feed clears them.
  private syncMarks(): void {
    const a = this.slots.A.current, b = this.slots.B.current;
    const known = this.markPlayers;
    if (known && known.a === a && known.b === b) return;
    this.markPlayers = { a, b };
    this.clearMarks();
  }
  private clearMarks(): void {
    this.marks = null; this.markMessage = null; ++this.markGeneration;
  }
  private applyMarks(events: EventMarksEvent[]): EventMarksOutcome[] {
    const update = this.core.eventMarksApply(this.marks, events);
    this.marks = update.state;
    return update.outcomes;
  }
  private markSamples(): { a: TimingSample | null; b: TimingSample | null; aTimeline: null; bTimeline: null } {
    // The browser reports no timeline evidence.
    return { a: this.sample('A'), b: this.sample('B'), aTimeline: null, bTimeline: null };
  }

  // The Timing panel's marks: each side's Mark, whether a feed can be marked
  // now, and the line under them (NativePairViewer.refreshControls).
  markView(): MarkView {
    const view: MarkView = { marked: { A: false, B: false }, canMark: false,
      notice: { kind: 'prompt', alignment: null } };
    if (this.mode !== 'viewer' || !this.paired) return view;
    this.syncMarks();
    const samples = this.markSamples();
    const [offset, can] = this.applyMarks([{ kind: 'offset', ...samples }, { kind: 'canMark', ...samples }]);
    const markedA = this.marks?.a != null, markedB = this.marks?.b != null;
    const offsetMs = offset.kind === 'offset' ? offset.offsetMs : null;
    return { marked: { A: markedA, B: markedB }, canMark: can.kind === 'answer' && can.value,
      notice: this.core.eventMarkNotice(markedA, markedB, this.timingBusy(), offsetMs, this.markMessage) };
  }
  private timingBusy(): boolean { return this.timing !== undefined || this.move !== undefined; }

  // Mark (NativePairViewer.markEvent): marks this feed's current clock, or
  // clears both marks if it is already marked. The second mark requests the
  // full measured adjustment; once it settles the marks clear.
  async mark(side: Side): Promise<CommandResult> {
    if (this.mode !== 'viewer' || !this.paired || this.timingBusy() || this.qualitySave || this.offsetRun?.busy) return 'unavailable';
    this.syncMarks();
    const samples = this.markSamples();
    const [marked] = this.applyMarks([{ kind: 'mark', side: coreSide(side), ...samples }]);
    if (marked.kind !== 'answer' || !marked.value) { this.publish(); return 'unavailable'; }
    const generation = ++this.markGeneration;
    this.markMessage = null; this.attempt = undefined;
    if (this.marks?.a == null || this.marks.b == null) { this.publish(); return 'completed'; }
    const [measured] = this.applyMarks([{ kind: 'offset', ...samples }]);
    const offset = measured.kind === 'offset' ? measured.offsetMs : null;
    const adjustment = offset === null ? null : offset === 0 ? 0 : -offset;
    let result: Promise<CommandResult> | undefined;
    let outcome: SeekOutcome | null = null;
    if (adjustment !== null && adjustment !== 0) {
      result = this.requestAlignment(adjustment);
      outcome = this.lastTiming?.planned ?? 'unavailable';
    }
    this.markMessage = this.core.markAlignment(offset, outcome);
    if (adjustment === 0) {
      // A zero gap needs no seek; the marks clear at once.
      this.clearMarks(); this.markMessage = 'notNeededCleared';
    }
    this.publish();
    if (!result) return adjustment === 0 ? 'completed' : 'unavailable';
    const settled = await result;
    // Successful alignment clears both marks once its settlement is observed.
    if (settled === 'completed' && outcome === 'requested' && generation === this.markGeneration &&
        this.marks?.a != null && this.marks.b != null) {
      this.clearMarks(); this.markMessage = 'applied';
      this.publish();
    }
    return settled;
  }

  // A marked alignment, saved as a manual adjustment of the pair's offset.
  private requestAlignment(deltaMs: number): Promise<CommandResult> {
    this.attempt = undefined;
    if (this.qualitySave || this.offsetRun?.busy) return Promise.resolve('unavailable');
    this.offsetRun?.skipStartup();
    const token = this.offsetBound(), session = this.offsetRun?.session;
    const command = token && session?.planManual(token, deltaMs);
    if (token && session && !command) return Promise.resolve('unavailable');
    return this.adjust('align', deltaMs, command || undefined);
  }

  // ---- Replay and live navigation (#655, #660), with the core's rules ----

  private sample(side: Side): TimingSample | null {
    const player = this.slots[side].current;
    return timingSample(player, mediaReady(player));
  }
  private listed(): Side[] { return SIDES.filter(side => this.selected[side] !== undefined); }
  private samples(sides: readonly Side[] = this.listed()): Record<Side, TimingSample | null> {
    const values = {} as Record<Side, TimingSample | null>;
    for (const side of sides) values[side] = this.sample(side);
    return values;
  }
  // A feed the position row can show: ready, not failed, waiting, retrying or preparing.
  private playable(side: Side): boolean {
    return this.mode === 'viewer' && this.slots[side].current?.observe().state === 'ready' && !this.feedFailed(side) &&
      !this.waitingActive(side) && !this.retrying[side] && this.preparing[side] === undefined;
  }
  // Each selected feed's playback kind: its catalog item's, else what its
  // player reports; null while unknown.
  private playbackKinds(): PlaybackKind[] | null {
    const kinds: PlaybackKind[] = [];
    for (const side of this.listed()) {
      const item = this.replayPositions?.item(this.selected[side]!);
      const live = item ? item.playback === 'live' : this.slots[side].current?.observe().live;
      if (live === undefined) return null;
      kinds.push(live ? 'live' : 'replay');
    }
    return kinds;
  }

  // Android's transportTarget: while a selected live feed can't skip (not
  // seekable, or no live point or content clock) there is no transport. A
  // browser replay that can't seek (provider feeds, which the web cannot
  // seek yet) has none either.
  private transportTarget(): TransportTarget | undefined {
    const targets: Partial<Record<Side, TransportTarget>> = {};
    let anyLive = false;
    for (const side of this.listed()) {
      if (!this.playable(side)) continue;
      const sample = this.sample(side);
      if (!sample) continue;
      if (sample.live || sample.dynamic) {
        anyLive = true;
        const range = sample.seekable ? this.core.liveSkipRange(sample) : null;
        if (!range) return undefined;
        targets[side] = { side, positionMs: Math.min(Math.max(range.positionMs, 0), range.liveMs), durationMs: range.liveMs, live: true, anyLive: false };
        continue;
      }
      const position = sample.positionMs, duration = sample.durationMs;
      if (sample.seekable && position !== null && duration !== null && duration > 0)
        targets[side] = { side, positionMs: Math.min(Math.max(position, 0), duration), durationMs: duration, live: false, anyLive: false };
    }
    const primary = this.paired ? this.primary : this.listed()[0];
    if (!primary) return undefined;
    const side = [primary, ...SIDES].find(candidate => targets[candidate]);
    return side ? { ...targets[side]!, anyLive } : undefined;
  }
  // Start over's replay: in a replay view the transport target while no
  // feed is live; with a live feed the replay itself, which alone moves.
  private startOverTarget(target: TransportTarget | undefined): TransportTarget | undefined {
    if (!this.core.startOverMovesOnlyReplays(this.playbackKinds())) return target && !target.anyLive ? target : undefined;
    for (const side of this.listed()) {
      const sample = this.playable(side) ? this.sample(side) : null;
      if (!sample || sample.live || sample.dynamic || !sample.seekable || sample.positionMs === null || sample.durationMs === null ||
          sample.durationMs <= 0) continue;
      return { side, positionMs: Math.min(Math.max(sample.positionMs, 0), sample.durationMs), durationMs: sample.durationMs, live: false, anyLive: true };
    }
    return undefined;
  }
  private navigation(): Pick<PairObservation, 'transport' | 'startOver' | 'liveView' | 'atLive' | 'backToLive'> {
    if (this.mode !== 'viewer') return { liveView: false, atLive: false, backToLive: { A: undefined, B: undefined } };
    const transport = this.transportTarget(), startOver = this.startOverTarget(transport);
    const liveView = transport?.anyLive === true;
    let atLive = false;
    if (liveView) {
      const plan = this.core.livePlan(feedSamples(this.samples()));
      atLive = plan.limitedAtLive && plan.keepsOffset && plan.movementMs <= this.core.timingConstants().liveEdgeMs;
    }
    const backToLive: Record<Side, boolean | undefined> = { A: undefined, B: undefined };
    for (const side of this.listed()) {
      const sample = this.playable(side) ? this.sample(side) : null;
      // The web moves a live feed to its live point itself, so only a feed it can seek has Back to live.
      if (sample && (sample.live || sample.dynamic) && sample.seekable)
        backToLive[side] = !this.move && !this.timing && !this.qualitySave && this.offsetRun?.busy !== true;
    }
    return { ...(transport ? { transport } : {}), ...(startOver ? { startOver } : {}), liveView, atLive, backToLive };
  }

  // A skip settles while this viewer's move holds the feeds, and until the
  // moved feeds stop buffering at their new position, bounded like the hold.
  private get settling(): boolean {
    if (this.move) return true;
    if (this.mode !== 'viewer' || this.moveStartedAt === -Infinity) return false;
    if (performance.now() - this.moveStartedAt >= this.core.timingConstants().settleLimitMs) return false;
    return this.listed().some(side => this.slots[side].current && !mediaReady(this.slots[side].current));
  }
  private moveAvailable(): boolean {
    return this.mode === 'viewer' && !this.timing && !this.qualitySave && !this.move && this.offsetRun?.busy !== true;
  }

  // Skip and scrub (#655, #660): every feed moves by one amount, keeping a pair's offset.
  skip(deltaMs: number): PairMove {
    if (!Number.isSafeInteger(deltaMs)) return { plan: UNAVAILABLE_PLAN };
    return this.moveTogether({ kind: 'skip', deltaMs });
  }
  // Live: to the nearer feed's live point, keeping the offset; or each live
  // feed to its own when one outside its window can't come back that way.
  goLive(): PairMove {
    const result = this.moveTogether({ kind: 'live' });
    if (moved(result.plan) && !result.plan.keepsOffset) this.offsetDropped('backToLiveDispatched', 'Returned to live; reopen this pair to reapply its saved offset.');
    return result;
  }
  // Start over (#655 part 2): back to the earliest feed's start, keeping a
  // pair's offset; with a live feed only the replay moves to 0:00 and the
  // offset is dropped (2026-12-02). It forgets the remembered positions.
  startOver(): PairMove {
    const onlyReplays = this.core.startOverMovesOnlyReplays(this.playbackKinds());
    const result = onlyReplays ? this.moveTogether({ kind: 'replayStart' }) : this.skip(START_OVER_MS);
    if (moved(result.plan) || result.plan.outcome === 'noChange') this.forgetPositions(this.listed());
    if (onlyReplays && moved(result.plan) && !result.plan.keepsOffset) this.offsetDropped('replayStartedOver');
    return result;
  }
  // A live feed's own Back to live (⋯ More): it alone moves to its live
  // point, so a pair's offset is dropped until it is reopened.
  backToLive(side: Side): PairMove {
    if (this.selected[side] === undefined || !this.moveAvailable()) return { plan: UNAVAILABLE_PLAN };
    const sample = this.sample(side);
    const plan = this.core.livePlan(feedSamples({ [side]: sample }));
    if (!moved(plan)) return { plan };
    if (this.paired) this.offsetDropped('backToLiveDispatched', 'Returned to live; reopen this pair to reapply its saved offset.');
    return this.dispatchMove(plan, false);
  }

  private offsetDropped(event: 'backToLiveDispatched' | 'replayStartedOver', reason?: string): void {
    this.adjustmentValid = false;
    this.offsetRun?.baselineDropped(this.offsetToken, event, reason);
  }

  // The move's steps are the shared core's (pairMoveNext, #1299), as
  // Android's NativeMixedPair.moveTogether: a pair plans while both play,
  // holds both, plans again on the held feeds and moves only if the plans
  // agree, then seeks each target in turn and returns every feed already
  // asked to its start point if one refuses. A single feed is sought at once
  // and keeps playing. This holds, seeks and reports what the players did.
  private moveTogether(movement: PairMoveKind): PairMove {
    if (!this.moveAvailable()) return { plan: UNAVAILABLE_PLAN };
    const sides = this.listed();
    if (!sides.length) return { plan: UNAVAILABLE_PLAN };
    this.offsetRun?.skipStartup(true);
    const hold = sides.length > 1, owner = {}, generation = this.generation;
    const players = { A: this.slots.A.current, B: this.slots.B.current };
    const current = () => this.mode === 'viewer' && this.generation === generation &&
      sides.every(side => this.slots[side].current === players[side]);
    const settles: Promise<CommandResult>[] = [];
    let update = this.core.pairMoveNext(null, { kind: 'start', movement, feeds: feedSamples(this.samples(sides)), hold,
      delayBuilding: false, adjustmentValid: this.adjustmentValid });
    const adjustment = () => { if (update.adjustmentValid !== null) this.adjustmentValid = update.adjustmentValid; };
    let dispatching = false;
    for (;;) {
      const action = update.action;
      let event: PairMoveEvent;
      switch (action.kind) {
        case 'hold':
          // Android's pause words a refused hold.
          if (!this.holdFeeds()) {
            this.moveStatus({ kind: 'pauseRefused', scope: this.core.viewerTransportOffer(this.observe().transportMode).scope });
            event = { kind: 'holdRefused' };
          } else event = current() ? { kind: 'held', feeds: feedSamples(this.samples(sides)) } : { kind: 'lost' };
          break;
        case 'seek': {
          if (!action.rollback && !dispatching) {
            dispatching = true; this.moveStartedAt = performance.now();
            if (hold) this.move = owner;
          }
          if (!action.rollback && !current()) { event = { kind: 'lost' }; break; }
          adjustment();
          event = this.seekFeed(webSide(action.side), action.targetMs, action.rollback ? undefined : settles);
          if (!action.rollback && !current()) event = { kind: 'lost' };
          break;
        }
        case 'resumeUnmoved': {
          const result: PairMove = { plan: action.plan, reason: action.reason };
          if (!current()) return result;
          const resumed = (value: boolean) => {
            const next = this.core.pairMoveNext(update.state, { kind: 'resumed', resumed: value });
            if (next.action.kind === 'finish' && next.action.outcome.status && generation === this.generation)
              this.moveStatus(next.action.outcome.status);
          };
          if (action.resume) void this.play(true).then(outcome => resumed(outcome === 'completed'));
          else resumed(false);
          return result;
        }
        case 'settle':
          adjustment();
          if (!current()) { event = { kind: 'lost' }; break; }
          this.settleMove(owner, generation, settles, action.resume);
          return { plan: action.plan };
        case 'finish': {
          adjustment();
          const outcome = action.outcome;
          if (!outcome.pause) { if (outcome.status) this.moveStatus(outcome.status); }
          else if (this.mode === 'viewer' && this.generation === generation) {
            this.hold();
            if (outcome.status) this.moveStatus(outcome.status);
          }
          if (this.move === owner) { this.move = undefined; ++this.settlements; }
          this.publish();
          return { plan: outcome.plan, ...(outcome.reason ? { reason: outcome.reason } : {}) };
        }
      }
      update = this.core.pairMoveNext(update.state, event);
    }
  }

  // Seeks a feed to a window position, as Android's seekToMs: the player
  // plans the seek from where it is, and its reply is the target it accepted.
  // An accepted seek's settlement joins `settles`.
  private seekFeed(side: Side, targetMs: number, settles: Promise<CommandResult>[] | undefined): PairMoveEvent {
    const refused: PairMoveEvent = { kind: 'sought', outcome: 'unavailable', targetMs: null };
    const player = this.slots[side].current;
    if (!player) return refused;
    let position: number | undefined, deltaMs: bigint, plan: RelativePlan;
    try {
      position = player.observe().positionMs;
      if (position === undefined || !Number.isSafeInteger(position)) return refused;
      deltaMs = BigInt(targetMs) - BigInt(position);
      plan = player.relativePlan(deltaMs);
    } catch { return refused; }
    if (plan.outcome === 'unchanged') return { kind: 'sought', outcome: 'noChange', targetMs: position };
    if (plan.outcome !== 'requested' && plan.outcome !== 'clamped' || plan.targetMs === undefined) return refused;
    let accepted = false, settled: Promise<CommandResult>;
    try { settled = player.seekRelative(deltaMs, false, () => { accepted = true; }); }
    catch { settled = Promise.resolve('failed'); }
    const outcome = settled.catch((): CommandResult => 'failed');
    if (!accepted) return refused;
    settles?.push(outcome);
    return { kind: 'sought', outcome: plan.outcome, targetMs: Number(plan.targetMs) };
  }

  // Waits for a pair's accepted seeks to settle, then resumes both if they
  // were playing. A seek that does not settle pauses both, as Android's held
  // skip check does. No timing settlement is recorded: the requested offset,
  // the saved pair offset and Timing history are unchanged.
  private settleMove(owner: object, generation: number, settles: Promise<CommandResult>[], resume: boolean): void {
    this.publish();
    void Promise.all(settles).then(outcomes => {
      if (this.move !== owner || generation !== this.generation) return;
      this.move = undefined; ++this.settlements;
      if (outcomes.some(outcome => outcome !== 'completed')) {
        this.hold();
        this.moveStatus({ kind: 'skipCheckFailed' });
      } else if (resume && this.desiredPlaying) {
        void this.play(true).then(result => {
          if (generation !== this.generation || result === 'completed' || result === 'cancelled') return;
          const held = this.hold();
          this.moveStatus({ kind: 'resumeFailed', transaction: 'skip', failure: { kind: 'playRefused' }, held });
        });
      }
      this.publish();
    });
  }

  // The Status line a move leaves (Android's NativeMixedPair statusMessage).
  private moveStatus(status: ViewerStatus): void {
    this.movedStatus = { count: (this.movedStatus?.count ?? 0) + 1, status };
    this.publish();
  }

  // Seeks each target by its planned movement in the same turn as the plan,
  // then waits for the seeks to settle and resumes a held pair if it was
  // playing. No timing settlement is recorded: the requested offset, the
  // saved pair offset and Timing history are unchanged.
  private dispatchMove(plan: PairSkipPlan, resume: boolean): PairMove {
    const owner = {}, generation = this.generation, wasValid = this.adjustmentValid;
    const moves = plan.targets.map(target => ({ side: webSide(target.side), player: this.slots[webSide(target.side)].current,
      deltaMs: target.targetMs - target.fromMs }));
    if (moves.some(entry => !entry.player || !Number.isSafeInteger(entry.deltaMs))) {
      if (resume && this.desiredPlaying) void this.play(true);
      return { plan: UNAVAILABLE_PLAN };
    }
    this.move = owner; this.moveStartedAt = performance.now();
    // Until every seek settles, one feed may have moved alone.
    if (this.paired) this.adjustmentValid = false;
    const seeks = moves.map(entry => {
      try { return entry.player!.seekRelative(BigInt(entry.deltaMs), true); } catch { return Promise.resolve<CommandResult>('failed'); }
    });
    this.publish();
    void Promise.all(seeks).then(async outcomes => {
      if (this.move !== owner || generation !== this.generation) return;
      const refused = outcomes.findIndex(outcome => outcome !== 'completed');
      // Feeds moved by different amounts no longer hold the requested offset.
      if (refused < 0) this.adjustmentValid = wasValid && plan.keepsOffset;
      else {
        // Return moved feeds to where they were; if that fails, the requested offset is unknown.
        let restored = true;
        for (const [index, entry] of moves.entries()) {
          if (outcomes[index] !== 'completed' || this.slots[entry.side].current !== entry.player) continue;
          if (await entry.player!.seekRelative(BigInt(-entry.deltaMs), true).catch(() => 'failed') !== 'completed') restored = false;
        }
        if (this.move !== owner || generation !== this.generation) return;
        this.adjustmentValid = wasValid && restored;
        if (moves.length > 1) {
          this.hold();
          this.announce(renderText(this.core.viewerStatusText({ kind: 'skipRefusedBy', side: coreSide(moves[refused].side) })));
        }
      }
      this.move = undefined; ++this.settlements;
      if (refused < 0 && resume && this.desiredPlaying) void this.play(true);
      this.publish();
    });
    return { plan };
  }

  private announce(message: string): void { this.announcements.push(message); }
  // Notices for the viewer: resumes, and moves refused after they were sought.
  takeAnnouncements(): string[] {
    this.announceResume();
    return this.announcements.splice(0);
  }

  // ---- Remembered replay positions (#655 part 2) ----

  private loadPositions(run: number): void {
    this.stopSaving();
    this.positionKeys = { A: undefined, B: undefined }; this.saved = { A: undefined, B: undefined };
    this.prepared = { A: false, B: false }; this.resumeFromSaved = { A: false, B: false }; this.resumeTimedOut = { A: false, B: false };
    this.resuming = { A: undefined, B: undefined }; this.resumed = { A: undefined, B: undefined }; this.resumeNoticePending = false;
    this.positionsLoad = undefined; this.saver = undefined;
    const positions = this.replayPositions;
    if (!positions) return;
    let keys: (string | null)[];
    try { keys = this.core.replayPositionKeys(SIDES.map(side => this.selected[side] === undefined ? null : positions.item(this.selected[side]!) ?? null)); }
    catch { return; }
    SIDES.forEach((side, index) => { this.positionKeys[side] = keys[index] ?? undefined; });
    const wanted = SIDES.flatMap(side => this.positionKeys[side] ?? []);
    if (!wanted.length) return;
    const saver = this.saver = this.core.replayPositionSaverStart(Math.round(performance.now()), this.core.timingConstants().replayPositionSaveIntervalMs);
    // Unreadable positions read as empty; they never block playback.
    this.positionsLoad = positions.store.read(wanted).catch(() => new Map<string, number>()).then(saved => {
      if (run !== this.generation || this.saver !== saver) return;
      for (const side of SIDES) { const key = this.positionKeys[side]; this.saved[side] = key === undefined ? undefined : saved.get(key); }
      const seed = [...saved].filter(([item]) => wanted.includes(item)).map(([item, positionMs]) => ({ item, positionMs }));
      this.saver = this.core.replayPositionSaverApply(saver, [{ kind: 'seed', positions: seed }]).state;
    });
    // Written about every 10 s while they change.
    this.saveTimer = setInterval(() => this.savePositions(false), 1000);
  }
  private stopSaving(): void { clearInterval(this.saveTimer); this.saveTimer = undefined; }

  // Only prepared replays' positions outside advertisements; at once when
  // forced (Pause, Stop, leaving the viewer).
  savePositions(force: boolean): void {
    const positions = this.replayPositions, saver = this.saver;
    if (!positions || !saver || this.mode !== 'viewer') return;
    const current: StoredReplayPosition[] = [];
    for (const side of SIDES) {
      const key = this.positionKeys[side];
      // Two slots playing one item save it once.
      if (key === undefined || !this.prepared[side] || this.move || current.some(entry => entry.item === key)) continue;
      const position = this.core.rememberedReplayPositionMs(this.sample(side));
      if (position !== null) current.push({ item: key, positionMs: position });
    }
    if (!current.length) return;
    const update = this.core.replayPositionSaverApply(saver, [{ kind: 'due', nowMs: Math.round(performance.now()), current, force }]);
    this.saver = update.state;
    const due = update.outcomes[0];
    if (due.length) void positions.store.record(due).catch(() => {});
  }
  // Start over and Play again forget the stored positions.
  private forgetPositions(sides: readonly Side[]): void {
    for (const side of sides) this.saved[side] = undefined;
    const keys = [...new Set(sides.flatMap(side => this.positionKeys[side] ?? []))];
    if (!keys.length || !this.saver || !this.replayPositions) return;
    this.saver = this.core.replayPositionSaverApply(this.saver, [{ kind: 'forget', items: keys }]).state;
    void this.replayPositions.store.forget(keys).catch(() => {});
  }

  // Seeks a fresh replay to its resume target once its media is ready, and
  // waits while it loads, bounded by the core's stall and time limits (#747).
  private async resume(side: Side, player: PlayerSession, target: number, fromSaved: boolean, current: () => boolean): Promise<CommandResult> {
    const media = await untilMediaReady(player, current);
    if (!current()) return 'cancelled';
    if (media !== 'ready') return 'failed';
    const value = player.observe(), duration = value.durationMs, position = value.positionMs;
    if (duration === undefined || duration <= 0 || position === undefined) return 'unavailable';
    // A saved position beyond the item's length resumes just before its end.
    const requested = Math.min(Math.max(target, 0), duration - 1), delta = BigInt(requested - position);
    // Unsupported restoration starts the fresh feed without claiming to resume.
    if (requested !== position && player.relativePlan(delta).outcome === 'unsupported') return 'completed';
    if (fromSaved) this.resuming[side] = requested;
    this.resumeFromSaved[side] = fromSaved;
    this.publish();
    let state = this.core.replayResumeLoadStart(requested, Math.round(performance.now()));
    if (requested !== position) void player.seekRelative(delta).catch(() => 'failed');
    for (;;) {
      const update = this.core.replayResumeLoadApply(state, [{ nowMs: Math.round(performance.now()), sample: this.sample(side) }]);
      state = update.state;
      const status = update.outcomes[0];
      if (status === 'atTarget') break;
      if (status !== 'loading') {
        this.resuming[side] = undefined; this.resumeTimedOut[side] = true;
        try { player.pause(); } catch {}
        return 'failed';
      }
      await new Promise(resolve => setTimeout(resolve, 100));
      if (!current()) return 'cancelled';
    }
    this.resuming[side] = undefined;
    if (fromSaved) { this.resumed[side] = { positionMs: requested, durationMs: duration }; this.resumeNoticePending = true; }
    return 'completed';
  }

  // Once the resumed feeds play, a brief notice names where they resumed.
  private announceResume(): void {
    if (!this.resumeNoticePending || this.mode !== 'viewer') return;
    const sides = this.listed();
    if (sides.some(side => this.preparing[side] !== undefined) || this.timing || this.move || this.offsetRun?.busy) return;
    if (!sides.some(side => this.sample(side)?.playing)) return;
    this.resumeNoticePending = false;
    const resumed = sides.flatMap(side => this.resumed[side] ? [{ side: coreSide(side), ...this.resumed[side]! }] : []);
    const notice = this.core.replayResumeNotice(resumed, this.paired);
    if (notice) this.announce(renderText(this.core.replayResumeNoticeText(notice)));
  }

  // A resumed pair starts its applied offset at its resumed displacement.
  private resumeBaseline(): { baselineMs: number | null; restores: boolean } {
    const resumed = SIDES.some(side => this.resumeFromSaved[side]);
    return { baselineMs: this.core.pairOffsetResumeBaselineMs(resumed, this.sample('A'), this.sample('B')),
      restores: this.core.pairOffsetRestoresAfterResume(resumed, this.playbackKinds()) };
  }

  private routeView(side: Side): { moving: boolean; exhausted: boolean } | undefined {
    const id = this.selected[side];
    try { return id === undefined ? undefined : this.lifecycle?.route?.(id); } catch { return undefined; }
  }

  // Whether this feed can be retried now (the core's feed_retry_available,
  // Android's canRetryFeed). The viewer's route run holds its routes until
  // it closes.
  private retryAvailable(side: Side): boolean {
    return this.core.feedRetryAvailable({ playbackActive: this.mode === 'viewer' && !this.released && !this.stopping && !this.cleanupFailed,
      routeHeld: true, routesExhausted: this.routeView(side)?.exhausted === true, failure: this.feedFailure(side) ?? null });
  }

  // What a retry request does (the core's feed_retry_plan, #1308). As
  // Android's, a retry is never held by a Timing adjustment or a quality
  // save: replacing a held feed ends the adjustment (adjust), and a save
  // applies to whichever player the feed then has.
  private retryPlan(side: Side, origin: FeedRetryOrigin, routeMoving = this.routeView(side)?.moving === true): FeedRetryPlan {
    return this.core.feedRetryPlan({ origin, failure: this.feedFailure(side) ?? null, waiting: this.waitingActive(side),
      retryAvailable: this.retryAvailable(side), routeMoving, retrying: this.retrying[side] });
  }

  // The route engine's retry of a feed: 'user' when it retries the feed the
  // user's Retry moved, otherwise an automatic attempt (its retry burst or a
  // route switch). The engine retries no feed it is moving, and its views
  // can trail its effects, so its own retry passes no move.
  async retry(side: Side, origin: 'user' | 'automatic' = 'automatic'): Promise<CommandResult> {
    return this.requestRetry(side, origin, false);
  }

  private async requestRetry(side: Side, origin: FeedRetryOrigin, routeMoving?: boolean): Promise<CommandResult> {
    const plan = this.retryPlan(side, origin, routeMoving);
    switch (plan.kind) {
      case 'checkNow': return this.checkNow(side);
      case 'routeRetry': {
        const id = this.selected[side];
        if (id === undefined || !this.lifecycle?.routeRetry) return 'unavailable';
        this.lifecycle.routeRetry(id);
        return this.reopen(side, undefined, 'manual');
      }
      case 'reopen': return this.reopen(side, plan);
      default: return 'unavailable';
    }
  }

  // Reopens a failed feed as its plan says. Without a plan it reopens it
  // only for the route engine: its failure for a feed without a player shows
  // on the feed's next attempt, and the user's Retry after every route
  // failed goes to it there.
  async reopen(side: Side, plan?: Extract<FeedRetryPlan, { kind: 'reopen' }>,
    retry: 'automatic' | 'manual' | undefined = plan && (plan.endsAutomaticRecovery ? 'manual' : 'automatic')): Promise<CommandResult> {
    if (this.mode !== 'viewer' || this.retrying[side] || !this.feedFailed(side) && this.results[side] !== 'failed') return 'unavailable';
    const generation = this.generation, id = this.selected[side];
    if (plan?.endsAutomaticRecovery && id !== undefined) this.lifecycle?.retried?.(id);
    // Play again starts a replay from its beginning and forgets its position.
    if (plan?.forgetSavedReplayPosition) this.forgetPositions([side]);
    const siblingRequested = this.slots[side === 'A' ? 'B' : 'A'].current?.observe().paused === false;
    this.retrying[side] = true;
    this.adjustmentValid = false;
    // The replacement's baseline is unknown; the saved offset is reapplied as
    // an estimate once both feeds play (Android's planRestart).
    this.offsetRun?.retryRequested(this.desiredPlaying, siblingRequested, retry);
    if (this.offsetToken) { this.offsetToken = undefined; this.offsetRun?.session?.unbind(); }
    this.publish();
    // The old player's cleanup has the plan's deadline; the route engine's
    // own reopen has the same core cleanup policy.
    const deadline = plan?.cleanupDeadlineMs ?? this.core.cleanupRecoveryPolicy().timeoutMs;
    try { return await this.prepare(side, generation, true, deadline); }
    finally {
      if (generation === this.generation) this.retrying[side] = false;
      this.publish();
    }
  }

  async stop(background = false): Promise<void> {
    // Positions are written at once when the viewer is left.
    this.savePositions(true); this.stopSaving(); this.saver = undefined;
    this.move = undefined; this.announcements = [];
    const generation = ++this.generation;
    ++this.playGeneration;
    this.pendingPlay = undefined;
    this.preparing = { A: undefined, B: undefined };
    this.mode = 'sources'; this.desiredPlaying = false; this.timing = undefined; this.stopping = true;
    this.offsetRun?.close(); this.offsetRun = undefined; this.offsetToken = undefined; this.offsetDeferredPlay = false;
    this.offsetDeviation = undefined;
    this.overrides = { A: {}, B: {} }; this.qualitySave = undefined; this.qualityMessage = undefined;
    this.qualityApplication = { A: undefined, B: undefined };
    this.retrying = { A: false, B: false };
    // Leaving the viewer stops waiting, as it stops playback.
    this.stopWaiting();
    this.publish();
    // There is no media presentation to retire while Sources is authorizing.
    // This lets provider-controlled activation continue in an external tab.
    if (this.presentationActive) {
      this.presentationActive = false;
      try { this.retirement = this.lifecycle?.retire(); }
      catch { this.retirement = Promise.reject(new Error('Presentation cleanup failed.')); }
    }
    const cleanup = SIDES.map((side) => this.slots[side].stop());
    if (this.retirement) cleanup.push(this.retirement);
    const outcomes = await Promise.allSettled(cleanup);
    if (outcomes.some((outcome) => outcome.status === 'rejected')) this.cleanupFailed = true;
    if (generation === this.generation) {
      this.stopping = false;
      this.status = this.cleanupFailed ? 'cleanup-failed' : background ? 'background' : 'stopped';
      this.publish();
      // A committed save may outlive a retired viewer; the next session reads
      // the current store rather than adopting that old session's completion.
      this.qualityStore = 'loading';
      await this.reloadDefaults();
    }
  }
}
