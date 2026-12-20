import shaka from 'shaka-player/dist/shaka-player.compiled';
import type { CommandResult, ConfiguredProviderSource, DiagnosticProviderSource, Observation, PlayerSession, RelativePlan, TimingCore } from './player';
import { relativePlan, dispatchRelativeSeek, seekTo } from './player-commands';
import { milliseconds } from './timing';
import { playheadFormat, type PlayheadFormats } from './formats';
import { ProviderDefaultQuality } from './provider-quality';
import { copyRequest, type QualityPreferences } from './quality';
import { allowedTwitchMedia, TWITCH_CASES, type TwitchCase } from './twitch-proof';
import { TwitchOwnedLifetime } from './twitch-owned-lifetime';
import { wellFormed } from './app-model';
import { playbackFailureDiagnostic } from './diagnostics';
import { TwitchMediaDiagnostics, ownedMediaObserver } from './twitch-media-diagnostic';
import { failedMediaRequest, twitchMediaRequest } from './twitch-shaka-transport';
import { coreMediaTiming, SHAKA_MEDIA_RETRY } from './media-request-timer';
import { mediaRules, type MediaAttemptOutcome } from './media-retry';
import { installTwitchMediaRouter, TwitchMediaRoute } from './twitch-media-router';
import { failureObservation, httpStatus, playbackFailureOf, type PlaybackFailure, type PlaybackFailurePhase } from './playback-failure';
import { mediaGaveUpReason, type FeedObservation } from './feed-failure';
import type { TwitchAppAccountReason } from './twitch-app-account';
import type { TwitchSourcePhase } from './twitch-app-source';
import { twitchAccountFeedReason, twitchPlayerFailure, twitchRequestReason } from './twitch-feed-failure';
import { startingVolume } from './starting-volume';
import { applyBufferPolicy } from './player-buffer';
import { LiveSegmentCache, type LiveRewindDiagnostics } from './live-rewind';
import { HlsLiveRecorder } from './hls-live-recorder';
import { bufferedEnd, holdPlayhead, type PlayheadHold } from './stale-live-resume';

// Why an owner retired this feed without the feed itself failing first.
export type TwitchFeedRetirement = { kind: 'account'; reason?: TwitchAppAccountReason } | { kind: 'cancelled' };

export interface TwitchProviderPlayerOptions {
  twitchCase: TwitchCase;
  freshSource(signal?: AbortSignal, progress?: (phase: TwitchSourcePhase) => void): Promise<string>;
  current(): boolean;
  retirement?(): TwitchFeedRetirement | undefined;
  remainingMs(): number;
  signal: AbortSignal;
  createPlayer?: () => shaka.Player;
  createVideo?: () => HTMLVideoElement;
  // Whether the provider's requests go through a configured route, which
  // adds the core's routed limits to each media request (#1263).
  routed?: () => boolean;
}
export interface ConfiguredTwitchPlayerOptions extends Omit<TwitchProviderPlayerOptions, 'twitchCase'> {
  resource: { kind: 'live' | 'replay'; identity: string };
}
const refused = () => new Error('Provider media unavailable');
const addressKey = (uri: string) => { try { return new URL(uri).href; } catch { return uri; } };

// Exactly one owned media element. Account authorization/revocation belongs to
// ProviderPairRuntime, so retrying this feed cannot revoke its valid partner.
export class TwitchProviderPlayer implements PlayerSession {
  readonly surface: HTMLVideoElement;
  private state: Observation['state'] = 'loading';
  private readonly lifetime = new AbortController();
  private readonly ownership = new TwitchOwnedLifetime();
  private readonly quality = new ProviderDefaultQuality();
  private readonly evidence = new TwitchMediaDiagnostics();
  private failed?: PlaybackFailure;
  // Refused media requests, then the failure that stopped the feed, for the
  // core's failure latch (as Android's PrototypeTwitchSession).
  private readonly observations: FeedObservation<PlaybackFailure>[] = [];
  private phase: PlaybackFailurePhase = 'source';
  private mediaHttp?: number;
  private formats: PlayheadFormats = { basis: 'last-sdk-buffered-playhead' };
  private player?: shaka.Player;
  private route?: TwitchMediaRoute;
  private loading?: Promise<CommandResult>;
  private cleanup?: Promise<void>;
  private disposal?: Promise<void>;
  private prepareTimer?: ReturnType<typeof setTimeout>;
  private frameHandle?: number;
  private frames = 0;
  private firstFrameMs?: number;
  private lastFrameMs?: number;
  private playIntent = 0;
  private wantsPlaying = false;
  private frozen?: Observation;
  private readonly replay: boolean;
  // #974: a configured live channel's in-memory rewind buffer, as Android's
  // (#618). Dropped with the player.
  private rewind?: { cache: LiveSegmentCache; recorder: HlsLiveRecorder };
  // #895: such a channel, once playing, is moved back into its window by the
  // core's rule, not by Shaka: whether it has played since its last seek, as
  // Android's player.
  private hold?: PlayheadHold;
  private started = false;
  private playedSinceSeek = true;
  private readonly externalAbort = () => this.fail(this.retired());

  constructor(readonly source: DiagnosticProviderSource | ConfiguredProviderSource, private readonly core: TimingCore, private readonly changed: () => void,
    private readonly options: TwitchProviderPlayerOptions | ConfiguredTwitchPlayerOptions) {
    if ('twitchCase' in options) {
      const expected = options.twitchCase === 'live:virtualjapan' ? 'twitch-live-virtualjapan' :
        options.twitchCase === 'replay:2080217716' ? 'twitch-replay-2080217716' : undefined;
      if (source.kind !== 'provider-diagnostic' || source.id !== expected) throw refused();
      this.replay = TWITCH_CASES[options.twitchCase].kind === 'replay';
    } else {
      const { kind, identity } = options.resource;
      // The shared core's public login and ID rules (#1372).
      if (source.kind !== 'provider' || !/^[-a-f0-9]{36}:[-a-f0-9]{36}$/.test(source.id) || !wellFormed(identity) ||
          !(kind === 'live' && core.twitchPublicLoginValid(identity) || kind === 'replay' && core.twitchPublicIdValid(identity))) throw refused();
      this.replay = kind === 'replay';
    }
    this.source = Object.freeze({ id: source.id, kind: source.kind });
    this.options = Object.freeze({ ...options });
    this.surface = options.createVideo?.() ?? document.createElement('video');
    // The media surface is already owned before load; Stop must remove an
    // unused surface without creating an SDK player or requesting a source.
    if (!this.ownership.acquire()) throw refused();
    this.surface.playsInline = true; this.surface.muted = true; this.surface.volume = startingVolume(core);
    this.surface.setAttribute('aria-label', source.kind === 'provider' ? 'Twitch media' : 'Owned Twitch provider diagnostic media');
    for (const name of ['timeupdate', 'playing', 'pause', 'seeked', 'volumechange', 'resize', 'ended'])
      this.surface.addEventListener(name, () => { if (this.state === 'ready' && this.current()) { this.followLive(); this.changed(); } }, { signal: this.lifetime.signal });
    // Any seek, the player's own included, as Media3's seek discontinuity.
    this.surface.addEventListener('seeking', () => { this.playedSinceSeek = false; }, { signal: this.lifetime.signal });
    this.surface.addEventListener('timeupdate', () => {
      if (!this.surface.paused && !this.surface.seeking && this.surface.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA)
        this.started = this.playedSinceSeek = true;
    }, { signal: this.lifetime.signal });
    options.signal.addEventListener('abort', this.externalAbort, { once: true });
    if (options.signal.aborted) queueMicrotask(() => this.fail(this.retired()));
  }

  private current(): boolean { return this.state !== 'disposed' && this.state !== 'failed' && !this.lifetime.signal.aborted && this.options.current(); }
  private ready(): boolean { return this.state === 'ready' && this.current(); }
  private wait<T>(work: Promise<T>): Promise<T> {
    if (!this.current()) return Promise.reject(refused());
    return new Promise((resolve, reject) => {
      const abort = () => reject(refused());
      this.lifetime.signal.addEventListener('abort', abort, { once: true });
      Promise.resolve(work).then(resolve, reject).finally(() => this.lifetime.signal.removeEventListener('abort', abort));
    });
  }

  admitting(): boolean { return this.state === 'loading' && this.phase !== 'media'; }
  // Its owner's grant (the account) and route are current and its viewing
  // budget remains, as Android's Twitch session canContinue.
  admitted(): boolean {
    try { return this.current() && this.options.remainingMs() > 0; } catch { return false; }
  }

  load(): Promise<CommandResult> {
    if (this.loading) return this.loading;
    if (!this.current()) { this.fail(this.retired()); return Promise.resolve('unavailable'); }
    this.loading = (async () => {
      try {
        // The core's preparation budget, within the time the owner has left.
        const remaining = Math.floor(Math.min(this.core.playbackLimits().preparationMs, this.options.remainingMs()));
        if (remaining < 1) throw refused();
        this.prepareTimer = setTimeout(() => {
          // One deadline covers source preparation and media load; name which.
          this.evidence.loadTimeout();
          this.fail({ stage: 'timeout', phase: this.phase, reason: 'preparation-timeout', ...(this.phase === 'media' ? { media: this.evidence.snapshot() } : {}) });
        }, remaining);
        const uri = await this.wait(this.options.freshSource(this.lifetime.signal, phase => { if (this.state === 'loading') this.phase = phase; }));
        this.phase = 'media';
        const replay = this.replay;
        if (!this.current() || !allowedTwitchMedia(this.core, uri, replay)) throw refused();
        shaka.polyfill.installAll(); installTwitchMediaRouter();
        if (typeof MediaSource === 'undefined' || !shaka.Player.isBrowserSupported()) throw refused();
        const player = this.player = this.options.createPlayer?.() ?? new shaka.Player();
        const current = () => this.current() && this.player === player;
        // A configured live channel keeps a rewind buffer (#974); a video
        // has its history, and the diagnostic entries stay as they were.
        const rewind = this.rewind = this.source.kind === 'provider' && !replay ? (() => {
          const cache = new LiveSegmentCache(this.core);
          // #1874: a playlist that jumped past where the player goes on
          // leaves it behind the live window. Media3 fails such a feed on
          // Android (1002), and the core's recovery reopens it; Shaka would
          // place the new segments elsewhere on its timeline and stall.
          return { cache, recorder: new HlsLiveRecorder(this.core, cache, () => queueMicrotask(() => {
            if (this.ready() && this.player === player) this.fail(this.mediaFailure(true));
          })) };
        })() : undefined;
        const route = this.route = new TwitchMediaRoute(current, coreMediaTiming(this.core, this.options.routed?.() === true), this.core,
          mediaRules(this.core), replay, rewind && {
            // Each refresh is sized to how far behind live the feed is now.
            playlist: (uri, text) => { this.followLive(); return rewind.recorder.rewrite(uri, text); },
            // Kept by the address the recorder resolved, as the URL parser writes it.
            serve: uri => rewind.cache.lease(addressKey(uri), true),
            fetched: (uri, body) => rewind.cache.put(addressKey(uri), body),
          });
        // The cache records through this player's own route.
        rewind?.cache.attach((uri, signal) => route.record(uri, signal));
        if (rewind) this.hold = holdPlayhead(this.surface, () => this.behindWindow());
        player.addEventListener('error', event => {
          if (!current()) return;
          const error = (event as Event & { detail?: unknown }).detail;
          this.evidence.sdk(error); this.fail(this.mediaFailure(this.behindLiveWindow(), error));
        });
        player.addEventListener('mediaqualitychanged', event => {
          if (!current()) return;
          try {
            const value = event as Event & { mediaQuality?: unknown; position?: unknown };
            const format = playheadFormat(value.mediaQuality, value.position);
            if (format) {
              if (format.kind === 'video') this.formats.video = format; else this.formats.audio = format;
              this.changed();
            }
          } catch { /* Only the closed numeric format projection is retained. */ }
        });
        if (player.configure({ manifest: { retryParameters: SHAKA_MEDIA_RETRY },
          streaming: { retryParameters: SHAKA_MEDIA_RETRY, observeQualityChanges: true, preferNativeHls: false,
            preferNativeDash: false, useNativeHlsForFairPlay: false, fallbackToNativeHlsOnMseError: false } }) === false) throw refused();
        // The core's buffer policy, as Android's player buffers (#1497).
        if (!applyBufferPolicy(player, this.core.playerBufferPolicy())) throw refused();
        await this.wait(player.attach(this.surface));
        if (!current()) throw refused();
        player.getNetworkingEngine()!.registerRequestFilter((type, request, context) => {
          const identity = twitchMediaRequest(type, request.method);
          const observe = ownedMediaObserver(current, this.evidence, () => {},
            (http, gaveUp) => { this.mediaHttp ??= httpStatus(http); this.requestRefused(http, gaveUp); });
          route.bind(request, observe, context?.type); observe({ checkpoint: 'request-filter', ...identity });
          if (!current() || !request.uris.length || request.uris.some(value => !route.admits(value))) {
            observe({ checkpoint: 'request-filter', refusal: 'policy', ...identity });
            throw refused();
          }
          request.allowCrossSiteCredentials = false;
          request.headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.toLowerCase() === 'range'));
        });
        await this.wait(player.load(uri));
        if (!current() || player.getLoadMode() !== shaka.Player.LoadMode.MEDIA_SOURCE) throw refused();
        clearTimeout(this.prepareTimer); this.state = 'ready';
        const frame: VideoFrameRequestCallback = (_now, value) => {
          if (!this.ready()) return;
          const position = milliseconds(value.mediaTime);
          if (position !== undefined && position >= 0 && Number.isSafeInteger(value.width) && value.width > 0 && value.width <= 16384 &&
              Number.isSafeInteger(value.height) && value.height > 0 && value.height <= 16384) {
            this.frames = Math.min(1000000, this.frames + 1); this.firstFrameMs ??= position; this.lastFrameMs = position;
          }
          this.frameHandle = this.surface.requestVideoFrameCallback(frame);
        };
        if (typeof this.surface.requestVideoFrameCallback === 'function') this.frameHandle = this.surface.requestVideoFrameCallback(frame);
        if (this.hold) {
          const tick = setInterval(() => this.resumeStale(), this.core.nativePlayerTuning().tickMs);
          this.lifetime.signal.addEventListener('abort', () => clearInterval(tick), { once: true });
        }
        this.changed(); return 'completed';
      } catch (error) {
        if (this.state === 'disposed') return 'cancelled';
        // A classified source refusal first; otherwise an owner retirement, or
        // the step in progress. Never the error's own text.
        this.fail(playbackFailureOf(error) ?? (this.options.current() ? undefined : this.retired()) ??
          (this.phase === 'media' ? this.mediaFailure(false, error) : { stage: 'unknown', phase: this.phase }));
        return 'failed';
      }
      finally { clearTimeout(this.prepareTimer); }
    })();
    return this.loading;
  }

  // A configured Twitch video (VOD) seeks through the core's plans, as owned
  // media does (user decision, 2026-12-03), and so does a configured live
  // channel, over its window and rewind buffer (#974), as on Android. The
  // diagnostic entries stay unseekable. The web has no advertisement signal,
  // as Android has none for Twitch's stitched ads, so no plan is refused for
  // one.
  private seekable(): boolean {
    if (this.state !== 'ready' || this.source.kind !== 'provider' || !this.player) return false;
    if (this.replay) return this.player.isLive() === false;
    if (!this.rewind || !this.player.isLive()) return false;
    const range = this.player.seekRange();
    return Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start;
  }
  // #618: the rewind buffer follows how far this feed is behind live,
  // including while it is paused (each playlist refresh asks).
  private followLive(): void {
    const cache = this.rewind?.cache, player = this.player;
    if (!cache || this.state !== 'ready' || !player?.isLive()) return;
    try {
      const range = player.seekRange(), position = milliseconds(this.surface.currentTime - range.start), duration = milliseconds(range.end - range.start);
      const behind = position === undefined || duration === undefined ? null : this.core.behindLiveMs(null, duration, position);
      if (behind !== null) cache.setBehindLiveMs(behind);
    } catch { /* The next refresh or event asks again. */ }
  }
  // A playing live channel whose playhead its window has passed; Shaka would
  // move it.
  private behindWindow(): boolean {
    const player = this.player;
    if (!this.hold || !this.started || this.state !== 'ready' || !player?.isLive()) return false;
    const start = player.seekRange().start;
    return Number.isFinite(start) && this.surface.currentTime < start;
  }
  // #895: a playing live channel whose position and loaded media both lie
  // before its window resumes inside the oldest listed point, or at live if
  // it fell behind again before it played since its last seek, as the core
  // says and Android does. The web has no advertisement signal.
  private resumeStale(): void {
    const player = this.player, hold = this.hold;
    if (!hold || !this.started || !this.ready() || !player?.isLive()) return;
    try {
      const range = player.seekRange(), time = this.surface.currentTime;
      const position = milliseconds(time - range.start), duration = milliseconds(range.end - range.start);
      const buffered = milliseconds(bufferedEnd(this.surface.buffered, time) - range.start);
      if (position === undefined) return;
      const resume = this.core.staleLiveResume(position, buffered, duration, !this.surface.paused, false, this.playedSinceSeek);
      if (resume?.kind === 'oldest') hold.own(() => { this.surface.currentTime = range.start + resume.targetMs / 1000; });
      else if (resume?.kind === 'liveDefault') hold.own(() => player.goToLive());
    } catch { /* The next tick asks again. */ }
  }
  // Counts and sizes of the live rewind buffer, for closed diagnostics and
  // tests; none for a video.
  liveRewind(): LiveRewindDiagnostics | undefined { return this.rewind?.cache.diagnostics(); }
  private sample(): Observation {
    const ready = this.state === 'ready', range = ready ? this.player?.seekRange() : undefined;
    const live = ready ? this.player?.isLive() === true : undefined;
    const origin = live && range ? range.start : 0;
    const bound = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 16384 ? value : 0;
    const advance = this.lastFrameMs !== undefined && this.firstFrameMs !== undefined ? this.lastFrameMs - this.firstFrameMs : 0;
    return { id: this.source.id, state: this.state, live,
      positionMs: ready ? milliseconds(this.surface.currentTime - origin) : undefined,
      durationMs: range ? milliseconds(range.end - origin) : undefined,
      windowStartMs: ready ? milliseconds(origin) : undefined,
      defaultPositionMs: live && range ? milliseconds(range.end - origin) : undefined,
      paused: this.surface.paused, seeking: this.surface.seeking, width: bound(this.surface.videoWidth), height: bound(this.surface.videoHeight),
      volume: this.surface.volume, muted: this.surface.muted, seekable: this.seekable(), qualities: [],
      quality: this.quality.snapshot(), playheadFormats: { basis: this.formats.basis,
        video: this.formats.video ? { ...this.formats.video } : undefined, audio: this.formats.audio ? { ...this.formats.audio } : undefined },
      decodedFrames: this.frames, mediaAdvanceMs: Number.isSafeInteger(advance) && advance >= 0 &&
        (this.source.kind === 'provider' || advance <= 120000) ? advance : 0, ended: ready && this.surface.ended };
  }
  observe(): Observation {
    if (this.state === 'ready' && !this.current()) this.fail(this.retired());
    const value = this.frozen ?? this.sample();
    return { ...value, state: this.state, seekable: this.state === 'ready' && value.seekable, quality: {
      video: { ...value.quality.video, requested: copyRequest(value.quality.video.requested), options: [] },
      audio: { ...value.quality.audio, requested: copyRequest(value.quality.audio.requested), options: [] } },
      playheadFormats: { ...value.playheadFormats, video: value.playheadFormats.video ? { ...value.playheadFormats.video } : undefined,
        audio: value.playheadFormats.audio ? { ...value.playheadFormats.audio } : undefined }, qualities: [] };
  }

  async play(): Promise<CommandResult> {
    if (!this.ready()) return 'unavailable';
    const intent = ++this.playIntent; this.wantsPlaying = true;
    try {
      await this.surface.play(); // Native call occurs before the first await.
      if (!this.ready()) return 'cancelled';
      if (!this.wantsPlaying) { this.surface.pause(); return 'cancelled'; }
      if (intent !== this.playIntent) return 'cancelled';
      this.changed(); return 'completed';
    } catch (error) {
      if (!this.ready() || intent !== this.playIntent) return 'cancelled';
      if (error instanceof DOMException && error.name === 'NotAllowedError') { this.wantsPlaying = false; return 'blocked'; }
      this.fail(this.mediaFailure()); return 'failed';
    }
  }
  pause(): void { this.wantsPlaying = false; ++this.playIntent; if (this.ready()) this.surface.pause(); }
  setGain(volume: number, muted: boolean): void {
    if (!this.ready() || !Number.isFinite(volume) || volume < 0 || volume > 1 || typeof muted !== 'boolean') return;
    this.surface.volume = volume; this.surface.muted = muted;
  }
  relativePlan(deltaMs: bigint): RelativePlan {
    if (!this.ready()) return { outcome: 'unavailable' };
    if (!this.seekable()) return { outcome: 'unsupported' };
    return relativePlan(this.core, this.observe(), deltaMs, this.lifetime.signal);
  }
  seekRelative(deltaMs: bigint, fullStep = false, dispatched?: () => void): Promise<CommandResult> {
    const player = this.player;
    return dispatchRelativeSeek(this.relativePlan(deltaMs), deltaMs, fullStep, (seconds, tolerance, accepted) => !player ? Promise.resolve('unavailable') :
      this.ownSeek(() => seekTo(this.core, this.surface, player, this.lifetime.signal, () => this.ready() && this.player === player, seconds, tolerance, accepted)), dispatched);
  }
  // A live channel returns to its own default position, as Android's player
  // does.
  seekLiveDefault(): Promise<CommandResult> {
    const player = this.player;
    if (!this.ready() || !player) return Promise.resolve('unavailable');
    if (!player.isLive()) return Promise.resolve('unsupported');
    this.ownSeek(() => player.goToLive()); return Promise.resolve('completed');
  }
  // A seek this player's owner asked for, which a live channel's hold admits.
  private ownSeek<T>(seek: () => T): T { return this.hold ? this.hold.own(seek) : seek(); }
  setQuality(id?: number): CommandResult { return !this.ready() ? 'unavailable' : id === undefined ? this.quality.request({ video: null, audio: null }) : 'unsupported'; }
  setQualityPreferences(value: QualityPreferences): CommandResult { return this.ready() ? this.quality.request(value) : 'unavailable'; }

  failure(): PlaybackFailure | undefined { return this.state === 'failed' ? this.failed : undefined; }
  failureObservations(): readonly FeedObservation<PlaybackFailure>[] { return this.state === 'failed' ? this.observations : []; }
  // A refused media request, observed before the player fails. One the core's
  // retry rule gave up on without a usable answer (#1346), or after HTTP
  // answers it retries with the last one's status (#1348), has the core's
  // reason, which the player's failure that follows does not replace, as on
  // Android.
  private requestRefused(http: number | undefined, gaveUp?: MediaAttemptOutcome): void {
    const media = this.evidence.snapshot(), status = httpStatus(http), final = mediaGaveUpReason(this.core, gaveUp);
    const reason = final ?? twitchRequestReason(this.core, status, media.refusal);
    if (!reason || !this.current()) return;
    // Android's media size limit is an explicit terminal failure.
    this.observations.push({ kind: final ? 'gaveUp' : reason === 'playback-limit' ? 'terminal' : 'remember',
      failure: { stage: 'media', phase: 'media', reason, ...(status === undefined ? {} : { httpStatus: status }), media } });
  }
  // A live feed whose playhead is behind its seek range when the player fails.
  private behindLiveWindow(): boolean {
    try {
      const range = this.player?.isLive() ? this.player.seekRange() : undefined;
      return range !== undefined && Number.isFinite(range.start) && this.surface.currentTime < range.start;
    } catch { return false; }
  }
  // error: the player's own, which may be a request's. An earlier 404 that did
  // not end the feed names nothing.
  private mediaFailure(behindLiveWindow = false, error?: unknown): PlaybackFailure {
    const outcome = failedMediaRequest(error), missing = outcome !== undefined && this.core.liveStreamMissing(outcome, !this.replay);
    const media = this.evidence.snapshot(), { reason, category } = twitchPlayerFailure(this.core, media, behindLiveWindow, missing);
    return { stage: 'media', phase: 'media', reason, ...(category ? { playerCategory: category } : {}),
      ...(this.mediaHttp === undefined ? {} : { httpStatus: this.mediaHttp }), media };
  }
  private retired(): PlaybackFailure {
    let retirement: TwitchFeedRetirement | undefined;
    try { retirement = this.options.retirement?.(); } catch {}
    if (retirement?.kind !== 'account') return { stage: 'cancelled', phase: this.phase, reason: 'stopped' };
    const accountReason = retirement.reason ?? 'invalidated';
    return { stage: 'account', phase: this.phase, reason: twitchAccountFeedReason(this.core, accountReason), accountReason };
  }
  private fail(cause: PlaybackFailure = { stage: 'unknown', phase: this.phase }): void {
    if (this.state === 'disposed' || this.state === 'failed') return;
    playbackFailureDiagnostic('twitchPlayback', 'resource' in this.options ? this.options.resource.kind : undefined, cause);
    this.failed = cause; this.observations.push(failureObservation(this.core, cause));
    try { this.frozen = this.sample(); } catch {}
    this.state = 'failed'; this.wantsPlaying = false; ++this.playIntent;
    this.lifetime.abort(); this.route?.retire(); this.rewind?.cache.close(); clearTimeout(this.prepareTimer);
    if (this.frameHandle !== undefined) this.surface.cancelVideoFrameCallback(this.frameHandle);
    try { this.surface.pause(); } catch {}
    this.changed(); void this.cleanupMedia().catch(() => {});
  }
  private cleanupMedia(): Promise<void> {
    if (!this.cleanup) {
      this.route?.retire();
      this.cleanup = this.ownership.stop(async () => {
        try { await this.player?.destroy(); }
        finally { this.surface.pause(); this.surface.removeAttribute('src'); this.surface.load(); this.surface.remove(); }
      });
    }
    return this.cleanup;
  }
  dispose(): Promise<void> {
    if (!this.disposal) {
      try { this.frozen ??= this.sample(); } catch {}
      this.state = 'disposed'; this.wantsPlaying = false; ++this.playIntent;
      this.quality.close(); this.lifetime.abort(); this.rewind?.cache.close(); clearTimeout(this.prepareTimer);
      this.options.signal.removeEventListener('abort', this.externalAbort);
      if (this.frameHandle !== undefined) this.surface.cancelVideoFrameCallback(this.frameHandle);
      this.disposal = this.cleanupMedia();
    }
    return this.disposal;
  }
}
