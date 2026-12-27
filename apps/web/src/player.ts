import shaka from 'shaka-player/dist/shaka-player.compiled';
import { milliseconds } from './timing';
import { playheadFormat, type PlayheadFormats } from './formats';
import { PlayerQuality, type QualityPreferences, type QualitySnapshot } from './quality';
import { relativePlan as planRelative, dispatchRelativeSeek, seekTo as settleSeek } from './player-commands';
import { failureObservation, playbackFailureOf, playbackFailureView, type PlaybackFailure } from './playback-failure';
import type { FeedObservation } from './feed-failure';
import type { FeedProvider, PlayerFailureEvidence } from '../../../build/core/web/tachiai_core_web.js';
import { startingVolume } from './starting-volume';

export type TimingCore = typeof import('../../../build/core/web/tachiai_core_web.js');
export type SessionState = 'loading' | 'ready' | 'failed' | 'disposed';
export type CommandResult = 'completed' | 'cancelled' | 'unavailable' | 'unsupported' |
  'blocked' | 'failed' | 'invalid' | 'unchanged' | 'outside-window' | 'ad-blocked';

export interface FixtureSource {
  readonly id: string;
  readonly manifest: string;
  // Controlled, ad-free fixtures only; provider sources remain separate work.
  readonly kind: 'fixture';
}
export interface DiagnosticProviderSource {
  readonly id: string;
  readonly kind: 'provider-diagnostic';
}
export interface ConfiguredProviderSource {
  readonly id: string;
  readonly kind: 'provider';
  // A live channel (CHANNEL intent) rather than an exact broadcast or video:
  // a channel that isn't live waits as a channel (#587).
  readonly channel?: boolean;
  // Its provider, for the core's waiting lookup rule (feed_waiting_lookup).
  readonly provider?: FeedProvider;
  // Set by the pair on each attempt: this attempt may ask its provider for
  // a published scheduled start (#587).
  readonly startLookup?: boolean;
  // Set by the pair on a retry that checks its provider account first, as
  // Android's feed retry runs ABEMA's account readiness (#1856).
  readonly accountCheck?: boolean;
}
export type Source = FixtureSource | DiagnosticProviderSource | ConfiguredProviderSource;

export interface Observation {
  id: string;
  state: SessionState;
  live?: boolean;
  positionMs?: number;
  durationMs?: number;
  windowStartMs?: number;
  // A live window's own default position, where its player returns to live
  // (Shaka's goToLive: the seek range end, which allows the presentation
  // delay); window-relative.
  defaultPositionMs?: number;
  paused: boolean;
  seeking: boolean;
  width: number;
  height: number;
  volume: number;
  muted: boolean;
  seekable: boolean;
  qualities: number[];
  activeQuality?: number;
  playheadFormats: PlayheadFormats;
  quality: QualitySnapshot;
  // Optional bounded native frame-callback evidence, never pixel/media data.
  decodedFrames?: number;
  mediaAdvanceMs?: number;
  // Its player reached the end of its media (#553): a replay's last segment,
  // or a live stream the provider closed. A player fact, never elapsed time.
  ended?: boolean;
}

export interface PlayerAdapter {
  readonly video: HTMLVideoElement;
  observe(): Observation;
  play(): Promise<CommandResult>;
  pause(): void;
  seekRelative(deltaMs: bigint, fullStep?: boolean, dispatched?: () => void): Promise<CommandResult>;
  // Dispatches a live window's seek to its own default position (Shaka's
  // goToLive, as Android's seekToDefaultPosition), which needs no arbitrary
  // seeking. Completed means dispatched; the caller confirms it settled.
  seekLiveDefault(): Promise<CommandResult>;
  setGain(volume: number, muted: boolean): void;
  setQuality(id?: number): CommandResult;
  dispose(): Promise<void>;
}

export interface RelativePlan {
  readonly outcome: CommandResult | 'requested' | 'clamped';
  readonly targetMs?: bigint;
  readonly originMs?: number;
  // The position it was planned from: the player's own reading.
  readonly fromMs?: number;
  // How far from its target the seek may land (the core's playback limits).
  readonly toleranceMs?: number;
}

export interface PlayerSession extends Omit<PlayerAdapter, 'video'> {
  readonly surface: HTMLElement;
  load(): Promise<CommandResult>;
  relativePlan(deltaMs: bigint): RelativePlan;
  setQualityPreferences(value: QualityPreferences): CommandResult;
  // Closed classification of this session's failure, if it failed.
  failure?(): PlaybackFailure | undefined;
  // Every failure this session observed, in order, for the core's failure
  // latch. Without it, failure() is the one observation.
  failureObservations?(): readonly FeedObservation<PlaybackFailure>[];
  // Whether its load still checks provider access and admission (accounts,
  // the provider's source, the route), before any media request. Owned
  // media has no such step.
  admitting?(): boolean;
  // Whether its provider still admits its playback: the provider session's
  // grant and the route carrying it are current, as Android's feed session
  // canContinue. The pair's held transactions report it to the core.
  // Without it (owned media) the feed is admitted. A pure check.
  admitted?(): boolean;
  // A failed player's evidence for its retry burst, when it knows any.
  failureEvidence?(): PlayerFailureRecord | undefined;
}

// A failed player's evidence for its automatic retry burst (#722): its own
// failure record (the core's reading of its error) and how long before it
// failed its live stream crossed a period boundary, as Android's player
// snapshot carries them.
export interface PlayerFailureRecord { playerFailure: PlayerFailureEvidence | null; periodBoundaryAgeMs: number | null }

export type PlayerFactory = (source: Source, core: TimingCore, changed: () => void) => PlayerSession;

export class BrowserPlayer implements PlayerAdapter, PlayerSession {
  readonly video = document.createElement('video');
  get surface(): HTMLElement { return this.video; }
  private readonly player = new shaka.Player();
  private state: SessionState = 'loading';
  private disposal?: Promise<void>;
  private readonly lifetime = new AbortController();
  private formats: PlayheadFormats = { basis: 'last-sdk-buffered-playhead' };
  private readonly quality: PlayerQuality;

  constructor(
    readonly source: FixtureSource,
    private readonly core: TimingCore,
    private readonly changed: () => void,
  ) {
    if (source.kind !== 'fixture') throw new Error('Controlled fixture required.');
    this.quality = new PlayerQuality(core);
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.volume = startingVolume(core);
    this.video.setAttribute('aria-label', 'Controlled fixture playback');
    for (const event of ['timeupdate', 'playing', 'pause', 'seeked', 'volumechange', 'resize']) {
      this.video.addEventListener(event, () => this.publish(), { signal: this.lifetime.signal });
    }
    // Never publish Shaka's raw error object: it can carry request URLs and headers.
    this.player.addEventListener('error', () => {
      if (this.state !== 'disposed') {
        this.state = 'failed';
        this.quality.close();
        this.formats = { basis: 'last-sdk-buffered-playhead' };
        this.video.pause();
        this.publish();
      }
    });
    this.player.addEventListener('mediaqualitychanged', (event) => {
      if (this.lifetime.signal.aborted || this.state === 'failed' || this.state === 'disposed') return;
      // Buffered format at Shaka's playhead, not decoder output or acoustic proof.
      let format;
      try {
        const observed = event as Event & { mediaQuality?: unknown; position?: unknown };
        format = playheadFormat(observed.mediaQuality, observed.position);
      } catch { return; } // Retain the last safe observation; never log an SDK object/error.
      if (!format) return;
      if (format.kind === 'video') this.formats.video = format;
      else this.formats.audio = format;
      this.publish();
    });
    this.player.configure({
      abrFactory: this.quality.factory(this.player.getConfiguration().abrFactory),
      abr: { allowAudioFallback: false, restrictToScreenSize: true, restrictToElementSize: false },
      manifest: { retryParameters: { maxAttempts: 1 } },
      streaming: { retryParameters: { maxAttempts: 1 }, observeQualityChanges: true },
    });
  }

  private publish(): void {
    if (this.state !== 'disposed') this.changed();
  }

  async load(): Promise<CommandResult> {
    try {
      await this.player.attach(this.video);
      if (this.state === 'disposed') return 'cancelled';
      await this.player.load(this.source.manifest);
      if (this.lifetime.signal.aborted) return 'cancelled';
      if (this.state === 'failed') return 'failed';
      this.state = 'ready';
      this.publish();
      return 'completed';
    } catch {
      if (this.lifetime.signal.aborted) return 'cancelled';
      this.state = 'failed';
      this.quality.close();
      this.formats = { basis: 'last-sdk-buffered-playhead' };
      this.publish();
      return 'failed';
    }
  }

  observe(): Observation {
    const ready = this.state === 'ready';
    const range = ready ? this.player.seekRange() : undefined;
    const live = ready ? this.player.isLive() : undefined;
    const origin = live && range ? range.start : 0;
    const tracks = ready ? this.player.getVariantTracks() : [];
    return {
      id: this.source.id, state: this.state, live,
      positionMs: ready ? milliseconds(this.video.currentTime - origin) : undefined,
      durationMs: range ? milliseconds(range.end - origin) : undefined,
      windowStartMs: ready ? milliseconds(origin) : undefined,
      defaultPositionMs: live && range ? milliseconds(range.end - origin) : undefined,
      paused: this.video.paused, seeking: this.video.seeking,
      width: this.video.videoWidth, height: this.video.videoHeight,
      volume: this.video.volume, muted: this.video.muted,
      seekable: Boolean(range && range.end > range.start),
      qualities: tracks.map((track) => track.id),
      activeQuality: tracks.find((track) => track.active)?.id,
      quality: this.quality.snapshot(),
      playheadFormats: { basis: this.formats.basis,
        video: this.formats.video ? { ...this.formats.video } : undefined,
        audio: this.formats.audio ? { ...this.formats.audio } : undefined },
    };
  }

  async play(): Promise<CommandResult> {
    if (this.state !== 'ready') return 'unavailable';
    try {
      await this.video.play();
      return this.lifetime.signal.aborted ? 'cancelled' : this.state === 'ready' ? 'completed' : 'failed';
    } catch (error) {
      if (this.lifetime.signal.aborted) return 'cancelled';
      return error instanceof DOMException && error.name === 'NotAllowedError' ? 'blocked' : 'failed';
    }
  }

  pause(): void {
    if (this.state === 'ready') this.video.pause();
  }

  setGain(volume: number, muted: boolean): void {
    if (this.state !== 'ready' || !Number.isFinite(volume) || volume < 0 || volume > 1) return;
    this.video.volume = volume;
    this.video.muted = muted;
  }

  setQuality(id?: number): CommandResult {
    if (this.state !== 'ready') return 'unavailable';
    if (id === undefined) {
      this.player.configure({ abr: { enabled: true } });
      return 'completed';
    }
    const track = this.player.getVariantTracks().find((candidate) => candidate.id === id);
    if (!track) return 'unsupported';
    this.player.configure({ abr: { enabled: false } });
    this.player.selectVariantTrack(track, false);
    return 'completed';
  }

  setQualityPreferences(preferences: QualityPreferences): CommandResult {
    if (this.state !== 'ready') return 'unavailable';
    if (this.quality.matches(preferences)) return 'completed';
    if (!this.quality.request(preferences)) return 'invalid';
    try {
      // Configure re-runs the SDK's current support/content criteria before our
      // ABR boundary. Dispatch accepts a request, never confirms consumption.
      if (!this.player.configure({ abr: { enabled: true } })) return 'failed';
      this.quality.dispatch();
      this.quality.committed();
      this.publish();
      return 'completed';
    } catch { return 'failed'; }
    finally { this.quality.cancelDispatch(); }
  }

  relativePlan(deltaMs: bigint): RelativePlan {
    if (this.state !== 'ready') return { outcome: 'unavailable' };
    return planRelative(this.core, this.observe(), deltaMs, this.lifetime.signal);
  }

  async seekRelative(deltaMs: bigint, fullStep = false, dispatched?: () => void): Promise<CommandResult> {
    return dispatchRelativeSeek(this.relativePlan(deltaMs), deltaMs, fullStep,
      (seconds, tolerance, accepted) => this.seekTo(seconds, tolerance, accepted), dispatched);
  }

  seekLiveDefault(): Promise<CommandResult> {
    if (this.state !== 'ready') return Promise.resolve('unavailable');
    if (!this.player.isLive()) return Promise.resolve('unsupported');
    this.player.goToLive(); return Promise.resolve('completed');
  }

  private seekTo(seconds: number, toleranceMs: number, dispatched?: () => void): Promise<CommandResult> {
    return settleSeek(this.core, this.video, this.player, this.lifetime.signal, () => this.state === 'ready', seconds, toleranceMs, dispatched);
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.state = 'disposed';
      this.quality.close();
      this.formats = { basis: 'last-sdk-buffered-playhead' };
      this.lifetime.abort();
      this.video.pause();
      this.disposal = this.player.destroy().then(() => {
        this.video.removeAttribute('src');
        this.video.load();
        this.video.remove();
      });
    }
    return this.disposal;
  }
}

// Serialize teardown admission. A newer selection supersedes any still-loading
// session; even late load/error/seek events cannot publish into its replacement.
export class Harness {
  current?: PlayerSession;
  private generation = 0;
  private teardown: Promise<void> = Promise.resolve();
  private failedCleanup = false;
  private failedOpen?: PlaybackFailure;
  // What the replaced player observed, kept by an open cancelled before it
  // created another player.
  private keptObservations?: readonly FeedObservation<PlaybackFailure>[];
  get cleanupFailed(): boolean { return this.failedCleanup; }
  get failure(): PlaybackFailure | undefined { return this.current ? this.current.failure?.() : this.failedOpen; }
  get failureObservations(): readonly FeedObservation<PlaybackFailure>[] {
    const observed = this.current?.failureObservations?.();
    if (observed) return observed;
    if (!this.current && this.keptObservations) return this.keptObservations;
    const failure = playbackFailureView(this.core, this.failure);
    return failure ? [failureObservation(this.core, failure)] : [];
  }

  constructor(private readonly core: TimingCore, private readonly mount: HTMLElement,
    private readonly changed: () => void,
    private readonly factory: PlayerFactory = (source, timing, changed) => {
      if (source.kind !== 'fixture') throw new Error('Controlled fixture required.');
      return new BrowserPlayer(source, timing, changed);
    }) {}

  // A retry gives a cleanup deadline: an old player whose disposal is not
  // confirmed by then leaves cleanup unconfirmed, and a late finish is no
  // receipt (Android's retry deadline, the core's feed_retry_plan).
  // `cancel` ends the open while it waits for that cleanup, or while the new
  // player still checks provider access before any media (its admission),
  // which retires that player: the slot then keeps the replaced player's
  // failure, as Android's invalidated feed retry leaves the feed as it
  // failed.
  async open(source: Source, cleanupDeadlineMs?: number, cancel?: AbortSignal): Promise<CommandResult> {
    const generation = ++this.generation;
    const old = this.current;
    const kept = { failure: this.failure, observations: [...this.failureObservations] };
    this.current = undefined; this.failedOpen = undefined; this.keptObservations = undefined;
    if (old) this.teardown = this.teardown.then(() => old.dispose());
    let timer: ReturnType<typeof setTimeout> | undefined, abandon: (() => void) | undefined;
    const deadline = cleanupDeadlineMs === undefined ? undefined : new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Player cleanup unconfirmed.')), cleanupDeadlineMs);
    });
    const cancelled = cancel && new Promise<void>(resolve => {
      abandon = resolve;
      if (cancel.aborted) resolve(); else cancel.addEventListener('abort', abandon, { once: true });
    });
    const cleanup = deadline ? Promise.race([this.teardown, deadline]) : this.teardown;
    try { await (cancelled ? Promise.race([cleanup, cancelled]) : cleanup); } catch {
      this.failedCleanup = true;
      if (generation === this.generation) this.failedOpen = { stage: 'cleanup', phase: 'setup' };
      return 'failed';
    } finally { clearTimeout(timer); if (abandon) cancel?.removeEventListener('abort', abandon); }
    if (generation !== this.generation) return 'cancelled';
    const keep = (): CommandResult => {
      // A cleanup that later fails is found by the next open or stop.
      this.teardown.catch(() => undefined);
      this.failedOpen = kept.failure; this.keptObservations = kept.observations;
      return 'cancelled';
    };
    if (cancel?.aborted) return keep();
    let session: PlayerSession | undefined;
    try {
      session = this.factory(source, this.core, () => {
        if (session && this.current === session && generation === this.generation) this.changed();
      });
    } catch (error) {
      this.failedOpen = playbackFailureOf(error) ?? { stage: 'unknown', phase: 'setup' };
      this.changed();
      return 'failed';
    }
    this.current = session;
    this.mount.replaceChildren(session.surface);
    this.changed();
    const loading = session.load();
    if (!cancel || !session.admitting) {
      try { return await loading; }
      catch { return generation === this.generation ? 'failed' : 'cancelled'; }
    }
    let admissionCancelled: (() => void) | undefined;
    const retired = new Promise<'retired'>(resolve => {
      admissionCancelled = () => {
        if (cancel.aborted && this.current === session && generation === this.generation && session.admitting?.()) resolve('retired');
      };
      cancel.addEventListener('abort', admissionCancelled, { once: true });
      admissionCancelled();
    });
    let outcome: CommandResult | 'retired';
    try { outcome = await Promise.race([loading, retired]); }
    catch { outcome = generation === this.generation ? 'failed' : 'cancelled'; }
    finally { cancel.removeEventListener('abort', admissionCancelled!); }
    if (outcome !== 'retired') return outcome;
    // Its load stops at once: no media request follows.
    this.current = undefined;
    this.mount.replaceChildren();
    this.teardown = this.teardown.then(() => session.dispose());
    loading.catch(() => undefined);
    this.changed();
    return keep();
  }

  async stop(): Promise<void> {
    const generation = ++this.generation;
    const old = this.current;
    this.current = undefined; this.failedOpen = undefined; this.keptObservations = undefined;
    if (old) this.teardown = this.teardown.then(() => old.dispose());
    // Cleanup already left unconfirmed is not waited for again.
    if (this.failedCleanup) { this.teardown.catch(() => undefined); throw new Error('Player cleanup failed.'); }
    try { await this.teardown; } catch { this.failedCleanup = true; throw new Error('Player cleanup failed.'); }
    if (generation !== this.generation) return;
    this.mount.replaceChildren();
    this.changed();
  }
}
