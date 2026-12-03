import { Harness, type CommandResult, type Observation, type PlayerFactory, type PlayerSession, type Source, type TimingCore } from './player';
import { copyRequest, validRequest, type QualityKind, type QualityRequest } from './quality';
import { FixtureQualityStore, type QualityDefaults, type QualityStore } from './quality-store';
import { feedFailureOf, playbackFailureView, type PlaybackFailure } from './playback-failure';
import { reportedObservation, type FeedFailure } from './feed-failure';
import type { FeedWaitingEvent, FeedWaitingKind, FeedWaitingOutcome, FeedWaitingState } from '../../../build/core/web/tachiai_core_web.js';
import { PairOffsetRun, type PairOffsetCommand, type PairOffsetReadback, type PairOffsets } from './pair-offset';

export type Side = 'A' | 'B';
export const SIDES: readonly Side[] = ['A', 'B'];
export interface PairLifecycle {
  canWatch(selected: Readonly<Record<Side, string | undefined>>): boolean;
  retire(): Promise<void>;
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
}

export interface FeedWaitingView { kind: FeedWaitingKind; startEpochMs?: number; lastCheckedEpochMs?: number; notOpen: boolean }
// How a feed is reopened: from its last position, or fresh (live edge or the
// replay's beginning, Android's Go live and Play again).
export type FeedReopen = 'restore' | 'fresh';

export function gains(mix: Mix): Record<Side, number> {
  return {
    A: mix.muteA ? 0 : mix.overall / 100 * Math.min(1, (100 - mix.balance) / 50),
    B: mix.muteB ? 0 : mix.overall / 100 * Math.min(1, mix.balance / 50),
  };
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

// Same bounds/defaults as TwoFeedViewerState; geometry never changes ownership.
export function pairBounds(width: number, height: number, landscape: boolean, primary: Side,
  floating: Position, aspectA = 16 / 9, aspectB = 16 / 9,
  floatingRight = width, floatingBottom = height, floatingTop = 0): Record<Side, Rect> {
  const ratio = (value: number) => Number.isFinite(value) && value > 0 ? value : 16 / 9;
  const a = ratio(aspectA), b = ratio(aspectB);
  if (!landscape) {
    const scale = Math.min(1, width > 0 ? height / (width / a + width / b) : 1);
    const ha = Math.min(height, Math.round(width / a * scale));
    const hb = Math.min(height - ha, Math.round(width / b * scale));
    return { A: { left: 0, top: 0, width, height: ha }, B: { left: 0, top: ha, width, height: hb } };
  }
  const secondaryRatio = primary === 'A' ? b : a;
  const right = Math.max(0, Math.min(width, floatingRight)), bottom = Math.max(0, Math.min(height, floatingBottom));
  // Visible overlay bars and panels bound the floating feed's range (#656).
  const top = Math.max(0, Math.min(bottom, floatingTop)), range = bottom - top;
  const sw = Math.min(right, Math.round(Math.min(right * 0.32, range * secondaryRatio * 0.65)));
  const sh = Math.min(range, Math.round(sw / secondaryRatio));
  const secondary = { left: Math.round((right - sw) * floating.x), top: top + Math.round((range - sh) * floating.y), width: sw, height: sh };
  const full = { left: 0, top: 0, width, height };
  return primary === 'A' ? { A: full, B: secondary } : { A: secondary, B: full };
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
  // Waiting for live shows (#587): each slot's state in the core, the feed
  // run whose failure it has seen, and the one-second ticker that runs its checks.
  private waiting: Record<Side, FeedWaitingState | null> = { A: null, B: null };
  private waitingChecks = 0;
  private failedRuns: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private notAiring: Record<Side, { run: number; at: number } | undefined> = { A: undefined, B: undefined };
  private waitingTimer?: ReturnType<typeof setInterval>;
  get revision(): number { return this.generation; }
  get cleanupConfirmed(): boolean { return this.mode === 'sources' && !this.stopping && !this.cleanupFailed; }

  // Detach a retired controller; actual media cleanup is acknowledged separately.
  release(): void {
    if (this.mode !== 'sources' || this.stopping) throw new Error('Viewer still owns playback.');
    if (this.released) return;
    this.released = true; ++this.readGeneration;
    this.stopWaiting();
    if (typeof this.unsubscribe === 'function') this.unsubscribe();
  }

  constructor(private readonly core: TimingCore, mounts: Record<Side, HTMLElement>, sources: readonly Source[],
    private readonly changed: () => void,
    store?: QualityStore, factory?: PlayerFactory, private readonly lifecycle?: PairLifecycle,
    private readonly offsets?: PairOffsets) {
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
      if (observation?.state === 'ready' && observation.positionMs !== undefined) this.positions[side] = observation.positionMs;
      // Each feed attempt's failure is decided once.
      if (this.feedFailed(side) && this.failedRuns[side] !== this.feedRuns[side]) {
        this.failedRuns[side] = this.feedRuns[side]; this.feedFailedOnce(side);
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
    return reportedObservation(this.core, observed, feedFailureOf);
  }

  private feedFailure(side: Side): FeedFailure | undefined {
    return this.feedFailed(side) || this.results[side] === 'failed' ? feedFailureOf(this.reportedFailure(side)) : undefined;
  }

  private applyWaiting(side: Side, events: FeedWaitingEvent[]): FeedWaitingOutcome[] {
    const applied = this.core.feedWaitingApply(this.waiting[side], events);
    this.waiting[side] = applied.state;
    return applied.outcomes;
  }
  private waitingActive(side: Side): boolean { return this.waiting[side]?.active === true; }

  // Android's updateWaiting: whether this failure keeps (or puts) the feed in
  // waiting. A channel's off-air refusal remembers when it was checked (#557).
  private feedFailedOnce(side: Side): void {
    const failure = this.feedFailure(side), source = this.sources.get(this.selected[side] ?? '');
    if (!failure) return;
    const channel = source?.kind === 'provider' && source.channel === true;
    // No web provider looks up a scheduled start, so every check counts as looked up.
    this.applyWaiting(side, [{ kind: 'failed', failure, channel, lookedUp: true, nowElapsedMs: elapsedMs(),
      nowEpochMs: Date.now(), transientAccount: false, jitter: waitingJitter() }]);
    this.notAiring[side] = failure.reason === 'channelNotAiring' || failure.reason === 'channelNotOpen' ?
      { run: this.feedRuns[side], at: Date.now() } : undefined;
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
      if (!this.retryAvailable(side)) this.applyWaiting(side, [{ kind: 'deferred', check, nowElapsedMs: now }]);
      else void this.retry(side, 'fresh');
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
  async recover(side: Side): Promise<CommandResult> {
    if (this.waitingActive(side)) return this.checkNow(side);
    const failure = this.feedFailure(side), action = failure && this.core.feedRecoveryAction(failure);
    if (!action) return 'unavailable';
    // Go live reopens at the live edge; Play again from the replay's beginning.
    return this.retry(side, action === 'retry' || action === 'checkConnection' ? 'restore' : 'fresh');
  }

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
      mix: { ...this.mix }, primary: this.primary, floating: { ...this.floating }, fitVideo: this.fitVideo,
      requestedAdjustmentMs: this.adjustment, adjustmentValid: this.adjustmentValid, status: this.status,
      qualityStore: this.qualityStore, savingQuality: this.qualitySave !== undefined, qualityMessage: this.qualityMessage,
      qualityApplication: { ...this.qualityApplication },
      watchAllowed: this.watchAvailable(),
      ...(this.offsetRun ? { pairOffset: this.offsetRun.readback(this.offsetBound() !== undefined) } : {}),
    };
  }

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
    this.offsetRun?.close(); this.offsetToken = undefined; this.offsetDeferredPlay = false;
    // Only a pair has a remembered offset; a single feed has none, as on Android.
    const { A, B } = this.selected;
    this.offsetRun = this.offsets && A !== undefined && B !== undefined ? new PairOffsetRun(this.offsets, { A, B }, () => this.publish()) : undefined;
    this.positions = { A: undefined, B: undefined };
    this.results = { A: undefined, B: undefined };
    this.retrying = { A: false, B: false };
    this.stopWaiting();
    this.status = 'unavailable';
    this.publish();
    // An empty slot gets no player or preparation.
    const outcomes = await Promise.all(SIDES.filter((side) => this.selected[side]).map((side) => this.prepare(side, run)));
    if (run !== this.generation) return 'cancelled';
    this.status = outcomes.includes('completed') ? 'completed' : outcomes.includes('blocked') ? 'blocked' : 'failed';
    this.publish();
    return this.status;
  }

  private async prepare(side: Side, run: number, restore?: number): Promise<CommandResult> {
    const feedRun = ++this.feedRuns[side];
    this.preparing[side] = feedRun;
    try { return await this.prepareFeed(side, run, feedRun, restore); }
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

  private async prepareFeed(side: Side, run: number, feedRun: number, restore?: number): Promise<CommandResult> {
    const source = this.sources.get(this.selected[side] ?? '');
    if (!source) return 'invalid';
    const current = () => this.mode === 'viewer' && run === this.generation && feedRun === this.feedRuns[side];
    let outcome = await this.slots[side].open(source);
    if (!current()) return 'cancelled';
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
      if (restore !== undefined && restore > 0 && player.observe().seekable) {
        // As Android's STATE_READY gates its restore, the position is restored
        // only once the media is ready, after the player's own start seek (#939).
        // A wait that ends unready (timed out or failed) fails as a failed restore does.
        const media = await untilMediaReady(player, () => current() && this.slots[side].current === player);
        if (!current() || this.slots[side].current !== player) return 'cancelled';
        const observation = player.observe(), position = observation.positionMs;
        if (media !== 'ready') outcome = 'failed';
        else if (observation.seekable) {
          if (position === undefined) outcome = 'unavailable';
          else if (restore !== position) {
            const delta = BigInt(restore - position);
            // Unsupported restoration starts the fresh feed without claiming
            // to restore a position; Retry already invalidated its timing anchor.
            if (player.relativePlan(delta).outcome !== 'unsupported') outcome = await player.seekRelative(delta, true);
          }
        }
      }
      if (!current() || this.slots[side].current !== player) return 'cancelled';
      // As Android's pairOffsetBlocksPlay, the feed that completes the pair
      // waits for the saved offset to load and be restored, so the restore
      // happens before it plays. processOffset then restores or starts it.
      if (outcome === 'completed' && this.desiredPlaying && this.offsetGatesJoin(side)) this.offsetDeferredPlay = true;
      else if (outcome === 'completed' && this.desiredPlaying) {
        const playRun = this.playGeneration;
        outcome = await player.play();
        if (!current() || this.slots[side].current !== player) return 'cancelled';
        if (playRun !== this.playGeneration) return 'completed';
      }
    }
    this.results[side] = outcome;
    // The partner a user paused plays again too; a held saved-offset join
    // starts both itself once restored.
    if (wake && outcome === 'completed' && !this.offsetDeferredPlay) void this.play(true);
    return outcome;
  }

  // An explicit Play or Pause supersedes an unstarted saved-offset restore, as on Android.
  async play(restoring = false): Promise<CommandResult> {
    if (this.mode !== 'viewer' || this.timing || !restoring && this.offsetRun?.busy) return 'unavailable';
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
    return this.hold();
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
    const mix = { ...this.mix, ...update };
    if (![mix.overall, mix.balance].every((value) => Number.isFinite(value) && value >= 0 && value <= 100) ||
        typeof mix.muteA !== 'boolean' || typeof mix.muteB !== 'boolean') return 'invalid';
    this.mix = mix;
    this.applyMix();
    this.publish();
    return 'completed';
  }

  // A single feed uses overall volume directly; a missing partner does not
  // halve it (NativePairViewer).
  private applyMix(): void {
    const gain = this.paired ? gains(this.mix) : { A: this.mix.muteA ? 0 : this.mix.overall / 100, B: this.mix.muteB ? 0 : this.mix.overall / 100 };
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
    if (this.mode !== 'viewer' || this.timing || !TIMING_STEPS.some((value) => value === stepMs)) return 'unavailable';
    // A settled Advance updates the pair's remembered offset (#897).
    const delta = side === 'A' ? stepMs : -stepMs;
    if (this.offsetRun?.busy) return 'unavailable';
    this.offsetRun?.skipStartup();
    const token = this.offsetBound(), session = this.offsetRun?.session;
    const command = token && session?.planManual(token, delta);
    if (token && session && !command) { this.publish(); return 'unavailable'; }
    return this.shift(delta, command || undefined);
  }

  // Turns the remembered pair offset on or off, as Android's Offset control.
  async setOffsetEnabled(enabled: boolean): Promise<CommandResult> {
    if (this.mode !== 'viewer' || this.timing || this.qualitySave || this.offsetRun?.busy) return 'unavailable';
    const token = this.offsetBound(), run = this.offsetRun, session = run?.session;
    if (!token || !run || !session) return 'unavailable';
    run.skipStartup();
    const command = session.planToggle(token, enabled);
    if (!command) { this.publish(); return 'unavailable'; }
    run.toggleRequested(enabled);
    return this.shift(command.deltaMs, command);
  }

  // The current pair's offset token, bound once both feeds are ready. A
  // replaced feed is a new pair, whose applied offset is unknown.
  private offsetBound(): object | undefined {
    const session = this.offsetRun?.session, a = this.slots.A.current, b = this.slots.B.current;
    if (!session || this.mode !== 'viewer' || !a || !b || this.retrying.A || this.retrying.B ||
      a.observe().state !== 'ready' || b.observe().state !== 'ready') return undefined;
    if (this.offsetToken?.a !== a || this.offsetToken.b !== b) { this.offsetToken = { a, b }; this.offsetRun!.bind(this.offsetToken); }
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
    const settled = !this.timing && !this.qualitySave && this.desiredPlaying && !run.busy &&
      !SIDES.some((side) => this.preparing[side] !== undefined);
    const ready = SIDES.every((side) => mediaReady(this.slots[side].current));
    if (session) {
      run.saveIfNeeded();
      const token = this.offsetBound();
      if (token) {
        const a = this.slots.A.current?.observe(), b = this.slots.B.current?.observe(), now = Math.round(performance.now());
        if (!this.timing && !run.busy && session.state.enabledApplied) run.estimate.remember(a, b, now);
        if (settled && ready) {
          const playing = [a, b].every((value) => value?.state === 'ready' && !value.paused);
          const command = run.restartWanted && playing ? session.planRestart(token, run.estimate.correctionMs(a, b, now)) :
            session.planStartup(token);
          if (command) { void this.shift(command.deltaMs, command, true); return; }
        }
      }
    }
    // Nothing to restore: the held joining feed starts once it is ready.
    if (this.offsetDeferredPlay && settled && ready) void this.play(true);
  }

  // Moves A relative to B by deltaMs (positive advances A): one feed moves a
  // full step forward, or else the other back; never a partial clamp.
  private async shift(deltaMs: number, command?: PairOffsetCommand, restore = false): Promise<CommandResult> {
    const run = this.offsetRun;
    const settle = (outcome: CommandResult, accepted: boolean) => {
      if (!command || !run?.session) return;
      run.session.settle(command, outcome === 'completed' ? 'completed' : accepted ? 'uncertain' : 'refused');
      run.saveIfNeeded();
    };
    const a = this.slots.A.current, b = this.slots.B.current;
    if (!a || !b || a.observe().state !== 'ready' || b.observe().state !== 'ready') {
      settle('unavailable', false); this.publish(); return 'unavailable';
    }
    const owned = {}, generation = this.generation;
    this.timing = owned;
    const current = () => this.generation === generation && this.timing === owned &&
      this.slots.A.current === a && this.slots.B.current === b;
    let accepted = false, outcome: CommandResult = 'failed';
    try {
      // Explicit timing always holds both and never restores old Play. A
      // saved-offset restore holds both feeds while the requested play state
      // stays on, as Android's alignRelative, and the pair then plays.
      if (!(restore ? this.holdFeeds() : this.hold())) { this.status = 'failed'; settle('failed', false); return 'failed'; }
      if (deltaMs === 0) { run?.estimate.clear(); outcome = 'completed'; settle(outcome, false); return outcome; }
      const side: Side = deltaMs > 0 ? 'A' : 'B', stepMs = Math.abs(deltaMs);
      const named = side === 'A' ? a : b, other = side === 'A' ? b : a;
      const step = BigInt(stepMs);
      const adjustment = this.adjustment + deltaMs;
      if (!Number.isSafeInteger(adjustment)) { this.status = 'invalid'; settle('invalid', false); return 'invalid'; }
      const forward = named.relativePlan(step);
      const backward = forward.outcome === 'requested' ? undefined : other.relativePlan(-step);
      const chosen = forward.outcome === 'requested' ? { player: named, movement: step } :
        backward?.outcome === 'requested' ? { player: other, movement: -step } : undefined;
      outcome = 'outside-window';
      if (!chosen) {
        const refused = ['failed', 'cancelled', 'invalid', 'ad-blocked', 'unsupported', 'unavailable'] as const;
        outcome = refused.find(value => forward.outcome === value || backward?.outcome === value) ?? 'outside-window';
      }
      if (chosen) {
        // An attempted movement supersedes the retry estimate's relationship.
        run?.estimate.clear();
        // Exactly one attempt, including uncertain dispatch/settlement failure.
        outcome = await chosen.player.seekRelative(chosen.movement, true, () => {
          if (!accepted && current()) { accepted = true; this.adjustment = adjustment; this.publish(); }
        });
      }
      if (!current()) { settle('cancelled', accepted); return 'cancelled'; }
      this.status = outcome;
      settle(outcome, accepted);
      return outcome;
    } catch {
      if (!current()) { settle('cancelled', accepted); return 'cancelled'; }
      this.status = 'failed';
      outcome = 'failed'; settle(outcome, accepted);
      return 'failed';
    } finally {
      const owner = current();
      if (this.timing === owned) this.timing = undefined;
      this.applyQuality();
      // After a restore the pair plays, as on Android, unless the offset is
      // now unconfirmed: then playback waits for Play (OFFSET_UNCONFIRMED).
      if (restore && owner) {
        if (outcome === 'completed' || !accepted && run?.session?.state.appliedOffsetMs !== null) {
          if (this.desiredPlaying) void this.play(true);
        } else { this.desiredPlaying = false; this.offsetDeferredPlay = false; }
      }
      this.publish();
    }
  }

  private retryAvailable(side: Side): boolean {
    return !(this.mode !== 'viewer' || this.timing || this.qualitySave || this.retrying[side] ||
      this.slots[side].current?.observe().state !== 'failed' && this.results[side] !== 'failed');
  }

  async retry(side: Side, reopen: FeedReopen = 'restore'): Promise<CommandResult> {
    if (!this.retryAvailable(side)) return 'unavailable';
    const generation = this.generation, restore = reopen === 'restore' ? this.positions[side] : undefined;
    this.retrying[side] = true;
    this.adjustmentValid = false;
    // The replacement's baseline is unknown; the saved offset is reapplied as
    // an estimate once both feeds play (Android's planRestart).
    this.offsetRun?.retryRequested();
    if (this.offsetToken) { this.offsetToken = undefined; this.offsetRun?.session?.unbind(); }
    this.publish();
    try { return await this.prepare(side, generation, restore); }
    finally {
      if (generation === this.generation) this.retrying[side] = false;
      this.publish();
    }
  }

  async stop(background = false): Promise<void> {
    const generation = ++this.generation;
    ++this.playGeneration;
    this.pendingPlay = undefined;
    this.preparing = { A: undefined, B: undefined };
    this.mode = 'sources'; this.desiredPlaying = false; this.timing = undefined; this.stopping = true;
    this.offsetRun?.close(); this.offsetRun = undefined; this.offsetToken = undefined; this.offsetDeferredPlay = false;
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
