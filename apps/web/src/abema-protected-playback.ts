import shaka from 'shaka-player/dist/shaka-player.compiled.debug';
import { SHAKA_MEDIA_RETRY, type MediaRequestTiming } from './media-request-timer';
import { guardedDashFactory, type AbemaBoundary, type AbemaMediaOutcome, type DashAdmission } from './abema-dash-policy';
import type { MediaRetryTable } from './media-retry';
import { applyBufferPolicy, type PlayerBufferPolicy } from './player-buffer';
import { AbemaProtectedDashPolicy, sameAbemaScope, type AbemaLicenseOutcome, type AbemaProtectedBinding } from './abema-protected-dash-policy';
import { AbemaCdmOwner } from './abema-cdm-owner';
import { TwitchOwnedLifetime } from './twitch-owned-lifetime';
import type { CommandResult, ConfiguredProviderSource, DiagnosticProviderSource, Observation, PlayerSession, Source, TimingCore } from './player';
import { relativePlan, dispatchRelativeSeek, seekTo, type SeekCore } from './player-commands';
import { milliseconds } from './timing';
import { playheadFormat, type PlayheadFormats } from './formats';
import { PlayerQuality, type QualityPreferences } from './quality';
import type QualityShaka from 'shaka-player/dist/shaka-player.compiled';
import { ProviderDefaultQuality } from './provider-quality';
import { ABEMA_SOURCE_ID } from './provider-catalogue';
import { protectedAppBinding } from './abema-protected-binding';
import { ABEMA_UNBOUNDED_MS, abemaAppScope, abemaAppTimer, type AbemaAppScope } from './abema-app-scope';
import { PROVIDER_FRAME_STARTING_VOLUME, startingVolume } from './starting-volume';
import { LiveSegmentCache, type LiveRewindCore, type LiveRewindDiagnostics } from './live-rewind';
import { DashLiveRecorder, type DashRecorderCore } from './dash-live-recorder';
import { bufferedEnd, holdPlayhead, type PlayheadHold } from './stale-live-resume';

// The shared core a live channel's or slot's frame loads for its rewind
// buffer (#974).
export type AbemaLiveCore = LiveRewindCore & DashRecorderCore &
  Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'behindLiveMs' | 'staleLiveResume' | 'nativePlayerTuning' |
  'abemaChannelNotAiring'>;

export type AbemaProtectedPlaybackOptions = {
  fetch: typeof fetch;
  transform: (freshJSON: unknown, userId: string) => ArrayBuffer;
  // The shared core's limit for one ABEMA request, sent by the app (#1258).
  requestMs: number;
  // The shared core's media request limits, sent by the app (#1263).
  media: MediaRequestTiming;
  // The shared core's limits on what one manifest may declare, sent by the app (#1276).
  admission: DashAdmission;
  // The shared core's retry rule for a failed media request, sent by the app (#1279).
  retry?: MediaRetryTable;
  // The shared core's buffer policy, sent by the app (#1497).
  buffer?: PlayerBufferPolicy;
  // A live channel's or slot's frame's own shared core, for its rewind
  // buffer (#974).
  live?: AbemaLiveCore;
  fixture?: { manifest: string; licenseUri: string; media: (uri: string) => boolean };
  scope?: Readonly<AbemaAppScope>;
  // A live source's refused first manifest, for the frame's not-airing check (#1553).
  refusedLiveStart?: (document: string) => void;
};

// #722: a player error as the frame reports it to the app: Shaka's category
// (1 to 10) and code, and the milliseconds since the live stream crossed a
// period boundary, when it has. Plain numbers only.
export type AbemaPlayerError = { category: number; code: number | null; periodBoundaryAgeMs: number | null };

// The provider facade, with the seek the app plans for it (#1855).
export type ProviderViewer = PlayerSession & {
  seekTo(seconds: number, toleranceMs: number, rule: SeekCore, dispatched?: () => void): Promise<CommandResult>;
};

// Diagnostic only: original source deadline, one initial exchange, muted decode.
export class AbemaProtectedPlayback {
  private player?: shaka.Player;
  private video?: HTMLVideoElement;
  private policy?: AbemaProtectedDashPolicy;
  private cdm?: AbemaCdmOwner;
  private readonly ownership = new TwitchOwnedLifetime();
  private used = false;
  private ended = false;
  private closure?: Promise<'confirmed' | 'unconfirmed'>;
  private timer?: ReturnType<typeof setTimeout>;
  private preparationTimer?: ReturnType<typeof setTimeout>;
  private frameHandle?: number;
  private refusedBoundary?: AbemaBoundary;
  private frames = 0;
  private firstMs?: number;
  private lastDecoded?: { positionMs: number; width: number; height: number };
  private stage: 'idle' | 'prepare' | 'ready' | 'play' | 'cleanup' = 'idle';
  private sdkCode?: number;
  // #722: the player's first error, as plain numbers: Shaka's category and
  // code, and how long before it the live stream crossed a period boundary.
  private playerError?: AbemaPlayerError;
  private lastClock = performance.now();
  private lastWall = Date.now();
  private viewer?: { source: Source; core: TimingCore; changed: () => void; quality: PlayerQuality; formats: PlayheadFormats;
    lifetime: AbortController; disposed: boolean; disposal?: Promise<void>; playIntent: number; wantsPlaying: boolean };
  private provider?: { source: ConfiguredProviderSource | DiagnosticProviderSource; changed: () => void; quality: ProviderDefaultQuality; formats: PlayheadFormats;
    lifetime: AbortController; disposed: boolean; disposal?: Promise<void>; playIntent: number; wantsPlaying: boolean };
  // #974: a live channel's or slot's in-memory rewind buffer, as Android's
  // (#568, #618): encrypted segments exactly as fetched, in this frame's
  // memory only, dropped with the player. Once playing, such a feed is moved
  // back into its window by the core's rule, not by Shaka (#895): whether it
  // has played since its last seek, as Android's player.
  private rewind?: { core: AbemaLiveCore; cache: LiveSegmentCache; recorder: DashLiveRecorder; hold?: PlayheadHold;
    started: boolean; playedSinceSeek: boolean; tick?: ReturnType<typeof setInterval> };

  constructor(private readonly mount: HTMLElement, private readonly binding: AbemaProtectedBinding, private readonly options: AbemaProtectedPlaybackOptions) {
    this.binding = Object.freeze({ ...binding, ...(binding.scope ? { scope: abemaAppScope(binding.scope) } : {}) });
    this.options = { ...options, ...(options.scope ? { scope: abemaAppScope(options.scope) } : {}), ...(options.fixture ? { fixture: { ...options.fixture } } : {}) };
  }

  private active(): void {
    const clock = performance.now(), wall = Date.now();
    if (clock < this.lastClock || wall < this.lastWall || clock >= this.binding.deadlineMs || wall >= this.binding.expiresAtMs) this.policy!.fail('EXPIRED');
    this.lastClock = clock; this.lastWall = wall;
    this.policy!.active();
    if (this.ended) throw new Error('Protected playback retired');
  }

  private armExpiry(): void {
    clearTimeout(this.timer);
    this.timer = abemaAppTimer(Math.min(this.binding.deadlineMs - performance.now(), this.binding.expiresAtMs - Date.now()), () => {
      try { this.active(); this.armExpiry(); } catch { void this.close(); }
    });
  }

  async prepare(): Promise<'ready' | 'refused'> {
    if (this.ended || this.used || !this.ownership.acquire()) return 'refused';
    this.used = true; this.stage = 'prepare';
    try {
      const remaining = Math.floor(Math.min(ABEMA_UNBOUNDED_MS, this.binding.deadlineMs - performance.now(), this.binding.expiresAtMs - Date.now()));
      if (!Number.isSafeInteger(remaining) || remaining < 1 || !this.options.scope && remaining > 120000 || typeof this.options.fetch !== 'function' || typeof this.options.transform !== 'function') throw new Error();
      const cdm = this.cdm = new AbemaCdmOwner(() => {
        try { this.policy?.fail('PROTECTION'); } catch {}
        if (!this.ended) void this.close();
      });
      const policy = this.policy = new AbemaProtectedDashPolicy(this.binding, { ...this.options, cdm });
      // A configured live channel or slot keeps a rewind buffer (#974); its
      // license path and one exchange are unchanged.
      const core = this.options.live;
      if (core && this.binding.live && this.options.scope?.mode === 'live') {
        const cache = new LiveSegmentCache(core), recorder = new DashLiveRecorder(core, cache);
        const rewind = this.rewind = { core, cache, recorder, started: false, playedSinceSeek: true };
        policy.attachRewind({
          // Each refresh is sized to how far behind live the feed is now.
          normalize: root => { this.followLive(); rewind.recorder.normalize(root, performance.now()); },
          declare: model => rewind.recorder.declare(model),
          serve: uri => rewind.cache.lease(uri, true),
          fetched: (uri, body) => rewind.cache.put(uri, body),
        });
        // The cache records through this player's own media transport.
        cache.attach((uri, signal) => policy.record(uri, signal));
      }
      if (typeof MediaSource === 'undefined' || typeof HTMLVideoElement.prototype.requestVideoFrameCallback !== 'function') policy.fail('RESOURCE');
      const permissions = document as Document & { featurePolicy?: { allowsFeature(name: string): boolean }; permissionsPolicy?: { allowsFeature(name: string): boolean } };
      if ((permissions.permissionsPolicy ?? permissions.featurePolicy)?.allowsFeature('encrypted-media') !== true) policy.fail('PROTECTION');
      const log = (shaka as unknown as { log: { setLevel(level: number): void; Level: { NONE: number } } }).log;
      log.setLevel(log.Level.NONE);
      shaka.polyfill.installAll(); cdm.install(); policy.install();
      shaka.media.ManifestParser.registerParserByMime('application/dash+xml', guardedDashFactory(policy));
      this.armExpiry();
      this.preparationTimer = setTimeout(() => { try { policy.fail('LIMIT'); } catch {} void this.close(); }, Math.min(30000, remaining));
      const video = this.video = document.createElement('video');
      video.playsInline = true; video.muted = true; video.setAttribute('aria-label', 'Owned protected replay diagnostic media');
      video.volume = this.viewer ? startingVolume(this.viewer.core) : PROVIDER_FRAME_STARTING_VOLUME;
      this.mount.append(video);
      const observer = this.viewer ?? this.provider;
      if (observer) for (const event of ['timeupdate', 'playing', 'pause', 'seeked', 'volumechange', 'resize', 'ended'])
        video.addEventListener(event, () => { if (!this.ended && !observer.disposed) { this.followLive(); observer.changed(); } }, { signal: observer.lifetime.signal });
      const rewind = this.rewind;
      if (rewind) {
        rewind.hold = holdPlayhead(video, () => this.behindWindow());
        // Any seek, the player's own included, as Media3's seek discontinuity.
        video.addEventListener('seeking', () => { rewind.playedSinceSeek = false; rewind.recorder.playhead(undefined, performance.now()); });
        video.addEventListener('timeupdate', () => {
          if (!video.paused && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) rewind.started = rewind.playedSinceSeek = true;
          // #722: the period it plays in, for its period boundaries.
          if (!video.seeking) rewind.recorder.playhead(video.currentTime, performance.now());
        });
      }
      const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
        if (this.ended || policy.lifetime.signal.aborted) return;
        try { this.active(); } catch { void this.close(); return; }
        const positionMs = Math.round(metadata.mediaTime * 1000);
        if (Number.isSafeInteger(positionMs) && positionMs >= 0 && Number.isSafeInteger(metadata.width) && metadata.width > 0 && metadata.width <= 16384 &&
          Number.isSafeInteger(metadata.height) && metadata.height > 0 && metadata.height <= 16384) {
          this.frames++; this.firstMs ??= positionMs; this.lastDecoded = { positionMs, width: metadata.width, height: metadata.height };
        }
        this.frameHandle = video.requestVideoFrameCallback(onFrame);
      };
      this.frameHandle = video.requestVideoFrameCallback(onFrame);
      const player = this.player = new shaka.Player();
      if (observer) player.addEventListener('mediaqualitychanged', event => {
        if (this.ended || observer.disposed || policy.lifetime.signal.aborted) return;
        try {
          const value = event as Event & { mediaQuality?: unknown; position?: unknown };
          const format = playheadFormat(value.mediaQuality, value.position);
          if (format) {
            if (format.kind === 'video') observer.formats.video = format;
            else observer.formats.audio = format;
            observer.changed();
          }
        } catch { /* No SDK object or exception reflection. */ }
      });
      policy.lifetime.signal.addEventListener('abort', () => { if (!this.ended) void this.close(); }, { once: true });
      player.addEventListener('error', event => {
        if (this.ended) return;
        const detail = (event as Event & { detail?: { code?: unknown; category?: unknown } }).detail;
        if (this.sdkCode === undefined && typeof detail?.code === 'number' && Number.isSafeInteger(detail.code) && detail.code > 0 && detail.code < 100000) this.sdkCode = detail.code;
        if (!this.playerError && typeof detail?.category === 'number' && Number.isSafeInteger(detail.category) && detail.category > 0 && detail.category <= 10) {
          const age = rewind?.recorder.periodBoundaryAgeMs(performance.now());
          this.playerError = { category: detail.category, code: this.sdkCode ?? null,
            periodBoundaryAgeMs: age !== undefined && Number.isSafeInteger(age) ? age : null };
        }
        try { if (policy.boundary === 'NONE') policy.fail(detail?.category === shaka.util.Error.Category.DRM ? 'PROTECTION' : 'RESOURCE'); } catch {}
        void this.close();
      });
      player.configure({ ...(this.viewer ? { abrFactory: this.viewer.quality.factory(
        player.getConfiguration().abrFactory as unknown as QualityShaka.extern.AbrManager.Factory) as unknown as shaka.extern.AbrManager.Factory } : {}),
        abr: this.viewer ? { enabled: true, allowAudioFallback: false, restrictToScreenSize: true, restrictToElementSize: false } : { enabled: false },
        manifest: { disableText: true, disableThumbnails: true, retryParameters: SHAKA_MEDIA_RETRY, raiseFatalErrorOnManifestUpdateRequestFailure: true,
          dash: { initialSegmentLimit: 1000, clockSyncUri: '' } },
        // The license request's only limit is the shared core's, set by the
        // policy as Android's helper times it (#1258); Shaka's own connection
        // (10 s) and stall timers would otherwise end it first.
        drm: { servers: { 'org.w3.clearkey': this.binding.licenseUri }, clearKeys: {},
          retryParameters: { maxAttempts: 1, connectionTimeout: 0, stallTimeout: 0, timeout: 0 },
          logLicenseExchange: false, preferredKeySystems: ['org.w3.clearkey'], parseInbandPsshEnabled: false,
          ignoreDuplicateInitData: true, renewalIntervalSec: 0, delayLicenseRequestUntilPlayed: false,
          initDataTransform: cdm.initDataTransform },
        streaming: { retryParameters: SHAKA_MEDIA_RETRY, segmentPrefetchLimit: 0, preferNativeHls: false, preferNativeDash: false,
          useNativeHlsForFairPlay: false, fallbackToNativeHlsOnMseError: false, allowMediaSourceRecoveries: false, maxDisabledTime: 0,
          failureCallback: (_error: unknown) => { if (!this.ended) { try { policy.fail('RESOURCE'); } catch {} void this.close(); } } } });
      // The core's buffer policy, as Android's player buffers (#1497).
      if (this.options.buffer && !applyBufferPolicy(player, this.options.buffer)) throw new Error();
      player.getNetworkingEngine()!.registerRequestFilter(async (type, request, context) => { await policy.admitPlayback(type, request, context); });
      player.getNetworkingEngine()!.registerResponseFilter((type, response) => { policy.filterResponse(type, response); });
      await player.attach(video); this.active();
      await player.load(this.binding.uri, undefined, 'application/dash+xml');
      // SDK load completion precedes its asynchronous initial license update.
      // Readiness belongs to the actual tracked native update, within the same
      // original preparation/source deadline; it never initiates another try.
      while (!cdm.evidence().updateAccepted) { this.active(); await new Promise(resolve => setTimeout(resolve, 25)); }
      clearTimeout(this.preparationTimer); this.active();
      const evidence = cdm.evidence();
      if (player.getLoadMode() !== shaka.Player.LoadMode.MEDIA_SOURCE || evidence.sessions !== 1 || evidence.messages !== 1 ||
        evidence.initialRequests !== 1 || evidence.responses !== 1 || evidence.updates !== 1 || !evidence.updateAccepted || evidence.violation) policy.fail('PROTECTION');
      if (this.rewind) this.rewind.tick = setInterval(() => this.resumeStale(), this.rewind.core.nativePlayerTuning().tickMs);
      this.stage = 'ready'; return 'ready';
    } catch { if (!this.policy) this.refusedBoundary = 'RESOURCE'; await this.close(); return 'refused'; }
  }

  // This facade is confined to the fixed owned/ad-free fixture. It does not
  // advertise timing, quality or audible provider capability in the proof API.
  fixtureViewer(source: Source, core: TimingCore, changed: () => void): PlayerSession {
    const fixture = this.options.fixture, expected = new URL(import.meta.env.BASE_URL + 'media/encrypted/manifest.mpd', location.origin).href;
    if (this.used || this.ended || this.viewer || this.provider || !fixture || source.kind !== 'fixture' || source.id !== 'owned-encrypted-dash' ||
      new URL(source.manifest, location.href).href !== expected || fixture.manifest !== expected || this.binding.uri !== expected ||
      fixture.licenseUri !== new URL(import.meta.env.BASE_URL + 'owned-protected-license', location.origin).href) throw new Error('Owned viewer refused');
    const viewer: NonNullable<AbemaProtectedPlayback['viewer']> = { source: Object.freeze({ ...source }), core, changed, quality: new PlayerQuality(core),
      formats: { basis: 'last-sdk-buffered-playhead' } as PlayheadFormats, lifetime: new AbortController(), disposed: false,
      disposal: undefined as Promise<void> | undefined, playIntent: 0, wantsPlaying: false };
    this.viewer = viewer;
    const ready = () => {
      if (viewer.disposed || this.ended || !this.player || !this.video || !['ready', 'play'].includes(this.stage)) return false;
      try { this.active(); return true; } catch { return false; }
    };
    const observe = (): Observation => {
      const loaded = ready(), video = this.video, range = loaded ? this.player!.seekRange() : undefined;
      const live = loaded ? this.player!.isLive() : undefined, origin = live ? range!.start : 0;
      const tracks = loaded ? this.player!.getVariantTracks() : [];
      return { id: viewer.source.id, state: viewer.disposed ? 'disposed' : this.ended ? 'failed' : loaded ? 'ready' : 'loading', live,
        positionMs: loaded ? milliseconds(video!.currentTime - origin) : undefined,
        durationMs: range ? milliseconds(range.end - origin) : undefined, windowStartMs: loaded ? milliseconds(origin) : undefined,
        defaultPositionMs: live && range ? milliseconds(range.end - origin) : undefined,
        paused: video?.paused ?? true, seeking: video?.seeking ?? false, width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0,
        volume: video?.volume ?? 1, muted: video?.muted ?? true, seekable: Boolean(range && range.end > range.start),
        qualities: tracks.map(track => track.id), activeQuality: tracks.find(track => track.active)?.id,
        quality: viewer.quality.snapshot(), playheadFormats: { basis: viewer.formats.basis,
          video: viewer.formats.video ? { ...viewer.formats.video } : undefined, audio: viewer.formats.audio ? { ...viewer.formats.audio } : undefined } };
    };
    const plan = (delta: bigint) => ready() ? relativePlan(core, observe(), delta, viewer.lifetime.signal) : { outcome: 'unavailable' as const };
    return {
      surface: this.mount,
      load: async () => { const result = await this.prepare(); changed(); return viewer.disposed ? 'cancelled' : result === 'ready' ? 'completed' : 'failed'; },
      observe,
      play: async (): Promise<CommandResult> => {
        if (!ready()) return 'unavailable';
        const intent = ++viewer.playIntent; viewer.wantsPlaying = true;
        try {
          await this.video!.play();
          if (!ready()) return 'cancelled';
          if (!viewer.wantsPlaying) { this.video!.pause(); return 'cancelled'; }
          if (intent !== viewer.playIntent) return 'cancelled';
          this.stage = 'play'; changed(); return 'completed';
        } catch (error) {
          if (!ready() || intent !== viewer.playIntent) return 'cancelled';
          if (error instanceof DOMException && error.name === 'NotAllowedError') { viewer.wantsPlaying = false; return 'blocked'; }
          try { this.policy!.fail('RESOURCE'); } catch {} await this.close(); return 'failed';
        }
      },
      pause: () => { viewer.wantsPlaying = false; ++viewer.playIntent; if (ready()) this.video!.pause(); },
      relativePlan: plan,
      seekRelative: (delta, full = false, accepted) => ready() ? dispatchRelativeSeek(plan(delta), delta, full,
        (seconds, tolerance, dispatched) => seekTo(core, this.video!, this.player!, viewer.lifetime.signal, ready, seconds, tolerance, dispatched), accepted) : Promise.resolve('unavailable'),
      seekLiveDefault: async () => {
        if (!ready()) return 'unavailable';
        if (!this.player!.isLive()) return 'unsupported';
        this.player!.goToLive(); return 'completed';
      },
      setGain: (volume, muted) => { if (ready() && Number.isFinite(volume) && volume >= 0 && volume <= 1 && typeof muted === 'boolean') {
        this.video!.volume = volume; this.video!.muted = muted;
      } },
      setQuality: id => {
        if (!ready()) return 'unavailable';
        if (id === undefined) { this.player!.configure({ abr: { enabled: true } }); return 'completed'; }
        const track = this.player!.getVariantTracks().find(candidate => candidate.id === id);
        if (!track) return 'unsupported';
        this.player!.configure({ abr: { enabled: false } }); this.player!.selectVariantTrack(track, false); return 'completed';
      },
      setQualityPreferences: (preferences: QualityPreferences) => {
        if (!ready()) return 'unavailable';
        if (viewer.quality.matches(preferences)) return 'completed';
        if (!viewer.quality.request(preferences)) return 'invalid';
        try {
          if (!this.player!.configure({ abr: { enabled: true } })) return 'failed';
          viewer.quality.dispatch(); viewer.quality.committed(); changed(); return 'completed';
        } catch { return 'failed'; } finally { viewer.quality.cancelDispatch(); }
      },
      dispose: () => viewer.disposal ??= (async () => {
        viewer.disposed = true;
        if (await this.close() !== 'confirmed') throw new Error('Owned viewer cleanup unconfirmed');
      })(),
    };
  }

  // Separate source-bound provider facade. An observed seek range/SDK track is
  // not permission to use the fixture's ad-free planner or manual ABR policy.
  // A configured replay's whole presentation seeks, as Android's replays do
  // (#1855): the app plans each seek with the shared core and this frame,
  // which has no core, only performs it (seekTo) with the core's step rule.
  providerViewer(source: DiagnosticProviderSource | ConfiguredProviderSource, packet: unknown, changed: () => void): ProviderViewer {
    const scope = this.options.scope, admitted = protectedAppBinding(packet, performance.now(), Date.now(), scope);
    if (this.used || this.ended || this.viewer || this.provider || this.options.fixture ||
        (scope ? source.kind !== 'provider' || source.id !== scope.sourceId : source.kind !== 'provider-diagnostic' || source.id !== ABEMA_SOURCE_ID) ||
        Object.keys(admitted).length !== Object.keys(this.binding).length ||
        Object.keys(admitted).some(key => key === 'scope' ? !sameAbemaScope(admitted.scope, this.binding.scope) :
          key === 'live' ? JSON.stringify(admitted.live) !== JSON.stringify(this.binding.live) :
          admitted[key as keyof typeof admitted] !== this.binding[key as keyof typeof admitted]))
      throw new Error('Protected provider viewer refused');
    const provider: NonNullable<AbemaProtectedPlayback['provider']> = { source: Object.freeze({ ...source }), changed, quality: new ProviderDefaultQuality(),
      formats: { basis: 'last-sdk-buffered-playhead' }, lifetime: new AbortController(), disposed: false, playIntent: 0, wantsPlaying: false };
    this.provider = provider;
    const ready = () => {
      if (provider.disposed || this.ended || !this.player || !this.video || !['ready', 'play'].includes(this.stage)) return false;
      try { this.active(); return true; } catch { return false; }
    };
    const observe = (): Observation => {
      const loaded = ready(), video = this.video, range = loaded ? this.liveWindow() : undefined;
      const live = loaded ? this.player!.isLive() : undefined, origin = live ? range!.start : 0;
      const evidence = this.evidence();
      // A configured replay's static presentation, and an ended broadcast
      // slot's static catch-up, as a replay's (#1855); a configured live
      // channel's or slot's window, which its rewind buffer widens (#974).
      const scope = this.options.scope;
      const seekable = !!range && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start &&
        ((scope?.mode === 'app' || scope?.mode === 'live' && scope.slotId !== undefined) && live === false ||
          scope?.mode === 'live' && !!this.rewind && live === true);
      return { id: provider.source.id, state: provider.disposed ? 'disposed' : this.ended ? 'failed' : loaded ? 'ready' : 'loading', live,
        positionMs: loaded ? milliseconds(video!.currentTime - origin) : undefined,
        durationMs: range ? milliseconds(range.end - origin) : undefined, windowStartMs: loaded ? milliseconds(origin) : undefined,
        defaultPositionMs: live && range ? milliseconds(range.end - origin) : undefined,
        paused: video?.paused ?? true, seeking: video?.seeking ?? false, width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0,
        volume: video?.volume ?? 1, muted: video?.muted ?? true, seekable, qualities: [],
        decodedFrames: Math.min(1000000, evidence.frames), mediaAdvanceMs: evidence.advancedMs, ended: loaded && video!.ended,
        quality: provider.quality.snapshot(), playheadFormats: { basis: provider.formats.basis,
          video: provider.formats.video ? { ...provider.formats.video } : undefined,
          audio: provider.formats.audio ? { ...provider.formats.audio } : undefined } };
    };
    return {
      surface: this.mount, observe,
      load: async () => { const result = await this.prepare(); changed(); return provider.disposed ? 'cancelled' : result === 'ready' ? 'completed' : 'failed'; },
      play: async (): Promise<CommandResult> => {
        if (!ready()) return 'unavailable';
        const intent = ++provider.playIntent; provider.wantsPlaying = true;
        try {
          await this.video!.play();
          if (!ready()) return 'cancelled';
          if (!provider.wantsPlaying) { this.video!.pause(); return 'cancelled'; }
          if (intent !== provider.playIntent) return 'cancelled';
          this.stage = 'play'; changed(); return 'completed';
        } catch (error) {
          if (!ready() || intent !== provider.playIntent) return 'cancelled';
          if (error instanceof DOMException && error.name === 'NotAllowedError') { provider.wantsPlaying = false; return 'blocked'; }
          try { this.policy!.fail('RESOURCE'); } catch {} await this.close(); return 'failed';
        }
      },
      pause: () => { provider.wantsPlaying = false; ++provider.playIntent; if (ready()) this.video!.pause(); },
      // This frame has no core to plan with; the app plans and calls seekTo.
      relativePlan: () => ({ outcome: ready() ? 'unsupported' : 'unavailable' }),
      seekRelative: () => Promise.resolve(ready() ? 'unsupported' : 'unavailable'),
      // The app's planned target, in this presentation's seconds, within its
      // seek range. `dispatched` runs once the element was asked to seek.
      seekTo: (seconds, toleranceMs, rule, dispatched) => {
        if (!ready()) return Promise.resolve('unavailable');
        if (!observe().seekable) return Promise.resolve('unsupported');
        const range = this.liveWindow()!;
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > range.end ||
          !Number.isSafeInteger(toleranceMs) || toleranceMs < 0) return Promise.resolve('invalid');
        return this.ownSeek(() => seekTo(rule, this.video!, this.player!, provider.lifetime.signal, ready, seconds, toleranceMs, dispatched));
      },
      seekLiveDefault: async () => {
        if (!ready()) return 'unavailable';
        if (!this.player!.isLive()) return 'unsupported';
        this.ownSeek(() => this.player!.goToLive()); return 'completed';
      },
      setGain: (volume, muted) => { if (ready() && Number.isFinite(volume) && volume >= 0 && volume <= 1 && typeof muted === 'boolean') {
        this.video!.volume = volume; this.video!.muted = muted;
      } },
      setQuality: id => ready() ? id === undefined ? 'completed' : 'unsupported' : 'unavailable',
      setQualityPreferences: preferences => {
        if (!ready()) return 'unavailable';
        const result = provider.quality.request(preferences); changed(); return result;
      },
      dispose: () => provider.disposal ??= (async () => {
        provider.disposed = true;
        if (await this.close() !== 'confirmed') throw new Error('Protected provider cleanup unconfirmed');
      })(),
    };
  }

  // The window the player may seek in: its seek range, except that a live
  // feed with a rewind buffer starts where its timelines' retained media
  // starts (#974). Shaka keeps references the provider dropped for as long
  // as the widened window lasts, whether or not their media is held, and
  // its seek range runs back that far.
  private liveWindow(): { start: number; end: number } | undefined {
    const player = this.player;
    if (!player) return undefined;
    const range = player.seekRange(), retained = this.rewind && player.isLive() ? this.rewind.recorder.retainedStart() : undefined;
    return { start: retained === undefined ? range.start : Math.max(range.start, retained), end: range.end };
  }

  // #618: the rewind buffer follows how far this feed is behind live,
  // including while it is paused (each manifest refresh asks).
  private followLive(): void {
    const rewind = this.rewind, player = this.player, video = this.video;
    if (!rewind || this.ended || !video || !player?.isLive() || !['ready', 'play'].includes(this.stage)) return;
    try {
      const range = this.liveWindow()!;
      const position = milliseconds(video.currentTime - range.start), duration = milliseconds(range.end - range.start);
      const behind = position === undefined || duration === undefined ? null : rewind.core.behindLiveMs(null, duration, position);
      if (behind !== null) rewind.cache.setBehindLiveMs(behind);
    } catch { /* The next refresh or event asks again. */ }
  }

  // A playing live feed whose playhead its window has passed; Shaka would
  // move it.
  private behindWindow(): boolean {
    const rewind = this.rewind, player = this.player, video = this.video;
    if (!rewind?.hold || !rewind.started || this.ended || !video || !player?.isLive()) return false;
    const start = this.liveWindow()?.start;
    return start !== undefined && Number.isFinite(start) && video.currentTime < start;
  }

  // #895: a playing live feed whose position and loaded media both lie
  // before its window resumes inside the oldest retained point, or at live
  // if it fell behind again before it played since its last seek, as the
  // core says and Android does. The web has no advertisement signal.
  private resumeStale(): void {
    const rewind = this.rewind, hold = rewind?.hold, player = this.player, video = this.video;
    if (!rewind || !hold || !rewind.started || this.ended || !video || !player?.isLive() || !['ready', 'play'].includes(this.stage)) return;
    try {
      const range = this.liveWindow()!, time = video.currentTime;
      const position = milliseconds(time - range.start), duration = milliseconds(range.end - range.start);
      const buffered = milliseconds(bufferedEnd(video.buffered, time) - range.start);
      if (position === undefined) return;
      const resume = rewind.core.staleLiveResume(position, buffered, duration, !video.paused, false, rewind.playedSinceSeek);
      if (resume?.kind === 'oldest') hold.own(() => { video.currentTime = range.start + resume.targetMs / 1000; });
      else if (resume?.kind === 'liveDefault') hold.own(() => player.goToLive());
    } catch { /* The next tick asks again. */ }
  }

  // A seek this player's owner asked for, which a live feed's hold admits.
  private ownSeek<T>(seek: () => T): T { const hold = this.rewind?.hold; return hold ? hold.own(seek) : seek(); }

  // Counts and sizes of a live feed's rewind buffer, for closed diagnostics
  // and tests; none without one.
  liveRewind(): LiveRewindDiagnostics | undefined { return this.rewind?.cache.diagnostics(); }

  async play(): Promise<'playing' | 'refused'> {
    if (this.ended || !this.video || this.stage !== 'ready') return 'refused';
    try {
      this.active(); await this.video.play(); this.active();
      if (this.stage !== 'ready') return 'refused'; this.stage = 'play'; return 'playing';
    } catch { await this.close(); return 'refused'; }
  }

  providerMediaKeysDetached(): boolean {
    // Standard native property, independent of SDK destroy resolution.
    try { return !!this.provider && !!this.video && this.video.mediaKeys === null; } catch { return false; }
  }

  // How the license request ended, for the app's failure reason (#1258).
  // How the first failing media request ended (#1263).
  mediaOutcome(): AbemaMediaOutcome { return this.policy?.mediaOutcome() ?? { failure: 'NONE', http: 0 }; }
  // #722: the player's first error, if it failed on one.
  playerFailure(): AbemaPlayerError | null { return this.playerError ? { ...this.playerError } : null; }
  // Whether a declared file's origin is pending approval (#1553).
  mediaApprovalNeeded(): boolean { return this.policy?.mediaApprovalNeeded() ?? false; }

  licenseOutcome(): AbemaLicenseOutcome { return this.policy?.licenseOutcome() ?? { failure: 'NONE', http: 0 }; }

  evidence() {
    const advance = this.lastDecoded && this.firstMs !== undefined ? this.lastDecoded.positionMs - this.firstMs : 0;
    return { stage: this.stage, boundary: this.policy?.boundary ?? this.refusedBoundary ?? 'NONE' as AbemaBoundary, http: this.policy?.http,
      publicationStage: this.policy?.publicationStage ?? 'IDLE', auxiliaryReason: this.policy?.auxiliaryReason,
      sdkCode: this.sdkCode, frames: this.frames, advancedMs: Number.isSafeInteger(advance) && advance >= 0 ? this.options.scope ? advance : advance <= 120000 ? advance : 0 : 0,
      width: this.lastDecoded?.width ?? 0, height: this.lastDecoded?.height ?? 0, counts: { ...this.policy?.counts },
      ...this.policy?.licenseEvidence(), cdm: this.cdm?.evidence() ?? { accesses: 0, mediaKeys: 0, sessions: 0, messages: 0,
        initialRequests: 0, responses: 0, updates: 0, updateAccepted: false, sessionClosed: false, violation: false } };
  }

  close(): Promise<'confirmed' | 'unconfirmed'> {
    if (!this.closure) {
      this.ended = true; this.stage = 'cleanup'; clearTimeout(this.timer); clearTimeout(this.preparationTimer);
      if (this.viewer) {
        this.viewer.wantsPlaying = false; ++this.viewer.playIntent; this.viewer.lifetime.abort(); this.viewer.quality.close();
        this.viewer.formats = { basis: 'last-sdk-buffered-playhead' };
      }
      if (this.provider) {
        this.provider.wantsPlaying = false; ++this.provider.playIntent; this.provider.lifetime.abort(); this.provider.quality.close();
        this.provider.formats = { basis: 'last-sdk-buffered-playhead' };
      }
      if (this.frameHandle !== undefined) this.video?.cancelVideoFrameCallback(this.frameHandle);
      // The rewind buffer's bodies go with the player.
      clearInterval(this.rewind?.tick); this.rewind?.cache.close();
      this.policy?.close(); this.video?.pause();
      const explicitCdmClose = this.cdm?.close() ?? Promise.resolve('confirmed' as const);
      this.closure = this.ownership.stop(async () => {
        let confirmed = false;
        try { confirmed = await explicitCdmClose === 'confirmed'; } catch {}
        try { await this.player?.destroy(); } catch { confirmed = false; }
        finally {
          // SDK destruction can swallow a rejected standard setMediaKeys(null).
          // Confirm detachment independently before reporting complete cleanup.
          try { if (this.video && this.video.mediaKeys !== null) confirmed = false; } catch { confirmed = false; }
          if (this.cdm && !this.cdm.restore()) confirmed = false;
          this.video?.removeAttribute('src'); this.video?.load(); this.video?.remove();
        }
        if (!confirmed) throw new Error('Protected cleanup unconfirmed');
      }).then(() => { this.viewer?.changed(); this.provider?.changed(); return 'confirmed' as const; },
        () => { this.viewer?.changed(); this.provider?.changed(); return 'unconfirmed' as const; });
    }
    return this.closure;
  }
}
