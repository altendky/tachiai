import { Harness, type CommandResult, type Observation, type PlayerFactory, type PlayerSession, type RelativePlan, type Source, type TimingCore } from './player';
import { copyRequest, requestValid, type QualityKind, type QualityRequest } from './quality';
import { FixtureQualityStore, type QualityDefaults, type QualityStore } from './quality-store';
import { feedFailureOf, playbackFailureView, type PlaybackFailure } from './playback-failure';
import { feedFailure, reportedObservation, type FeedFailure } from './feed-failure';
import type { FeedAiringEvent, FeedAiringOutcome, FeedAiringResult, FeedAiringState, FeedWaitingProgram,
  FeedRetryBurstAction, FeedRetryOrigin, FeedRetryPlan, FeedWaitingEvent, FeedWaitingKind, FeedWaitingOutcome, FeedWaitingState, PairOffsetBaselineDrop, FeedSide, SkipHoldRefusal,
  ViewerNavigation, ViewerStatus, ViewerTransportBar, ViewerTransportMode } from '../../../build/core/web/tachiai_core_web.js';
import { PairOffsetDeviationGuard, PairOffsetRun, type PairOffsetCommand, type PairOffsetReadback, type PairOffsets } from './pair-offset';
import { START_OVER_MS, UNAVAILABLE_PLAN, coreSide, feedSamples, moved, timingSample, webSide } from './viewer-transport';
import { renderText } from './core-text';
import { markStatus, pauseStatus, statusText } from './viewer-status';
import type { ReplayPositionStore, StoredReplayPosition } from './replay-position-record';
import type { DelayBuildCheck, DelayBuildEnd, DelayBuildEnding, DelayBuildEvent, DelayBuildPlan, DelayBuildState, DelayBuildUpdate,
  EventMarkNotice, EventMarksEvent, EventMarksOutcome, EventMarksState, FeedSample, LiveCatchUpEvent, LiveCatchUpUpdate, MarkAlignment, PairMoveEvent,
  PairMoveKind, PairMoveState, PairMoveUpdate, PairSkipPlan, PlaybackItem, PairOffsetCommandOrigin, PlaybackKind, ReplayPositionSaverState, ReplayResumeLoadState, SeekOutcome, SeekPlan,
  PlayEvent, PlayUpdate, TimingSettlement, SeekReply, TimingSample, TimingStepEvent, TimingStepResult, TimingStepState, TransactionResumeEvent,
  TransactionResumeStart, TransportCheck } from '../../../build/core/web/tachiai_core_web.js';

export type Side = 'A' | 'B';
export const SIDES: readonly Side[] = ['A', 'B'];

// A timing step refused before holding, as the web's command results: an
// unselected Timing step by its selection, otherwise by the step's result.
function refusal(state: TimingStepState, result: TimingStepResult | undefined): CommandResult {
  const outcome = state.nudge && state.nudge.outcome !== 'selected' ?
    (state.nudge.outcome === 'noFullStep' ? 'outsideWindow' : state.nudge.outcome) : result?.outcome;
  switch (outcome) {
    case 'adBlocked': return 'ad-blocked';
    case 'noChange': return 'unchanged';
    case 'outsideWindow': return 'outside-window';
    default: return 'unavailable';
  }
}
const UNAVAILABLE_REPLY: SeekReply = Object.freeze({ outcome: 'unavailable', targetMs: null }) as SeekReply;
const reply = (plan: SeekPlan): SeekReply => ({ outcome: plan.kind, targetMs: 'targetMs' in plan ? plan.targetMs : null });
export interface PairLifecycle {
  canWatch(selected: Readonly<Record<Side, string | undefined>>): boolean;
  retire(): Promise<void>;
  // The user's Retry or a waiting check retries this feed, which ends its
  // automatic retry burst (Android's requestFeedRetry).
  retried?(sourceId: string): void;
  // Play, Pause or a timing action ended every feed's automatic retry
  // burst (Android's cancelRetryPlaybackIntent).
  burstsCancelled?(): void;
  // That ended this feed's automatic attempt before its media: the feed
  // stays as it failed, already reported.
  attemptCancelled?(sourceId: string): void;
  // The route engine's view of a feed: a route switch is moving it, or it
  // found every configured route failed.
  route?(sourceId: string): { moving: boolean; exhausted: boolean } | undefined;
  // The user's Retry after every route failed: the engine walks them again
  // and retries the feed itself. The feed's next attempt carries it.
  routeRetry?(sourceId: string): void;
  // A waiting channel's schedule reader (#560), when its provider has one:
  // its scheduled program now and next, or how the lookup failed.
  airing?(sourceId: string): ((signal: AbortSignal) => Promise<FeedAiringLookup>) | undefined;
  // A provider text of this feed as shown now, display only (#643), as
  // Android's viewerProviderText: its waiting channel's airing title.
  providerText?(sourceId: string, text: string): string;
}
// A channel's scheduled program: its public title and times.
export interface ScheduledProgram { title: string; startEpochMs: number; endEpochMs: number }
// A schedule lookup's result: its programs, which keep their titles here, or
// the core's failure.
export type FeedAiringLookup = { kind: 'found'; current: ScheduledProgram | null; next: ScheduledProgram | null } |
  Exclude<FeedAiringResult, { kind: 'found' }>;
// An automatic attempt a burst cancel can still end, and its failed feed's
// state to restore then.
interface AutomaticAttempt {
  readonly abort: AbortController; readonly feedRun: number; readonly result: CommandResult | undefined; readonly prepared: boolean;
  readonly resumeTimedOut: boolean; readonly liveWindowExpired: boolean; readonly livePositionFailed: boolean; readonly failedRun: number | undefined; readonly notAiring: { run: number; at: number } | undefined;
}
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
  // The play request the system's media controls show, as Android's: a
  // Timing step the viewer asked for withdraws it while it holds both feeds.
  mediaPlaying: boolean;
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
  // A building delay (#618): the feed held behind and the countdown to its
  // resume, for its pane.
  delayBuild?: DelayBuildView;
}
export interface DelayBuildView { side: Side; remainingMs: number; totalMs: number }

// `status`: the Status line it left when it resumed a feed at its oldest
// recorded point, or could not (#618).
export interface AutoPlay { count: number; result: CommandResult; rejoin: boolean; status?: ViewerStatus }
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
// `status`: the Status line the held transaction left once its seeks
// returned, as Android's poll and resume leave it: an authorization loss, a
// marked target that no longer stands, or its resume's (requested, or why
// it failed).
export interface TimingAttempt {
  kind: 'nudge' | 'align'; deltaMs: number; planned: SeekOutcome; delayLimited: boolean; availableMs: number | null; held: boolean;
  status?: ViewerStatus;
}
// Remembered replay positions (#655 part 2): the store and each selected
// source's public catalog item (none: nothing is remembered for it).
export interface ReplayPositions {
  readonly store: ReplayPositionStore;
  item(sourceId: string): PlaybackItem | undefined;
}

export interface FeedWaitingView { kind: FeedWaitingKind; startEpochMs?: number; lastCheckedEpochMs?: number; notOpen: boolean;
  // A waiting channel's scheduled program (#560): the one on now, otherwise the next.
  program?: FeedWaitingProgram & { title: string } }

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
// A scheduled program's times, for the core's lookup policy.
const span = (program: ScheduledProgram) => ({ startEpochMs: program.startEpochMs, endEpochMs: program.endEpochMs });
// A uniform jitter sample from 0 to the core's JITTER_SCALE.
const waitingJitter = (core: TimingCore) => Math.floor(Math.random() * (core.feedWaitingJitterScale() + 1));


// Waits until a freshly loaded feed's media is ready, the feed stops being
// current or ready, or the bound passes, checking on the viewer's tick.
// The core's playback limits bound the wait and set the tick.
function untilMediaReady(player: PlayerSession, current: () => boolean, limitMs: number, tickMs: number): Promise<'ready' | 'stopped' | 'timed-out'> {
  return new Promise((resolve) => {
    const started = performance.now();
    const check = () => {
      const result = !current() || player.observe().state !== 'ready' ? 'stopped' : mediaReady(player) ? 'ready' :
        performance.now() - started >= limitMs ? 'timed-out' : undefined;
      if (result) { clearInterval(timer); resolve(result); }
    };
    const timer = window.setInterval(check, tickMs);
    check();
  });
}

// The shared core's bounds (#991), with TwoFeedViewerState's defaults;
// geometry never changes ownership. The web has no floating-size menu
// (UX-009), so the floating feed keeps the default Medium size. An unknown
// aspect ratio (0) is the core's 16:9.
export function pairBounds(core: TimingCore, width: number, height: number, landscape: boolean, primary: Side,
  floating: Position, aspectA = 0, aspectB = 0,
  floatingRight = width, floatingBottom = height, floatingTop = 0): Record<Side, Rect> {
  // As Android, the core takes whole pixels.
  const px = (value: number) => Math.max(0, Math.round(value));
  const { a, b } = core.twoFeedBounds({ width: px(width), height: px(height), landscape, primaryA: primary === 'A',
    aspectA, aspectB, floatingX: floating.x, floatingY: floating.y, floatingTop: px(floatingTop),
    floatingRight: px(floatingRight), floatingBottom: px(floatingBottom), floatingSize: 'medium' });
  return { A: a, B: b };
}

// The Timing step or marked alignment that holds the feeds: the core's state
// for it, whether Play or Pause canceled it, and whether it withdraws the play
// request while it holds them (the core's timing_step_withdraws_play, #1612).
interface TimingOwner { state: TimingStepState; canceled: boolean; withdrawsPlay: boolean }
// A building delay (#618): the core's session for it (delayBuildNext,
// #1558), the feeds it holds and their runs, and its end for those waiting.
interface DelayBuild {
  state: DelayBuildState;
  readonly players: Record<Side, PlayerSession | undefined>;
  readonly runs: Record<Side, number>;
  readonly generation: number;
  readonly ended: Promise<void>;
  readonly end: () => void;
  // How it ended, once it has; whether a feed is being asked to play.
  result?: DelayBuildEnd;
  stepping: boolean;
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
  // Each feed's automatic attempt that has not started its media yet, and
  // the failed feed it would replace (#1315).
  private automaticAttempts: Record<Side, AutomaticAttempt | undefined> = { A: undefined, B: undefined };
  private feedRuns: Record<Side, number> = { A: 0, B: 0 };
  private generation = 0;
  private playGeneration = 0;
  private pendingPlay?: number;
  private preparing: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private timing?: TimingOwner;
  private mode: 'sources' | 'viewer' = 'sources';
  private desiredPlaying = false;
  private autoPlay: AutoPlay | undefined;
  private playStatusLeft?: ViewerStatus;
  private stopping = false;
  private cleanupFailed = false;
  // The core's opening mix and floating position (#1495), set by the constructor.
  private mix: Mix;
  private primary: Side = 'A';
  private floating: Position;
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
  // The last settled Timing step or marked alignment, as Android's
  // lastTimingSettlement: what Mark's receipt waits for (#1377).
  private timingSettlement?: TimingSettlement;
  // Waiting for live shows (#587): each slot's state in the core, the feed
  // run whose failure it has seen, and the one-second ticker that runs its checks.
  private waiting: Record<Side, FeedWaitingState | null> = { A: null, B: null };
  private waitingChecks = 0;
  private failedRuns: Record<Side, number | undefined> = { A: undefined, B: undefined };
  private notAiring: Record<Side, { run: number; at: number } | undefined> = { A: undefined, B: undefined };
  // Whether each slot's latest attempt counts as having looked up a
  // scheduled start, for its waiting signal (the core's feed_waiting_lookup).
  private lookedUp: Record<Side, boolean> = { A: false, B: false };
  private waitingTimer?: ReturnType<typeof setInterval>;
  // A waiting channel's schedule lookup (#560), as Android's FeedAiringLookup:
  // the core's lookup policy, the accepted answer with its titles, which stay
  // here, and the lookups' owner, which leaving the viewer ends.
  private airing: Record<Side, { state: FeedAiringState | null; answer?: Extract<FeedAiringLookup, { kind: 'found' }> }> =
    { A: { state: null }, B: { state: null } };
  private airingLookups = 0;
  private airingOwner = new AbortController();
  // Replay and live navigation (#655, #660): the settling move, when it
  // started, and announcements for the viewer to show.
  private move?: object;
  // The pending poll of a held move or Back to live.
  private moveTimer?: ReturnType<typeof setTimeout>;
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
  // Play found this live feed outside its window and could not resume it at
  // its oldest point (Android's LIVE_WINDOW_EXPIRED).
  private liveWindowExpired: Record<Side, boolean> = { A: false, B: false };
  // A live feed's position did not stand inside its window in time after it
  // opened (Android's LIVE_POSITION_FAILED).
  private livePositionFailed: Record<Side, boolean> = { A: false, B: false };
  // Timing (#973): the last adjustment's plan. Mark: the marks of the
  // current players, the last alignment's message and a counter of mark changes.
  private attempt?: TimingAttempt;
  private marks: EventMarksState | null = null;
  private markPlayers?: { a: PlayerSession | undefined; b: PlayerSession | undefined };
  private markMessage: MarkAlignment | null = null;
  private markGeneration = 0;
  // Building delay (#618, #973): one feed held on its frame while the other
  // plays on, as Android's NativeMixedPair; its poll; the plan the last
  // Timing step or alignment considered; and the Status line Pause left
  // when it canceled one.
  private build?: DelayBuild;
  private buildTimer?: ReturnType<typeof setTimeout>;
  private buildPlan?: DelayBuildPlan;
  private pauseStatusLeft?: ViewerStatus;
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
    this.mix = core.viewerMixDefault(); this.floating = core.floatingDefault();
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
      effective: copyRequest(feedOverride === undefined ? streamDefault : feedOverride) };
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
    if (request !== undefined && !requestValid(this.core, request, kind)) return 'invalid';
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
        this.failedRuns[side] = this.feedRuns[side]; this.offsetRun?.feedFailed(this.build !== undefined); this.feedFailedOnce(side);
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
      ({ kind, failure: playbackFailureView(this.core, failure) ?? { stage: 'unknown' } as PlaybackFailure }));
    return reportedObservation(this.core, observed, failure => feedFailureOf(this.core, failure));
  }

  private feedFailure(side: Side): FeedFailure | undefined {
    if (!this.feedFailed(side) && this.results[side] !== 'failed') return undefined;
    // A resume that stopped loading, or never arrived (#747).
    if (this.liveWindowExpired[side]) return feedFailure('liveWindowExpired');
    if (this.livePositionFailed[side]) return feedFailure('livePositionFailed');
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
    this.applyWaiting(side, [plan.waitingAllowed ? { kind: 'failed', failure, channel, lookedUp: this.lookedUp[side], nowElapsedMs: elapsedMs(),
      nowEpochMs: Date.now(), transientAccount: failure.transientPreparation, jitter: waitingJitter(this.core) } : { kind: 'cancel' }]);
    // Play again starts an ended replay from its beginning, not its last position.
    if (plan.forgetReplayPosition) this.positions[side] = undefined;
    this.notAiring[side] = plan.notAiringChecked ? { run: this.feedRuns[side], at: Date.now() } : undefined;
    if (this.waitingActive(side)) this.refreshAiring(side);
    this.syncWaiting();
  }

  private applyAiring(side: Side, event: FeedAiringEvent): FeedAiringOutcome {
    const applied = this.core.feedAiringApply(this.airing[side].state, [event]);
    this.airing[side].state = applied.state;
    return applied.outcomes[0];
  }

  // A waiting ABEMA channel's scheduled program (#560), on each refresh of
  // its waiting state, as Android's refreshAiring. The pane shows at once and
  // gains the schedule line when an answer arrives; the lookup never delays
  // a check, Check now or Retry, and a superseded or late result is dropped.
  private refreshAiring(side: Side): void {
    const state = this.waiting[side], id = this.selected[side];
    if (!state?.active || state.kind !== 'channel' || state.accountRecheck || id === undefined) return;
    const read = this.lifecycle?.airing?.(id);
    if (!read) return;
    const start = () => { const value = this.applyAiring(side, { kind: 'start', nowEpochMs: Date.now() });
      this.applyWaiting(side, [{ kind: 'programStart', epochMs: value.kind === 'start' ? value.epochMs : null }]); };
    start();
    const lookup = ++this.airingLookups, begun = this.applyAiring(side, { kind: 'begin', nowElapsedMs: elapsedMs(), nowEpochMs: Date.now(), lookup });
    if (begun.kind !== 'begun' || begun.lookup !== lookup) return;
    const owner = this.airingOwner, airing = this.airing[side];
    void read(owner.signal).catch((): FeedAiringLookup => ({ kind: 'failed', retryAtEpochMs: null })).then(result => {
      if (owner.signal.aborted || this.airing[side] !== airing) return;
      const core: FeedAiringResult = result.kind === 'found' ? { kind: 'found', airing: { current: result.current && span(result.current),
        next: result.next && span(result.next) } } : result;
      const accepted = this.applyAiring(side, { kind: 'complete', lookup, result: core, nowElapsedMs: elapsedMs(), nowEpochMs: Date.now() });
      if (accepted.kind !== 'accepted' || !accepted.value) return;
      if (result.kind === 'found') airing.answer = result;
      // The waiting state is a value, replaced as it changes; the lookup
      // record is reset with it when the viewer leaves, as Android's.
      if (this.waitingActive(side)) start();
      this.publish();
    });
  }

  // The scheduled program to show at nowEpochMs, if any: the one on now,
  // otherwise the next one that hasn't started.
  private airingProgram(side: Side, nowEpochMs: number): FeedWaitingView['program'] {
    const answer = this.airing[side].answer;
    if (!answer) return undefined;
    const outcome = this.applyAiring(side, { kind: 'program', nowEpochMs }), pick = outcome.kind === 'program' ? outcome.pick : null;
    const known = pick && (pick.slot === 'current' ? answer.current : answer.next), id = this.selected[side];
    if (!pick || !known) return undefined;
    // Its title shows as provider text (#1906): a ready translation, or the original until one is.
    const title = id === undefined ? known.title : this.lifecycle?.providerText?.(id, known.title) ?? known.title;
    return { title, startEpochMs: pick.program.startEpochMs, endEpochMs: pick.program.endEpochMs, now: pick.slot === 'current' };
  }

  // The ticker runs only while a feed waits in an open viewer.
  private syncWaiting(): void {
    const needed = !this.released && this.mode === 'viewer' && SIDES.some(side => this.waitingActive(side));
    if (needed && this.waitingTimer === undefined) this.waitingTimer = setInterval(() => this.processWaitingChecks(), 1000);
    else if (!needed && this.waitingTimer !== undefined) { clearInterval(this.waitingTimer); this.waitingTimer = undefined; }
  }

  private stopWaiting(): void {
    this.waiting = { A: null, B: null };
    this.airingOwner.abort(); this.airingOwner = new AbortController(); this.airing = { A: { state: null }, B: { state: null } };
    this.failedRuns = { A: undefined, B: undefined }; this.notAiring = { A: undefined, B: undefined };
    this.lookedUp = { A: false, B: false };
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
      desiredPlaying: this.desiredPlaying, mediaPlaying: this.desiredPlaying && !this.timing?.withdrawsPlay,
      busy: this.timing !== undefined || this.build !== undefined || this.offsetRun?.busy === true, stopping: this.stopping, retrying: { ...this.retrying },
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
      ...(this.build ? { delayBuild: { side: webSide(this.build.state.side), remainingMs: this.build.state.remainingMs,
        totalMs: this.build.state.totalMs } } : {}),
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
    this.autoPlay = { count: (this.autoPlay?.count ?? 0) + 1, result, rejoin: rejoin && result === 'completed',
      ...(this.playStatusLeft ? { status: this.playStatusLeft } : {}) };
    this.publish();
  }
  private joinPlay(): void { void this.play(true).then(result => this.autoPlayed(result)); }

  private waitingView(side: Side): FeedWaitingView | undefined {
    const state = this.waiting[side];
    if (!state?.active) return undefined;
    const program = this.airingProgram(side, Date.now());
    return { kind: state.kind, notOpen: state.notOpen, ...(state.startEpochMs === null ? {} : { startEpochMs: state.startEpochMs }),
      ...(state.lastCheckedEpochMs === null ? {} : { lastCheckedEpochMs: state.lastCheckedEpochMs }), ...(program ? { program } : {}) };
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
    this.mode = 'viewer'; this.desiredPlaying = true; this.timing = undefined; this.dropBuild(); this.buildPlan = undefined;
    this.overrides = { A: {}, B: {} };
    this.qualityApplication = { A: undefined, B: undefined };
    this.mix = this.core.viewerMixDefault();
    this.primary = 'A'; this.floating = this.core.floatingDefault(); this.fitVideo = true;
    this.adjustment = 0; this.adjustmentValid = true; this.timingSettlement = undefined;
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
    this.prepared[side] = false; this.resumeTimedOut[side] = false; this.liveWindowExpired[side] = false; this.livePositionFailed[side] = false;
    this.resuming[side] = undefined;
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
    const automatic = retrying ? this.automaticAttempts[side] : undefined;
    // A fresh waiting period's first check may ask its provider for a
    // published scheduled start once (the shared core's rule, as Android's).
    const lookup = source.kind === 'provider' && source.provider ? this.core.feedWaitingLookup(this.waiting[side], source.provider) : undefined;
    this.lookedUp[side] = lookup?.lookedUp ?? true;
    // A retry checks its provider account first, as Android's; a waiting
    // check only once an account failure sent it there (#1856).
    const accountCheck = retrying && (!this.waitingActive(side) || this.waiting[side]?.accountRecheck === true);
    const attempt = source.kind === 'provider' && (lookup || accountCheck) ?
      { ...source, ...(lookup ? { startLookup: lookup.startLookup } : {}), ...(accountCheck ? { accountCheck } : {}) } : source;
    let outcome = await this.slots[side].open(attempt, cleanupDeadlineMs, automatic?.abort.signal);
    const openedMs = performance.now();
    if (!current()) return 'cancelled';
    // Cleanup left unconfirmed, at once or past a retry's deadline, stops
    // playback, as Android's PlaybackCleanupUnconfirmed.
    if (this.slots[side].cleanupFailed) {
      this.cleanupFailed = true;
      await this.stop();
      return 'failed';
    }
    if (outcome === 'cancelled' && automatic?.abort.signal.aborted && !this.slots[side].current) return this.automaticAttemptCancelled(side, feedRun, automatic);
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
      // Only a replay slot whose player shows a replay resumes a position; a
      // live or changing feed starts at its live point (the shared core's
      // rule, as Android's prepareViewerSlot, #1557).
      const sample = this.sample(side);
      if (sample && this.core.feedPrepareResumes(this.replaySlot(side), sample)) {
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
      if (outcome === 'completed') outcome = await this.livePositionStands(side, player, openedMs,
        () => current() && this.slots[side].current === player);
      if (outcome === 'cancelled') return 'cancelled';
      // As Android's pairOffsetBlocksPlay, the feed that completes the pair
      // waits for the saved offset to load and be restored, so the restore
      // happens before it plays. processOffset then restores or starts it.
      if (outcome === 'completed' && this.desiredPlaying && this.offsetGatesJoin(side)) this.offsetDeferredPlay = true;
      else if (outcome === 'completed' && this.desiredPlaying) {
        const playRun = this.playGeneration;
        const mine = () => current() && this.slots[side].current === player;
        // A retried feed rejoins a partner requested playing, as Android's
        // rejoin (#737): the partner plays on untouched.
        const other = side === 'A' ? 'B' : 'A';
        const rejoin = this.retrying[side] && this.attached(other) && this.slots[other].current?.observe().paused === false;
        let refused = false;
        if (rejoin) {
          // As Android's playReadyFeeds, it waits while that partner buffers
          // (the core's rejoin_waits; a prepared web feed that is not playing
          // is loading or seeking, #1495).
          const waits = () => this.attached(other) && this.core.rejoinWaits(this.sample(other), true);
          if (waits()) {
            this.moveStatus({ kind: 'waitingToRejoin' });
            do {
              await new Promise(resolve => setTimeout(resolve, this.core.playbackLimits().viewerTickMs));
              if (!mine()) return 'cancelled';
              if (playRun !== this.playGeneration) return 'completed';
            } while (waits());
          }
          // Android plays only a prepared (ready) feed; then the core's
          // rejoin_ready decides, as Android's rejoin, and a feed that may not
          // rejoin stays paused while its partner plays on (#1495).
          const limits = this.core.playbackLimits();
          const media = await untilMediaReady(player, mine, limits.restoreReadyMs, limits.viewerTickMs);
          if (!mine()) return 'cancelled';
          if (playRun !== this.playGeneration) return 'completed';
          refused = media !== 'ready' || !this.core.rejoinReady(this.sample(side), this.sample(other));
        }
        if (refused) this.autoPlayed('failed');
        else {
          outcome = await player.play();
          if (!mine()) return 'cancelled';
          if (playRun !== this.playGeneration) return 'completed';
          this.autoPlayed(outcome, rejoin);
        }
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
  // Play cancels a Timing step or move that holds the feeds first (#1599).
  // `only` limits Play to those feeds; another starts itself, as a retried
  // feed rejoins (prepareFeed).
  async play(restoring = false, only: readonly Side[] = SIDES): Promise<CommandResult> {
    if (this.mode !== 'viewer' || restoring && this.timing || !restoring && this.offsetRun?.loading) return 'unavailable';
    // A building delay's offset command ends with the build itself (#618).
    if (!restoring) { this.cancelBursts({ kind: 'play' }); this.offsetRun?.skipStartup(); if (!this.build) this.offsetRun?.cancelPending(); }
    this.desiredPlaying = true; this.offsetDeferredPlay = false;
    const run = ++this.playGeneration, generation = this.generation;
    this.pendingPlay = run;
    this.publish();
    this.playStatusLeft = undefined;
    let update: PlayUpdate;
    // Play runs again for the feeds left once stale ones are retired.
    do {
      const players = only.filter(side => this.attached(side)).map(side => ({ side, player: this.slots[side].current! }));
      const step = await this.runPlay(players, only, !restoring && this.timingBusy(),
        () => generation === this.generation && run === this.playGeneration);
      if (step === 'superseded') return 'cancelled';
      if (step === 'ended') return this.playEnded('unavailable');
      update = step;
    } while (update.action.kind === 'restart');
    const { state, action } = update;
    if (action.kind === 'finish' && action.played) return this.playEnded('completed');
    if (update.status?.kind === 'notReadyForPlay' || update.status?.kind === 'noPlayableFeeds' && !state.stale.length) {
      // Android's refused Play clears its intent; a feed still preparing keeps it.
      if (update.status.kind === 'notReadyForPlay' && !SIDES.some(side => this.preparing[side] !== undefined)) this.desiredPlaying = false;
      return this.playEnded('unavailable');
    }
    this.desiredPlaying = false;
    return this.playEnded(state.refusal === 'refused' && SIDES.some(side => this.results[side] === 'blocked') ? 'blocked' : 'failed');
  }

  private playEnded(result: CommandResult): CommandResult {
    this.pendingPlay = undefined; this.status = result;
    this.reconcileBlockedPlay();
    this.publish();
    return result;
  }

  // Carries out Play's steps, the shared core's as Android's (playNext,
  // #1558), until it is over or starts again: "superseded" once a newer command
  // took over while the players answered, "ended" when no feed was left to
  // play by then. Everything before they are asked to play runs at once,
  // inside the user's gesture. `busy`: a Timing step or move holds the feeds.
  private async runPlay(players: { side: Side; player: PlayerSession }[], only: readonly Side[], busy: boolean,
    current: () => boolean): Promise<PlayUpdate | 'superseded' | 'ended'> {
    const mode = this.observe().transportMode;
    const find = (side: FeedSide) => players.find(entry => entry.side === webSide(side))?.player;
    const admitted = () => this.admits(players.map(({ player }) => player));
    const pause = (hold: () => boolean) => {
      if (busy) this.cancelHeld();
      const held = hold();
      this.playStatusLeft = pauseStatus(this.core, held, mode);
      return held;
    };
    let update = this.core.playNext(null, { kind: 'start', mode, admitted: admitted(), busy, checkLiveWindow: true, isolates: true });
    for (;;) {
      const { state, action } = update;
      if (update.adjustmentValid !== null) {
        this.adjustmentValid = update.adjustmentValid;
        // A feed resumed alone drops the pair's offset (#618).
        if (action.kind === 'seek') this.offsetRun?.resumedFromOldest();
      }
      if (update.status) this.playStatusLeft = update.status;
      let event: PlayEvent;
      switch (action.kind) {
        // This Play goes on, so it stays the requested state and the latest command.
        case 'cancelPending': event = { kind: 'canceled', held: pause(() => this.pauseFeeds()) }; break;
        case 'read': event = { kind: 'read', feeds: this.playSamples(players) }; break;
        case 'admit': {
          const stale = state.step === 'isolateAdmitting' ? state.stale[state.done] : undefined;
          event = { kind: 'admitted', current: true, admitted: stale === undefined ? admitted() : this.admits([find(stale)]) };
          break;
        }
        case 'seek': {
          const sought = this.seekFeed(webSide(action.side), action.targetMs);
          event = { kind: 'sought', outcome: sought.kind === 'sought' ? sought.outcome : 'unavailable',
            targetMs: sought.kind === 'sought' ? sought.targetMs : null, current: true, admitted: admitted() };
          break;
        }
        // The feed fails as Android's LIVE_WINDOW_EXPIRED and stops playing.
        case 'isolate': {
          const side = webSide(action.side);
          this.liveWindowExpired[side] = true; this.results[side] = 'failed';
          try { find(action.side)?.pause(); } catch {}
          this.publish();
          event = { kind: 'isolated', isolated: true, remaining: only.some(other => this.attached(other)) };
          break;
        }
        // A browser has no audio focus to request.
        case 'focus': event = { kind: 'focused', granted: true }; break;
        case 'play': {
          const played = await this.playFeeds(players, current);
          if (played === 'superseded' || played === 'ended') return played;
          event = { kind: 'played', accepted: played === 'accepted' };
          break;
        }
        case 'pause': event = { kind: 'paused', held: pause(() => this.hold()) }; break;
        case 'restart': case 'finish': return update;
      }
      update = this.core.playNext(state, event);
    }
  }

  // Asks every feed to play at once: whether all accepted, as soon as one
  // refuses. A feed that failed or was replaced meanwhile did not refuse.
  private async playFeeds(players: { side: Side; player: PlayerSession }[], current: () => boolean):
    Promise<'accepted' | 'refused' | 'superseded' | 'ended'> {
    let completed = false;
    const accepted = await Promise.all(players.map(async ({ side, player }) => {
      const outcome = await player.play();
      if (!current() || this.slots[side].current !== player || outcome === 'cancelled') return;
      const refused = outcome !== 'completed' && player.observe().state === 'ready';
      // A refused feed stays prepared, as Android's.
      if (!refused || outcome === 'blocked') this.results[side] = outcome;
      if (outcome === 'completed') completed = true;
      if (refused) throw new Error('Play refused.');
    })).then(() => true, () => false);
    return !current() ? 'superseded' : !accepted ? 'refused' : completed ? 'accepted' : 'ended';
  }

  // Both feeds as Play's checks read them. A paused browser element may hold
  // back buffering until it plays, so a feed counts as ready for Play unless
  // it is seeking (Media3's paused player keeps buffering and is ready).
  private playSamples(players: readonly { side: Side; player: PlayerSession }[]): FeedSample[] {
    const samples = this.samples(players.map(({ side }) => side));
    for (const { side, player } of players) {
      const sample = samples[side];
      if (sample) samples[side] = { ...sample, ready: !player.observe().seeking };
    }
    return feedSamples(samples);
  }

  // The Status line the latest Play left, as Android's Play.
  get lastPlayStatus(): ViewerStatus | undefined { return this.playStatusLeft; }

  pause(): boolean {
    this.cancelBursts({ kind: 'pause' });
    this.offsetRun?.skipStartup();
    // Pause cancels a held Timing step, move or Back to live, as on Android,
    // and a building delay: its held feed returns to its previous
    // relationship and both stay paused (#618).
    if (this.move) this.endMove(this.move);
    const ended = this.endDelayBuild('pause');
    this.cancelHeld();
    const held = this.hold();
    this.pauseStatusLeft = held && ended?.canceled ? ended.status : undefined;
    this.savePositions(true);
    return held;
  }
  // The Status line the latest Pause left when it canceled a building
  // delay (#618), as Android's NativeMixedPair.pause.
  get lastPauseStatus(): ViewerStatus | undefined { return this.pauseStatusLeft; }

  private hold(): boolean {
    this.desiredPlaying = false; this.offsetDeferredPlay = false;
    return this.holdFeeds();
  }

  // Pauses both feeds without changing the requested play state.
  private holdFeeds(): boolean {
    ++this.playGeneration;
    const held = this.pauseFeeds();
    this.publish();
    return held;
  }
  private pauseFeeds(): boolean {
    let held = true;
    for (const side of SIDES) {
      try { this.slots[side].current?.pause(); } catch { held = false; }
    }
    return held;
  }

  // Ends the Timing step, marked alignment or move that holds the feeds, as
  // Android's NativeMixedPair.pause: its seeks stay where they went. A
  // building delay's held feed returns to its previous relationship (#618).
  private cancelHeld(): void {
    if (this.move) this.endMove(this.move);
    this.endDelayBuild('pause');
    const timing = this.timing;
    if (!timing) return;
    this.timing = undefined; ++this.settlements; timing.canceled = true;
    const { adjustmentValid } = this.core.timingStepNext(timing.state, { kind: 'canceled' });
    if (adjustmentValid !== null) this.adjustmentValid = adjustmentValid;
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

  // A position from the core's floating_from_drag or a test; the core's
  // bounds keep it within 0 to 1, as Android's placeFloating.
  moveFloating(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    this.floating = { x, y };
    this.publish();
  }

  toggleFitVideo(): void {
    if (this.mode !== 'viewer') return;
    this.fitVideo = !this.fitVideo;
    this.publish();
  }

  async advance(side: Side, stepMs: number): Promise<CommandResult> {
    if (this.qualitySave) return 'unavailable';
    if (this.mode !== 'viewer' || !this.core.viewerTimingStepsMs().some((value) => value === stepMs)) return 'unavailable';
    const delta = side === 'A' ? stepMs : -stepMs;
    // While a delay builds, a step adds to or reduces it (#618).
    if (this.build) return this.adjustDelayBuild(this.build, delta);
    if (this.timing || this.move) return 'unavailable';
    // An Advance replaces the last Mark's alignment message.
    this.markMessage = null; ++this.markGeneration;
    // A settled Advance updates the pair's remembered offset (#897).
    if (this.offsetRun?.busy) return 'unavailable';
    this.cancelBursts({ kind: 'timingAdjustment' });
    this.offsetRun?.timingRequested();
    const token = this.offsetBound(), session = this.offsetRun?.session;
    const command = token && session?.planManual(token, delta);
    if (token && session && !command) { this.publish(); return 'unavailable'; }
    return this.adjust('nudge', delta, command || undefined);
  }

  // Turns the remembered pair offset on or off, as Android's Offset control.
  async setOffsetEnabled(enabled: boolean): Promise<CommandResult> {
    if (this.mode !== 'viewer' || this.timing || this.move || this.build || this.qualitySave || this.offsetRun?.busy) return 'unavailable';
    const token = this.offsetBound(), run = this.offsetRun, session = run?.session;
    if (!token || !run || !session) return 'unavailable';
    this.cancelBursts({ kind: 'offsetToggle' });
    run.timingRequested();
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
    const settled = !this.timing && !this.move && !this.build && !this.qualitySave && this.desiredPlaying && !run.busy &&
      !SIDES.some((side) => this.preparing[side] !== undefined);
    const ready = SIDES.every((side) => mediaReady(this.slots[side].current));
    if (session) {
      run.saveIfNeeded();
      const token = this.offsetBound();
      const now = Math.round(performance.now());
      if (token) {
        const a = this.slots.A.current?.observe(), b = this.slots.B.current?.observe();
        if (!this.timing && !this.move && !this.build && !run.busy && session.state.enabledApplied) run.estimate.remember(this.sample('A'), this.sample('B'), now);
        // The shared core decides this pass (#1308, Android's
        // processPairOffset): whether a settled offset whose feeds later
        // moved on their own is watched and restored (OFFSET_RECOVERY), with
        // the same marked alignment, and how the saved offset starts. A
        // restore deferred because it has to build delay waits for both to
        // play (#618). The web has no advertisement signal or timeline
        // correction.
        const step = this.core.pairOffsetRestoreStep({ allowStartup: true, desiredPlaying: this.desiredPlaying, playbackActive: true,
          explicitPlaybackHeld: false, pairBusy: this.timing !== undefined || this.move !== undefined || this.build !== undefined, sessionBusy: run.busy,
          enabledApplied: session.state.enabledApplied, baselineLost: run.baselineLost, skipStartup: run.startupSkipped,
          allPrepared: this.prepared.A && this.prepared.B && !SIDES.some(side => this.preparing[side] !== undefined),
          anyFailed: SIDES.some(side => this.feedFailed(side)), feedsReady: ready,
          feedsPlaying: [a, b].every((value) => value?.state === 'ready' && !value.paused), restoreAwaitsPlay: run.restoreAwaitsPlay });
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
  // both feeds hold until every target settles. A pair its providers no
  // longer admit then pauses both, as Android's poll. If both were playing,
  // they resume through the shared core's resume transaction
  // (transaction_resume_next, Android's resumeTiming), which proves each
  // target still stands; the pair stays paused after a failure. A restore
  // whose feeds were not both playing instead lets its held joining feed
  // play once it settles.
  //
  // A saved offset's restore, the Offset control and a recovery are marked
  // alignments, so they leave Mark's Status lines, as Android's
  // dispatchPairOffset does through alignRelative; an Advance or Mark the
  // viewer asked for is worded by the viewer itself.
  private async adjust(kind: 'nudge' | 'align', deltaMs: number, command?: PairOffsetCommand, restore = false): Promise<CommandResult> {
    const reports = command !== undefined && command.origin !== 'MANUAL';
    const pending = this.adjustHeld(kind, deltaMs, command, restore, reports), attempt = this.attempt;
    const result = await pending;
    const status = reports ? markStatus(this.core, result, attempt) : undefined;
    if (status) this.moveStatus(status);
    return result;
  }

  private async adjustHeld(kind: 'nudge' | 'align', deltaMs: number, command: PairOffsetCommand | undefined, restore: boolean,
    reports: boolean): Promise<CommandResult> {
    const run = this.offsetRun;
    const settle = (outcome: CommandResult, accepted: boolean) => {
      if (!command || !run?.session) return;
      run.session.settle(command, outcome === 'completed' ? 'completed' : accepted ? 'uncertain' : 'refused');
      run.saveIfNeeded();
    };
    const attempt: TimingAttempt = this.attempt = { kind, deltaMs, planned: 'unavailable', delayLimited: false, availableMs: null, held: false };
    this.buildPlan = undefined;
    // A saved-offset command was dispatched (Android's dispatchPairOffset);
    // a deferred restore says so below.
    if (command && command.origin !== 'MANUAL') run?.dispatched(false);
    const a = this.slots.A.current, b = this.slots.B.current;
    if (!a || !b || a.observe().state !== 'ready' || b.observe().state !== 'ready') {
      settle('unavailable', false); this.publish(); return 'unavailable';
    }
    // A pair offset command adds what the core's rule says to the requested
    // total: a recovery restores the relationship and adds nothing.
    const requestedDeltaMs = !Number.isSafeInteger(deltaMs) ? NaN : command ?
      this.core.pairOffsetRequestedDeltaMs(command.origin.toLowerCase() as PairOffsetCommandOrigin, deltaMs) : deltaMs;
    if (!Number.isSafeInteger(deltaMs) || !Number.isSafeInteger(this.adjustment + requestedDeltaMs)) {
      this.status = 'invalid'; settle('invalid', false); this.publish(); return 'invalid';
    }
    if (deltaMs === 0) {
      run?.estimate.clear(); attempt.planned = 'noChange';
      settle('completed', false); this.publish();
      if (restore && this.desiredPlaying) this.joinPlay();
      return 'completed';
    }
    // Whether both feeds' providers still admit them (Android's
    // timingAdmitted). A pair no longer admitted is not planned and nothing
    // changes, as on Android.
    const admitted = () => this.admits([a, b]);
    if (!admitted()) { settle('cancelled', false); this.publish(); return 'cancelled'; }
    // The step's checks and steps are the shared core's (timing_step_next,
    // #1377), as Android's shiftRelative and alignRelative; one that needs
    // more recorded history than a live feed's rewind buffer holds may build
    // a delay instead (#618). The held step resumes only when both feeds
    // were playing (NativeMixedPair's resume); a restore keeps the requested
    // play state otherwise, and its held joining feed starts after it.
    const sampled = () => {
      const samples = this.samples(SIDES);
      for (const side of SIDES) {
        const sample = samples[side];
        if (sample) samples[side] = { ...sample, playRequested: this.desiredPlaying && sample.playRequested };
      }
      return feedSamples(samples);
    };
    let update = this.core.timingStepNext(null, { kind: 'start', movement: kind === 'nudge' ? { kind: 'nudge', deltaMs } :
      { kind: 'align', deltaMs, requestedDeltaMs }, feeds: sampled(), requestedMs: this.adjustment,
    adjustmentValid: this.adjustmentValid, delayBuild: true });
    // A selected Timing step is checked again on fresh samples.
    if (update.action.kind === 'sample') update = this.core.timingStepNext(update.state, { kind: 'sampled', feeds: sampled(), admitted: admitted() });
    const plans = (state: TimingStepState) => {
      const nudge = state.nudge, alignment = state.alignment;
      if (nudge) attempt.planned = nudge.outcome === 'selected' ? 'requested' : nudge.outcome === 'noFullStep' ? 'outsideWindow' : nudge.outcome;
      if (alignment) {
        attempt.planned = alignment.outcome; attempt.delayLimited = alignment.delayLimited; attempt.availableMs = alignment.availableMagnitudeMs;
      }
    };
    plans(update.state);
    this.buildPlan = update.state.delayBuild ?? undefined;
    if (update.action.kind === 'buildDelay') return this.startDelayBuild(update.action.plan, update.action.requestedMs, attempt, command);
    if (update.action.kind !== 'hold') {
      const outcome = update.action.kind === 'finish' ? update.action.outcome : undefined;
      if (outcome?.status) attempt.status = outcome.status;
      if (kind === 'nudge') attempt.delayLimited = outcome?.status?.kind === 'delayLimited';
      const refused = refusal(update.state, outcome?.result);
      // #618: a saved-offset restore that has to build delay can't while a
      // feed is still paused at startup. Nothing moved: it is planned again
      // once both feeds play, instead of being dropped.
      const deferred = command?.origin === 'STARTUP' && this.buildPlan?.outcome === 'notPlaying';
      if (deferred && command) { run?.dispatched(true); run?.deferRestore(command); }
      this.status = refused; if (!deferred) settle(refused, false); this.publish();
      // A refused restore lets the held joining feed play, unless the offset
      // is now unconfirmed: then playback waits for Play (OFFSET_UNCONFIRMED).
      if (restore && run?.session?.state.appliedOffsetMs !== null) { if (this.desiredPlaying) this.joinPlay(); }
      else if (restore) this.hold();
      return refused;
    }
    const owned: TimingOwner = { state: update.state, canceled: false,
      withdrawsPlay: this.core.timingStepWithdrawsPlay(command ? command.origin.toLowerCase() as PairOffsetCommandOrigin : null) };
    const generation = this.generation;
    const resume = restore || update.state.resume;
    this.timing = owned;
    // A retry of either feed supersedes the adjustment as it starts.
    const runs = { ...this.feedRuns };
    const current = () => this.generation === generation && this.timing === owned &&
      this.slots.A.current === a && this.slots.B.current === b && SIDES.every(side => this.feedRuns[side] === runs[side]);
    let accepted = false, outcome: CommandResult = 'failed', resumed = false, heldPlay = this.playGeneration;
    let dispatchedAt = performance.now();
    const check = (): TransportCheck => ({ current: current(), admitted: admitted(),
      elapsedMs: Math.max(0, Math.floor(performance.now() - dispatchedAt)) });
    try {
      for (;;) {
        owned.state = update.state;
        plans(update.state);
        if (update.adjustmentValid !== null && current()) { this.adjustmentValid = update.adjustmentValid; this.publish(); }
        const action = update.action;
        let event: TimingStepEvent;
        switch (action.kind) {
          case 'hold':
            if (!(resume ? this.holdFeeds() : this.hold())) { this.status = 'failed'; settle('failed', false); return 'failed'; }
            attempt.held = true;
            // A Pause after the hold ends the resume, as on Android.
            heldPlay = this.playGeneration;
            event = { kind: 'held', feeds: feedSamples(this.samples(SIDES)), admitted: current() && admitted() };
            break;
          case 'readTarget':
            event = current() ? { kind: 'targetRead', sample: this.sample(webSide(action.side)), admitted: admitted() } : { kind: 'lost' };
            break;
          case 'seek': {
            // An attempted movement supersedes the retry estimate's relationship.
            run?.estimate.clear();
            const reply = this.seekFeed(webSide(action.side), action.targetMs);
            if (reply.kind === 'sought' && reply.outcome !== 'unavailable') accepted = true;
            event = current() && reply.kind === 'sought' ? reply : { kind: 'lost' };
            break;
          }
          case 'settle':
            if (!current()) { event = { kind: 'lost' }; break; }
            // The ledger takes the movement once every target was accepted.
            this.adjustment = action.requestedMs;
            if (action.adjustmentValid !== null) this.adjustmentValid = action.adjustmentValid;
            dispatchedAt = performance.now();
            // Android's alignRelative words the hold once every seek is dispatched.
            if (reports) this.moveStatus(action.status);
            this.publish();
            event = { kind: 'settlePoll', check: check() };
            break;
          case 'settleRead':
            event = { kind: 'settleRead', feeds: feedSamples(this.samples(SIDES)), replaced: [], check: check() };
            break;
          case 'settleWait':
            await new Promise(resolve => setTimeout(resolve, this.core.playbackLimits().viewerTickMs));
            event = { kind: 'settlePoll', check: check() };
            break;
          case 'resume': {
            attempt.status = action.status;
            const resuming = () => current() && this.desiredPlaying && this.playGeneration === heldPlay;
            const ended = await this.resumeTransaction(action.start, resuming, dispatchedAt, admitted, status => { attempt.status = status; });
            if (!current() || ended === 'abandoned') { settle('cancelled', true); return 'cancelled'; }
            resumed = ended === 'resumed';
            outcome = resumed ? 'completed' : 'failed';
            if (resumed) this.recordSettlement(action.settlementDeltaMs);
            this.status = outcome; settle(outcome, true);
            return outcome;
          }
          case 'settled':
            attempt.status = action.status;
            this.recordSettlement(action.settlementDeltaMs);
            this.status = outcome = 'completed'; settle(outcome, true);
            return outcome;
          case 'finish': {
            if (!current()) { settle('cancelled', accepted); return 'cancelled'; }
            const ended = action.outcome;
            // Both stay held; the status is the step's, or the hold's.
            if (ended.pause) this.holdFeeds();
            attempt.status = ended.status ?? (ended.held ? { kind: 'paused' } : undefined);
            this.status = outcome = ended.dispatched ? 'failed' : 'unavailable'; settle(outcome, accepted);
            return outcome;
          }
          default:
            this.status = 'failed'; settle('failed', accepted);
            return 'failed';
        }
        update = this.core.timingStepNext(update.state, event);
      }
    } catch {
      if (!current()) { settle('cancelled', accepted); return 'cancelled'; }
      this.status = 'failed';
      outcome = 'failed'; settle(outcome, accepted);
      return 'failed';
    } finally {
      const owner = current();
      if (this.timing === owned) { this.timing = undefined; ++this.settlements; }
      this.applyQuality();
      if (owner) {
        if (restore && !resumed) {
          // After a restore the pair plays, as on Android, unless the offset
          // is now unconfirmed: then playback waits for Play (OFFSET_UNCONFIRMED).
          if (outcome === 'completed' || !accepted && run?.session?.state.appliedOffsetMs !== null) {
            if (this.desiredPlaying) this.joinPlay();
          } else { this.desiredPlaying = false; this.offsetDeferredPlay = false; }
        } else if (!restore && !resumed) { this.desiredPlaying = false; this.offsetDeferredPlay = false; }
      } else if (!owned.canceled && this.generation === generation && this.timing === undefined && this.desiredPlaying && !this.offsetDeferredPlay) {
        // A retry replaced a held feed, which ends the adjustment unsettled:
        // its hold is released and the pair plays on as requested. The
        // replacement joins as any retried feed does, after the saved
        // offset's restore when it waits for one. Only the feeds this
        // adjustment held are played here: the replacement may already be
        // ready but still moving to its restored position, and Play refuses
        // a seeking feed, which would leave the partner held (#1456).
        const held = SIDES.filter(side => this.slots[side].current === (side === 'A' ? a : b));
        if (held.length) void this.play(true, held);
      }
      this.publish();
    }
  }

  // Android's recordSettlement: the next revision with the movement applied.
  private recordSettlement(deltaMs: number): void {
    const revision = (this.timingSettlement?.revision ?? 0) + 1;
    if (Number.isSafeInteger(revision)) this.timingSettlement = { revision, deltaMs };
  }

  // ---- Building delay (#618, #973), as Android's NativeMixedPair ----

  // A Timing step or alignment that needs more history than the live feed's
  // rewind buffer holds builds the rest: the shared core holds the feed to
  // delay on the oldest frame its history reaches while the other feed and
  // its audio play on, and resumes it once the shortfall is built
  // (delayBuildNext, #1558). Its pair offset command settles when the build
  // is applied, or ends with it.
  private async startDelayBuild(plan: DelayBuildPlan, requestedMs: number, attempt: TimingAttempt,
    command: PairOffsetCommand | undefined): Promise<CommandResult> {
    const run = this.offsetRun;
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    const build: DelayBuild = { state: undefined as unknown as DelayBuildState, players: { A: this.slots.A.current, B: this.slots.B.current },
      runs: { ...this.feedRuns }, generation: this.generation, ended, end, stepping: false };
    // Nothing is held yet: the feeds are the step's own.
    const owns = this.buildOwns(build);
    let update = this.core.delayBuildNext(null, { kind: 'start', plan, requestedMs, adjustmentMs: this.adjustment,
      check: { current: owns, admitted: owns && this.admits([build.players.A, build.players.B]), nowMs: Math.floor(performance.now()) } });
    if (update.action.kind === 'hold') {
      attempt.held = true;
      // A held feed is the build's: other commands wait for it, and Pause or
      // Play cancels it.
      build.state = update.state; this.build = build;
      run?.estimate.clear();
    }
    update = await this.driveDelayBuild(build, update, status => { attempt.status = status; });
    if (update.action.kind !== 'building' || this.build !== build) {
      if (this.build === build) this.detachBuild(build);
      build.end();
      if (command && run?.session) {
        run.session.settle(command, attempt.held ? 'uncertain' : 'refused');
        run.saveIfNeeded();
      }
      this.status = 'unavailable'; this.publish();
      return 'unavailable';
    }
    if (command) run?.buildStarted(command);
    this.scheduleBuildPoll(build);
    this.status = 'completed'; this.publish();
    return 'completed';
  }

  // Whether the build still owns its feeds and their providers admit them.
  private buildCheck(build: DelayBuild): () => DelayBuildCheck {
    return () => {
      const current = this.buildOwns(build) && this.build === build;
      return { current, admitted: current && this.admits([build.players.A, build.players.B]), nowMs: Math.floor(performance.now()) };
    };
  }
  private buildOwns(build: DelayBuild): boolean {
    return this.mode === 'viewer' && this.generation === build.generation &&
      SIDES.every(side => this.slots[side].current === build.players[side] && this.feedRuns[side] === build.runs[side]);
  }

  // Carries out a build's steps until it waits or is over, as Android's
  // driveDelayBuild. `report` takes its Status lines (later ones, by default,
  // as a move's). A step taken over by a newer one stops here.
  private async driveDelayBuild(build: DelayBuild, first: DelayBuildUpdate,
    report: (status: ViewerStatus) => void = status => this.moveStatus(status), ending = false): Promise<DelayBuildUpdate> {
    const check = ending ? (): DelayBuildCheck => ({ current: true, admitted: true, nowMs: Math.floor(performance.now()) }) : this.buildCheck(build);
    let update = first;
    for (;;) {
      build.state = update.state;
      if (update.end) this.delayBuildEnded(build, update.end);
      if (update.adjustmentMs !== null) this.adjustment = update.adjustmentMs;
      if (update.adjustmentValid !== null) this.adjustmentValid = update.adjustmentValid;
      if (update.settlementDeltaMs !== null) {
        this.recordSettlement(update.settlementDeltaMs);
        const run = this.offsetRun;
        run?.buildCompleted(update.settlementDeltaMs);
        run?.saveIfNeeded();
      }
      if (update.status && this.mode === 'viewer') report(update.status);
      const action = update.action;
      let event: DelayBuildEvent;
      switch (action.kind) {
        case 'hold': {
          let held = true;
          try { this.slots[webSide(action.side)].current?.pause(); } catch { held = false; }
          this.publish();
          event = { kind: 'held', held, check: check() };
          break;
        }
        case 'read':
          event = { kind: 'read', feeds: feedSamples(this.samples([webSide(action.held), webSide(action.peer)])), check: check() };
          break;
        case 'seek': {
          const sought = this.seekFeed(webSide(action.side), action.targetMs);
          event = sought.kind === 'sought' ? { kind: 'sought', outcome: sought.outcome, targetMs: sought.targetMs, check: check() } :
            { kind: 'sought', outcome: 'unavailable', targetMs: null, check: check() };
          break;
        }
        case 'play': {
          const player = this.slots[webSide(action.side)].current;
          build.stepping = true;
          const result = player ? await player.play().catch((): CommandResult => 'failed') : 'unavailable';
          build.stepping = false;
          event = { kind: 'played', accepted: result === 'completed', check: check() };
          break;
        }
        // Both stay paused; the build already ended.
        case 'pause': event = { kind: 'paused', held: this.hold() }; break;
        default: return update;
      }
      update = this.core.delayBuildNext(update.state, event);
    }
  }

  // The build ended: completed, stopped or canceled. One that ended before
  // it was applied ends the pair offset command it carried (Android's
  // syncDelayBuild): a canceled build restored the held feed, so the applied
  // offset is unchanged; otherwise it is unknown.
  private delayBuildEnded(build: DelayBuild, end: DelayBuildEnd): void {
    if (this.build === build) this.detachBuild(build);
    build.result = end; build.end();
    if (!end.completed) this.offsetRun?.delayBuildEnded(end.restored, statusText(this.core, end.status));
    this.publish();
  }
  // Leaving the viewer drops a build with its feeds.
  private dropBuild(): void {
    const build = this.build;
    if (build) { this.detachBuild(build); build.end(); }
  }
  private detachBuild(build: DelayBuild): void {
    if (this.build !== build) return;
    this.build = undefined; ++this.settlements;
    clearTimeout(this.buildTimer); this.buildTimer = undefined;
  }

  private scheduleBuildPoll(build: DelayBuild): void {
    clearTimeout(this.buildTimer);
    this.buildTimer = setTimeout(() => void this.pollDelayBuild(build), this.core.playbackLimits().viewerTickMs);
  }
  private async pollDelayBuild(build: DelayBuild): Promise<void> {
    this.buildTimer = undefined;
    if (this.build !== build) return;
    // A feed replaced under the build ends its coordination, as Android's detach.
    if (!this.buildOwns(build)) { this.endDelayBuild('coordinationEnded'); return; }
    await this.driveDelayBuild(build, this.core.delayBuildNext(build.state, { kind: 'poll', check: this.buildCheck(build)() }));
    if (this.build === build) { this.scheduleBuildPoll(build); this.publish(); }
  }

  // A Timing step while a delay builds adjusts it (user, 2026-11-25): one
  // that holds the feed further behind adds to it, an opposite one reduces
  // it. The pending offset command follows, so the net change is what is
  // applied and saved on resume (Android's adjustDelayBuild).
  private async adjustDelayBuild(build: DelayBuild, deltaMs: number): Promise<CommandResult> {
    const run = this.offsetRun, session = run?.session;
    // Not while a feed is being asked to play: the step would be lost.
    if (build.stepping) return 'unavailable';
    if (run && session && !run.adjustPending(deltaMs)) { this.publish(); return 'unavailable'; }
    const update = await this.driveDelayBuild(build, this.core.delayBuildNext(build.state, { kind: 'adjust', stepMs: deltaMs,
      feeds: feedSamples(this.samples(SIDES)) }));
    const adjusted = update.action.kind === 'adjusted' && (update.action.adjustment === 'added' || update.action.adjustment === 'reduced');
    // A refused step leaves the build and its command as they were.
    if (!adjusted && run && session) run.adjustPending(-deltaMs);
    if (update.action.kind === 'adjusted' && update.action.resume && this.build === build) {
      clearTimeout(this.buildTimer); void this.pollDelayBuild(build);
    }
    this.publish();
    return adjusted ? 'completed' : 'unavailable';
  }

  // Ends a build without applying it; one already resuming at its target is
  // complete instead. Its result, as far as it is known at once: only a
  // refused move's restore plays the held feed on afterwards.
  private endDelayBuild(ending: DelayBuildEnding): DelayBuildEnd | undefined {
    const build = this.build;
    if (!build) return undefined;
    const feeds = ending === 'backToLive' || ending === 'coordinationEnded' ? [] : feedSamples(this.samples(SIDES));
    this.detachBuild(build);
    void this.driveDelayBuild(build, this.core.delayBuildNext(build.state, { kind: 'cancel', ending, feeds }), undefined, true);
    return build.result;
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
  private timingBusy(): boolean { return this.timing !== undefined || this.move !== undefined || this.build !== undefined; }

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
    // The shared core's receipt (#1377), as Android's: the alignment waits
    // for the pair's next timing settlement with exactly its movement.
    const receipt = this.core.markReceipt(this.timingSettlement ?? null, adjustment);
    let result: Promise<CommandResult> | undefined;
    let outcome: SeekOutcome | null = null;
    let attempt: TimingAttempt | undefined;
    if (adjustment !== null && adjustment !== 0) {
      result = this.requestAlignment(adjustment);
      attempt = this.attempt;
      outcome = this.lastTiming?.planned ?? 'unavailable';
    }
    this.markMessage = this.core.markAlignment(offset, outcome);
    const dispatch = receipt && adjustment !== null ? this.core.markDispatch(adjustment, outcome, false) : 'drop';
    // A zero gap needs no seek; the marks clear at once.
    if (dispatch === 'cleared') { this.clearMarks(); this.markMessage = 'notNeededCleared'; }
    this.publish();
    if (!result) return adjustment === 0 ? 'completed' : 'unavailable';
    const settled = await result;
    // The marks clear once the alignment's own settlement is observed.
    if (dispatch === 'await' && receipt) {
      const check = () => {
        const current = generation === this.markGeneration && this.marks?.a != null && this.marks.b != null && this.attempt === attempt;
        const value = this.core.markReceiptCheck(receipt, current, this.timingBusy(), this.timingSettlement ?? null);
        if (value === 'applied') {
          this.clearMarks(); this.markMessage = 'applied';
          this.publish();
        }
        return value;
      };
      // An alignment that builds a delay settles once the build is applied (#618).
      if (check() === 'wait' && this.build) void (async () => {
        for (let build = this.build; build; build = this.build) {
          await build.ended;
          if (check() !== 'wait') return;
        }
      })();
    }
    return settled;
  }

  // A marked alignment, saved as a manual adjustment of the pair's offset.
  private requestAlignment(deltaMs: number): Promise<CommandResult> {
    this.attempt = undefined;
    if (this.qualitySave || this.offsetRun?.busy) return Promise.resolve('unavailable');
    this.cancelBursts({ kind: 'markAlignment' });
    this.offsetRun?.timingRequested();
    const token = this.offsetBound(), session = this.offsetRun?.session;
    const command = token && session?.planManual(token, deltaMs);
    if (token && session && !command) return Promise.resolve('unavailable');
    return this.adjust('align', deltaMs, command || undefined);
  }

  // ---- Replay and live navigation (#655, #660), with the core's rules ----

  // Whether each feed's provider still admits its playback (the player's
  // admitted(), Android's NativeMixedPair admission): its grant and route
  // are current. A missing player is not admitted.
  private admits(players: readonly (PlayerSession | undefined)[]): boolean {
    return players.every(player => { try { return !!player && player.admitted?.() !== false; } catch { return false; } });
  }

  private sample(side: Side): TimingSample | null {
    const player = this.slots[side].current;
    return timingSample(this.core, player, mediaReady(player));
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

  // The transport bar, Start over and Live, from the shared core (#660,
  // #1376), as Android's: the bar follows a pair's primary feed, otherwise
  // the other one; Start over moves the replay alone in a replay-and-live
  // view; a single live feed without a bar keeps Live, which uses Back to live.
  private navigationState(): ViewerNavigation {
    const samples = this.samples();
    return this.core.viewerNavigation({
      feeds: this.listed().map(side => ({ side: coreSide(side), available: this.playable(side) && samples[side] !== null, sample: samples[side] })),
      primary: this.paired ? coreSide(this.primary) : null,
      replayMovesAlone: this.core.startOverMovesOnlyReplays(this.playbackKinds()),
    });
  }
  private navigation(): Pick<PairObservation, 'transport' | 'startOver' | 'liveView' | 'atLive' | 'backToLive'> {
    if (this.mode !== 'viewer') return { liveView: false, atLive: false, backToLive: { A: undefined, B: undefined } };
    const navigation = this.navigationState(), { liveView, atLive } = navigation;
    const target = (bar: ViewerTransportBar | null): TransportTarget | undefined => bar ? { side: webSide(bar.side), ...bar.target } : undefined;
    const transport = target(navigation.transport), startOver = target(navigation.startOver);
    const backToLive: Record<Side, boolean | undefined> = { A: undefined, B: undefined };
    // As Android: offered for each live feed, enabled while the shared
    // core's catch-up plan for it is requested.
    for (const side of this.listed()) {
      const sample = this.playable(side) ? this.sample(side) : null;
      if (sample?.live) backToLive[side] = this.moveAvailable() &&
        this.core.liveCatchUpPlan(feedSamples(this.samples()), coreSide(side)).kind === 'requested';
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
  // While a delay builds, a skip, Live or Back to live cancels it instead of
  // waiting (#618).
  private moveAvailable(): boolean {
    return this.mode === 'viewer' && !this.timing && !this.qualitySave && !this.move &&
      (this.build !== undefined ? this.offsetRun?.loading !== true : this.offsetRun?.busy !== true);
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
    this.cancelBursts({ kind: 'live', moved: moved(result.plan), keepsOffset: result.plan.keepsOffset });
    if (moved(result.plan) && !result.plan.keepsOffset) this.offsetDropped('live');
    return result;
  }
  // Start over (#655 part 2): back to the earliest feed's start, keeping a
  // pair's offset; with a live feed only the replay moves to 0:00 and the
  // offset is dropped (2026-12-02). It forgets the remembered positions.
  startOver(): PairMove {
    const onlyReplays = this.core.startOverMovesOnlyReplays(this.playbackKinds());
    const result = onlyReplays ? this.moveTogether({ kind: 'replayStart' }) : this.skip(START_OVER_MS);
    if (onlyReplays) this.cancelBursts({ kind: 'replayStartOver', moved: moved(result.plan), keepsOffset: result.plan.keepsOffset });
    if (moved(result.plan) || result.plan.outcome === 'noChange') this.forgetPositions(this.listed());
    if (onlyReplays && moved(result.plan) && !result.plan.keepsOffset) this.offsetDropped('replayStartOver');
    return result;
  }
  // A live feed's own Back to live (⋯ More). Its steps are the shared
  // core's (liveCatchUpNext, #1299), as Android's NativeLiveRecovery: hold
  // every participant, plan again, seek the feed to its player's own live
  // default, then poll until the participants are held ready with the feed
  // live in its window, and resume what was playing. A pair's offset is
  // dropped once the feed is sought, until the pair is reopened. Resolves to
  // the seek's plan once dispatched or refused.
  async backToLive(side: Side): Promise<SeekReply> {
    if (this.mode !== 'viewer') return UNAVAILABLE_REPLY;
    this.cancelBursts({ kind: 'backToLive' });
    // Back to live cancels a building delay (#618). It ends the pair's offset
    // anyway, so the held feed is not restored first: a restoring seek would
    // leave it buffering, which Back to live would refuse. The pair was
    // playing, so it resumes.
    const canceled = this.endDelayBuild('backToLive');
    const sides = this.listed(), owner = {}, generation = this.generation, started = performance.now();
    const players = { A: this.slots.A.current, B: this.slots.B.current };
    const busy = this.timing !== undefined || this.move !== undefined || this.qualitySave !== undefined || this.offsetRun?.busy === true;
    const available = sides.includes(side) && players[side] !== undefined;
    let claimed = false;
    const current = () => this.mode === 'viewer' && this.generation === generation && (!claimed || this.move === owner) &&
      sides.every(value => this.slots[value].current === players[value]);
    // Whether the participants' providers still admit them (Android's admission).
    const admitted = () => this.admits(sides.map(value => players[value]));
    const check = (): TransportCheck => ({ current: current(), admitted: admitted(), elapsedMs: Math.max(0, Math.floor(performance.now() - started)) });
    let held = false;
    let update = this.core.liveCatchUpNext(null, { kind: 'start', side: coreSide(side), participants: sides.map(coreSide), busy, available,
      canceledBuild: canceled?.canceled ? canceled.side : null, check: check() });
    for (;;) {
      const { state, action } = update;
      // Other commands wait while Back to live holds the feeds; Pause still cancels it.
      if (state.step === 'preflight' && current()) { this.move = owner; claimed = true; this.moveStartedAt = started; }
      if (action.kind === 'finish' && action.pause) { this.hold(); held = false; }
      if (update.status) this.moveStatus(update.status);
      let event: LiveCatchUpEvent;
      switch (action.kind) {
        case 'read': event = { kind: 'read', feeds: feedSamples(this.samples(action.sides.map(webSide))), check: check() }; break;
        case 'hold': held = true; event = { kind: 'held', held: this.holdFeeds(), check: check() }; break;
        case 'seekDefault': event = { kind: 'soughtDefault', plan: await this.seekLiveDefault(webSide(action.side), sides.length > 1), check: check() }; break;
        case 'play': {
          const player = this.slots[webSide(action.side)].current;
          const result = player ? await player.play().catch((): CommandResult => 'failed') : 'unavailable';
          if (result === 'completed') held = false;
          event = { kind: 'played', accepted: result === 'completed', check: check() }; break;
        }
        // Browsers have no audio focus to request: it is granted.
        case 'focus': event = { kind: 'focused', granted: true, check: check() }; break;
        case 'started':
          this.publish();
          this.moveTimer = setTimeout(() => void this.pollBackToLive(owner, update, started, current, admitted), this.core.playbackLimits().viewerTickMs);
          return action.plan;
        default:
          if (action.kind === 'finish' && held && current()) this.desiredPlaying = false;
          if (this.move === owner) this.endMove(owner);
          this.publish();
          return action.kind === 'finish' ? action.plan : UNAVAILABLE_REPLY;
      }
      update = this.core.liveCatchUpNext(update.state, event);
    }
  }

  // Seeks a live feed to its player's own default position, as Android's
  // seekLiveDefault: the core plans it from the feed, and its reply is that
  // plan once the player dispatched the seek.
  private async seekLiveDefault(side: Side, paired: boolean): Promise<SeekReply> {
    // A pair's requested offset no longer holds once one feed is sought.
    if (paired) this.offsetDropped('backToLive');
    const player = this.slots[side].current, sample = this.sample(side);
    if (!player || !sample) return UNAVAILABLE_REPLY;
    const plan = this.core.planLiveDefault({ positionMs: sample.positionMs, durationMs: sample.durationMs, windowStartMs: sample.windowStartMs,
      defaultPositionMs: sample.defaultPositionMs, live: sample.live, seekable: sample.seekable, canSeekDefault: sample.canSeekDefault,
      playingAd: sample.playingAd });
    if (plan.kind !== 'requested' && plan.kind !== 'clamped') return reply(plan);
    const result = await player.seekLiveDefault().catch((): CommandResult => 'failed');
    return result === 'completed' ? reply(plan) : UNAVAILABLE_REPLY;
  }

  // A started Back to live polls until the core settles it.
  private async pollBackToLive(owner: object, last: LiveCatchUpUpdate, started: number, current: () => boolean,
    admitted: () => boolean): Promise<void> {
    this.moveTimer = undefined;
    if (this.move !== owner) return;
    const check = (): TransportCheck => ({ current: current() && this.move === owner, admitted: admitted(),
      elapsedMs: Math.max(0, Math.floor(performance.now() - started)) });
    let held = true;
    let update = this.core.liveCatchUpNext(last.state, { kind: 'poll', check: check() });
    for (;;) {
      const { action } = update;
      if (action.kind === 'finish' && action.pause) { this.hold(); held = false; }
      if (update.status) this.moveStatus(update.status);
      let event: LiveCatchUpEvent;
      switch (action.kind) {
        case 'read': event = { kind: 'read', feeds: feedSamples(this.samples(action.sides.map(webSide))), check: check() }; break;
        case 'hold': held = true; event = { kind: 'held', held: this.holdFeeds(), check: check() }; break;
        case 'play': {
          const player = this.slots[webSide(action.side)].current;
          const result = player ? await player.play().catch((): CommandResult => 'failed') : 'unavailable';
          if (result === 'completed') held = false;
          event = { kind: 'played', accepted: result === 'completed', check: check() }; break;
        }
        case 'focus': event = { kind: 'focused', granted: true, check: check() }; break;
        case 'wait':
          if (check().current) this.moveTimer = setTimeout(() => void this.pollBackToLive(owner, update, started, current, admitted), this.core.playbackLimits().viewerTickMs);
          return;
        case 'resume':
          await this.resumeTransaction(action.start, () => check().current, undefined, admitted);
          this.endMove(owner); this.publish();
          return;
        default:
          if (action.kind === 'finish' && held && check().current) this.desiredPlaying = false;
          this.endMove(owner); this.publish();
          return;
      }
      update = this.core.liveCatchUpNext(update.state, event);
    }
  }

  // Ends a held move or Back to live this owner still holds.
  private endMove(owner: object): void {
    if (this.move !== owner) return;
    this.move = undefined; ++this.settlements;
    clearTimeout(this.moveTimer); this.moveTimer = undefined;
  }

  private offsetDropped(cause: PairOffsetBaselineDrop): void {
    this.adjustmentValid = false;
    this.offsetRun?.baselineDropped(cause);
  }

  // The move's steps are the shared core's (pairMoveNext, #1299), as
  // Android's NativeMixedPair.moveTogether: a pair plans while both play,
  // holds both, plans again on the held feeds and moves only if the plans
  // agree, then seeks each target in turn and returns every feed already
  // asked to its start point if one refuses. A single feed is sought at once
  // and keeps playing. This holds, seeks and reports what the players did.
  private moveTogether(movement: PairMoveKind): PairMove {
    // A skip or Live cancels a building delay (#618). One already resuming
    // at its target is complete instead.
    const resuming = this.build;
    if (resuming && !resuming.stepping) void this.driveDelayBuild(resuming, this.core.delayBuildNext(resuming.state, { kind: 'overtaken' }));
    if (!this.moveAvailable()) return { plan: UNAVAILABLE_PLAN };
    const sides = this.listed();
    if (!sides.length) return { plan: UNAVAILABLE_PLAN };
    this.offsetRun?.skipStartup();
    const hold = sides.length > 1, owner = {}, generation = this.generation;
    const players = { A: this.slots.A.current, B: this.slots.B.current };
    // A feed whose provider no longer admits it is not moved; a move that
    // loses admission loses the feeds, as Android's (timingAdmitted).
    const admitted = () => this.admits(sides.map(side => players[side]));
    if (!admitted()) return { plan: UNAVAILABLE_PLAN };
    const owns = () => this.mode === 'viewer' && this.generation === generation &&
      sides.every(side => this.slots[side].current === players[side]);
    const current = () => owns() && admitted();
    // The held feed plans from its previous relationship with the other
    // feed, so the one seek that moves it also restores it.
    const build = this.build;
    const view = (feeds: FeedSample[]) => build ? this.core.delayBuildRestoredView(build.state, feeds) : feeds;
    let update = this.core.pairMoveNext(null, { kind: 'start', movement, feeds: view(feedSamples(this.samples(sides))), hold,
      delayBuilding: build !== undefined, adjustmentValid: this.adjustmentValid });
    if (build && update.action.kind !== 'hold') {
      // A move that can't move cancels the build: the held feed returns to
      // its previous relationship and plays on.
      this.endDelayBuild('refused');
      return { plan: update.state.initial };
    }
    if (!build) return this.moveHeldTogether(update, undefined, { owner, generation, hold, sides, owns, admitted, current });
    // Unless the move returned the held feed on its own, it reports whether
    // its one seek did.
    this.detachBuild(build);
    const restored: { value: boolean | null } = { value: false };
    try {
      return this.moveHeldTogether(update, { build, restored }, { owner, generation, hold, sides, owns, admitted, current });
    } finally {
      if (restored.value !== null) void this.driveDelayBuild(build, this.core.delayBuildNext(build.state, { kind: 'moved', restored: restored.value }),
        undefined, true);
    }
  }

  private moveHeldTogether(first: PairMoveUpdate, canceling: { build: DelayBuild; restored: { value: boolean | null } } | undefined,
    move: { owner: object; generation: number; hold: boolean; sides: Side[]; owns: () => boolean; admitted: () => boolean; current: () => boolean }):
    PairMove {
    const { owner, generation, hold, sides, owns, admitted, current } = move;
    const build = canceling?.build;
    const view = (feeds: FeedSample[]) => build ? this.core.delayBuildRestoredView(build.state, feeds) : feeds;
    let update = first;
    const adjustment = () => { if (update.adjustmentValid !== null) this.adjustmentValid = update.adjustmentValid; };
    let dispatching = false;
    for (;;) {
      const action = update.action;
      let event: PairMoveEvent;
      switch (action.kind) {
        case 'hold':
          // Android's pause words a refused hold, and a pause that held a
          // pair no longer admitted.
          if (!this.holdFeeds()) {
            this.moveStatus({ kind: 'pauseRefused', scope: this.core.viewerTransportOffer(this.observe().transportMode).scope });
            event = { kind: 'holdRefused' };
          } else if (owns() && !admitted()) {
            this.hold(); this.moveStatus({ kind: 'paused' });
            event = { kind: 'holdRefused' };
          } else event = current() ? { kind: 'held', feeds: view(feedSamples(this.samples(sides))) } : { kind: 'lost' };
          break;
        case 'seek': {
          if (!action.rollback && !dispatching) {
            dispatching = true; this.moveStartedAt = performance.now();
            if (hold) this.move = owner;
          }
          if (!action.rollback && !current()) { event = { kind: 'lost' }; break; }
          adjustment();
          event = this.seekFeed(webSide(action.side), action.targetMs);
          if (!action.rollback && !current()) event = { kind: 'lost' };
          break;
        }
        case 'resumeUnmoved': {
          const result: PairMove = { plan: action.plan, reason: action.reason };
          if (!owns()) return result;
          const resumed = (value: boolean) => {
            const next = this.core.pairMoveNext(update.state, { kind: 'resumed', resumed: value });
            if (next.action.kind === 'finish' && next.action.outcome.status && generation === this.generation)
              this.moveStatus(next.action.outcome.status);
          };
          // Nothing has been sought: a canceled build's held feed is
          // restored on its own first, and both play on.
          if (canceling) {
            canceling.restored.value = null;
            void this.driveDelayBuild(canceling.build, this.core.delayBuildNext(canceling.build.state,
              { kind: 'cancel', ending: 'unmoved', feeds: feedSamples(this.samples(SIDES)) }), undefined, true);
          }
          if (action.resume || canceling) void this.play(true).then(outcome => resumed(outcome === 'completed'));
          else resumed(false);
          return result;
        }
        case 'settle':
          adjustment();
          if (canceling) canceling.restored.value = true;
          if (!current()) { event = { kind: 'lost' }; break; }
          // A canceled build's Status line says the move canceled it.
          if (canceling) this.moveStatus({ kind: 'delayBuildCanceled', cancel: 'moved' });
          this.settleMove(owner, owns, admitted, update.state);
          return { plan: action.plan };
        case 'finish': {
          adjustment();
          const outcome = action.outcome;
          if (!outcome.pause) { if (outcome.status) this.moveStatus(outcome.status); }
          else if (this.mode === 'viewer' && this.generation === generation) {
            this.hold();
            if (outcome.status) this.moveStatus(outcome.status);
          }
          this.endMove(owner);
          this.publish();
          return { plan: outcome.plan, ...(outcome.reason ? { reason: outcome.reason } : {}) };
        }
        default: return { plan: UNAVAILABLE_PLAN };
      }
      update = this.core.pairMoveNext(update.state, event);
    }
  }

  // Seeks a feed to a window position, as Android's seekToMs: the player
  // plans the seek from where it is, and its reply is the target it accepted.
  // Whether it settled is polled afterwards. A live window that follows the
  // wall clock can move the player's own reading from this one (#1911), so
  // its target is taken as the movement it accepted from this reading.
  private seekFeed(side: Side, targetMs: number): PairMoveEvent {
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
    if (plan.outcome !== 'requested' && plan.outcome !== 'clamped' || plan.targetMs === undefined ||
      plan.fromMs !== undefined && !Number.isSafeInteger(plan.fromMs)) return refused;
    const reply = plan.fromMs === undefined ? plan.targetMs : BigInt(position) + plan.targetMs - BigInt(plan.fromMs);
    let accepted = false;
    try { void player.seekRelative(deltaMs, false, () => { accepted = true; }).catch(() => {}); }
    catch { return refused; }
    if (!accepted) return refused;
    return { kind: 'sought', outcome: plan.outcome, targetMs: Number(reply) };
  }

  // A held pair's move settles by polling the shared core (pairMoveNext's
  // settle steps, as Android's pollSkip) until both feeds are held ready at
  // their targets, then resumes both through the shared resume transaction
  // if they were playing. No timing settlement is recorded: the requested
  // offset, the saved pair offset and Timing history are unchanged.
  private settleMove(owner: object, moving: () => boolean, admitted: () => boolean, settling: PairMoveState): void {
    const started = performance.now();
    let state = settling;
    const current = () => moving() && this.move === owner;
    const check = (): TransportCheck => ({ current: current(), admitted: admitted(), elapsedMs: Math.max(0, Math.floor(performance.now() - started)) });
    const poll = async () => {
      this.moveTimer = undefined;
      if (this.move !== owner) return;
      let update = this.core.pairMoveNext(state, { kind: 'settlePoll', check: check() });
      for (;;) {
        const action = update.action;
        switch (action.kind) {
          case 'settleRead':
            update = this.core.pairMoveNext(update.state, { kind: 'settleRead', feeds: feedSamples(this.samples(SIDES)), check: check() });
            continue;
          case 'settleWait':
            state = update.state; this.moveTimer = setTimeout(() => void poll(), this.core.playbackLimits().viewerTickMs);
            return;
          case 'resume':
            await this.resumeTransaction(action.start, current, started, admitted);
            break;
          case 'finish':
            if (action.outcome.pause && current()) {
              this.hold();
              if (action.outcome.status) this.moveStatus(action.outcome.status);
            }
            break;
          default: break;
        }
        this.endMove(owner); this.publish();
        return;
      }
    };
    this.publish();
    this.moveTimer = setTimeout(() => void poll(), this.core.playbackLimits().viewerTickMs);
  }

  // Resumes held feeds after a transaction: the shared core's steps
  // (transactionResumeNext, #1299), as Android's resumeTiming. Each feed is
  // read, then played in turn, A before B, each awaited. Browsers have no
  // audio focus to request, so it is granted. `admitted`: whether the feeds'
  // providers still admit them.
  // `report` takes the status it leaves (a move's, by default). Resolves to
  // how it ended.
  private async resumeTransaction(start: TransactionResumeStart, current: () => boolean, startedAt: number | undefined,
    admitted: () => boolean, report: (status: ViewerStatus) => void = status => this.moveStatus(status)):
    Promise<'resumed' | 'failed' | 'abandoned'> {
    const check = (): TransportCheck => ({ current: current(), admitted: admitted(),
      elapsedMs: startedAt === undefined ? 0 : Math.max(0, Math.floor(performance.now() - startedAt)) });
    let update = this.core.transactionResumeNext(null, { kind: 'start', start, check: check() });
    for (;;) {
      const action = update.action;
      let event: TransactionResumeEvent;
      switch (action.kind) {
        case 'read':
          event = { kind: 'read', feeds: feedSamples(this.samples(action.sides.map(webSide))), replaced: [], check: check() };
          break;
        case 'focus': event = { kind: 'focused', granted: true, check: check() }; break;
        case 'play': {
          const side = webSide(action.side), player = this.slots[side].current;
          const result = player ? await player.play().catch((): CommandResult => 'failed') : 'unavailable';
          // A Play or Pause that took over interrupts this one; the feed did not fail.
          if (player && current() && this.slots[side].current === player) this.results[side] = result;
          event = { kind: 'played', accepted: result === 'completed', check: check() };
          break;
        }
        case 'fail':
          if (!current()) return 'abandoned';
          report({ kind: 'resumeFailed', transaction: action.transaction, failure: action.failure, held: this.hold() });
          return 'failed';
        case 'finish': {
          if (!current()) return 'abandoned';
          this.desiredPlaying = true;
          const status = action.status ?? (start.keepStatus ? undefined : { kind: 'resumeRequested', transaction: start.transaction } as ViewerStatus);
          if (status) report(status);
          return 'resumed';
        }
        default: return 'abandoned';
      }
      update = this.core.transactionResumeNext(update.state, event);
    }
  }

  // The Status line a move or a saved-offset command leaves (Android's
  // NativeMixedPair statusMessage).
  private moveStatus(status: ViewerStatus): void {
    this.movedStatus = { count: (this.movedStatus?.count ?? 0) + 1, status };
    this.publish();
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
    this.liveWindowExpired = { A: false, B: false }; this.livePositionFailed = { A: false, B: false };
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

  // The slot's selected playback is a replay: its catalog item's, else
  // unknown, which leaves it to what the player shows.
  private replaySlot(side: Side): boolean {
    const id = this.selected[side], item = id === undefined ? undefined : this.replayPositions?.item(id);
    return item ? item.playback === 'replay' : true;
  }

  // As Android's prepareViewerSlot: a live or changing feed prepares once
  // its position stands inside its window (the core's outside_live_window).
  // The browser chooses the live point itself when it opens, so the core's
  // live catch-up limit runs from then; past it the feed fails as
  // LIVE_POSITION_FAILED (#1557). Checked on the viewer's tick.
  private async livePositionStands(side: Side, player: PlayerSession, openedMs: number, current: () => boolean): Promise<CommandResult> {
    const limits = this.core.playbackLimits();
    for (;;) {
      const sample = this.sample(side);
      if (!sample || !this.core.outsideLiveWindow(sample)) return 'completed';
      if (performance.now() - openedMs >= limits.liveCatchUpMs) {
        this.livePositionFailed[side] = true;
        try { player.pause(); } catch {}
        return 'failed';
      }
      await new Promise(resolve => setTimeout(resolve, limits.viewerTickMs));
      if (!current()) return 'cancelled';
    }
  }

  // Seeks a fresh replay to its resume target once its media is ready, and
  // waits while it loads, bounded by the core's stall and time limits (#747).
  private async resume(side: Side, player: PlayerSession, target: number, fromSaved: boolean, current: () => boolean): Promise<CommandResult> {
    const limits = this.core.playbackLimits();
    const media = await untilMediaReady(player, current, limits.restoreReadyMs, limits.viewerTickMs);
    if (!current()) return 'cancelled';
    if (media !== 'ready') return 'failed';
    const value = player.observe(), duration = value.durationMs, position = value.positionMs;
    // A saved position beyond the item's length resumes just before its end.
    const requested = this.core.replayResumeSeekMs(target, duration ?? null);
    if (requested === null || duration === undefined || position === undefined) return 'unavailable';
    const delta = BigInt(requested - position);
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
      await new Promise(resolve => setTimeout(resolve, limits.viewerTickMs));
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

  // Play, Pause and the timing actions end every feed's automatic retry
  // burst as the core's rule says (feed_retry_burst_cancelled, #1315), as
  // Android's cancelRetryPlaybackIntent: the route engine drops each
  // pending attempt. A skip does not.
  // An automatic attempt still waiting for its old player's cleanup, or
  // whose new player still checks provider access, ends too, as Android
  // invalidates a requested automatic retry: no media starts.
  private cancelBursts(action: FeedRetryBurstAction): void {
    if (this.mode !== 'viewer' || !this.core.feedRetryBurstCancelled(action)) return;
    for (const side of SIDES) this.automaticAttempts[side]?.abort.abort();
    // The incident's restore ends with its bursts, as Android's.
    this.offsetRun?.burstsCancelled();
    try { this.lifecycle?.burstsCancelled?.(); } catch {}
  }

  // A cancelled automatic attempt leaves the feed as it failed: its failure
  // stands with its action, already handled for waiting and the offset, and
  // its retry is offered again.
  private automaticAttemptCancelled(side: Side, feedRun: number, attempt: AutomaticAttempt): CommandResult {
    this.results[side] = attempt.result; this.prepared[side] = attempt.prepared; this.resumeTimedOut[side] = attempt.resumeTimedOut;
    this.liveWindowExpired[side] = attempt.liveWindowExpired; this.livePositionFailed[side] = attempt.livePositionFailed;
    this.failedRuns[side] = attempt.failedRun === attempt.feedRun ? feedRun : attempt.failedRun;
    this.notAiring[side] = attempt.notAiring && (attempt.notAiring.run === attempt.feedRun ? { ...attempt.notAiring, run: feedRun } : attempt.notAiring);
    const id = this.selected[side];
    if (id !== undefined) try { this.lifecycle?.attemptCancelled?.(id); } catch {}
    return 'cancelled';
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
    const automatic: AutomaticAttempt | undefined = retry === 'automatic' ? { abort: new AbortController(), feedRun: this.feedRuns[side],
      result: this.results[side], prepared: this.prepared[side], resumeTimedOut: this.resumeTimedOut[side],
      liveWindowExpired: this.liveWindowExpired[side], livePositionFailed: this.livePositionFailed[side], failedRun: this.failedRuns[side],
      notAiring: this.notAiring[side] } : undefined;
    this.automaticAttempts[side] = automatic;
    this.retrying[side] = true;
    this.adjustmentValid = false;
    // Replacing a feed ends a building delay's coordination (Android's
    // detach): the other feed is left as it is.
    this.endDelayBuild('coordinationEnded');
    // The replacement's baseline is unknown; the saved offset is reapplied as
    // an estimate once both feeds play (Android's planRestart).
    this.offsetRun?.retryRequested(this.desiredPlaying, siblingRequested, retry);
    if (this.offsetToken) { this.offsetToken = undefined; this.offsetRun?.unbound(); }
    this.publish();
    // The old player's cleanup has the plan's deadline; the route engine's
    // own reopen has the same core cleanup policy.
    const deadline = plan?.cleanupDeadlineMs ?? this.core.cleanupRecoveryPolicy().timeoutMs;
    try { return await this.prepare(side, generation, true, deadline); }
    finally {
      if (this.automaticAttempts[side] === automatic) this.automaticAttempts[side] = undefined;
      if (generation === this.generation) this.retrying[side] = false;
      this.publish();
    }
  }

  async stop(background = false): Promise<void> {
    // Positions are written at once when the viewer is left.
    this.savePositions(true); this.stopSaving(); this.saver = undefined;
    this.move = undefined; this.announcements = [];
    clearTimeout(this.moveTimer); this.moveTimer = undefined;
    this.dropBuild();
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
