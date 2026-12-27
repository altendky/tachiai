import type { CommandResult, ConfiguredProviderSource, DiagnosticProviderSource, Observation, PlayerFailureRecord, PlayerSession, RelativePlan,
  TimingCore } from './player';
import type { QualityPreferences } from './quality';
import { ProviderDefaultQuality } from './provider-quality';
import { ABEMA_SOURCE_ID } from './provider-catalogue';
import { protectedAppBinding } from './abema-protected-binding';
import { ABEMA_UNBOUNDED_MS, abemaAppScope, abemaAppTimer, type AbemaAppScope } from './abema-app-scope';
import { awaitProviderFrame, providerFrameOrigin, type ProviderFramePort } from './provider-frame-channel';
import { playbackFailureOf, type PlaybackFailure, type PlaybackFailurePhase } from './playback-failure';
import { abemaAppRequestReason, abemaMediaRequestReason } from './abema-feed-failure';
import { coreMediaTiming } from './media-request-timer';
import { mediaRetryTable } from './media-retry';
import type { AbemaLicenseFailure, AbemaLicenseOutcome } from './abema-protected-dash-policy';
import type { AbemaMediaFailure, AbemaMediaOutcome } from './abema-dash-policy';
import type { AbemaPlayerError } from './abema-protected-playback';
import { diagnostic, playbackFailureDiagnostic } from './diagnostics';
import { commandSeekTable, dispatchRelativeSeek, relativePlan } from './player-commands';

// #722: the frame's player error: Shaka's category and code, and the
// milliseconds since a period boundary, as bounded integers in this order.
const playerErrorValid = (value: unknown): value is AbemaPlayerError | null => value === null ||
  exact(value, ['category', 'code', 'periodBoundaryAgeMs']) && Number.isSafeInteger(value.category) &&
  (value.category as number) >= 1 && (value.category as number) <= 10 &&
  (value.code === null || Number.isSafeInteger(value.code) && (value.code as number) > 0 && (value.code as number) < 100000) &&
  (value.periodBoundaryAgeMs === null || Number.isSafeInteger(value.periodBoundaryAgeMs) && (value.periodBoundaryAgeMs as number) >= 0);

export interface AbemaProviderDiagnostic {
  cleanup: 'pending' | 'confirmed' | 'unconfirmed';
  sessionCreated: boolean; updateAccepted: boolean; sessionClosed: boolean; mediaKeysDetached: boolean; violation: boolean;
  decodedFrames: number; mediaAdvanceMs: number;
}
// The frame's own API. The app never holds it: the frame runs at ABEMA's own
// origin and the app reaches these operations only through the frame port.
export interface AbemaProviderFrameBridge {
  initialize(wire: string, changed: () => void): Promise<CommandResult>;
  observe(): string; diagnostic(): string;
  play(): Promise<CommandResult>; pause(): void;
  seekLiveDefault(): Promise<CommandResult>;
  // A seek the app planned with the shared core (#1855): the target in the
  // presentation's seconds and the core's tolerance.
  seekTo(wire: string): Promise<{ result: CommandResult; dispatched: boolean }>;
  setGain(volume: number, muted: boolean): void;
  setQualityPreferences(wire: string): CommandResult;
  close(): Promise<'confirmed' | 'unconfirmed'>;
}
// The frame pushes snapshots on every change and periodically. A frame whose
// document goes away closes its port, and the session fails closed.
// A frame must acknowledge each command and confirm close within these limits.
const ACKNOWLEDGE_LIMIT_MS = 5000;
const CLOSE_LIMIT_MS = 10000;
const RESULTS: readonly CommandResult[] = ['completed', 'cancelled', 'unavailable', 'unsupported', 'blocked', 'failed', 'invalid',
  'unchanged', 'outside-window', 'ad-blocked'];
const consumed = new Set<string>();
const appConsumed = new Map<string, number>();
const base = import.meta.env.BASE_URL;
const refused = () => new Error('Protected provider frame refused');
const decimal = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
const LICENSE_FAILURES: readonly AbemaLicenseFailure[] = ['NONE', 'NO_ANSWER', 'TIMEOUT', 'REFUSED'];
const MEDIA_FAILURES: readonly AbemaMediaFailure[] = ['NONE', 'NO_ANSWER', 'REFUSED'];
const exact = (value: unknown, names: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).every(key => typeof key === 'string') &&
  Reflect.ownKeys(value).map(String).sort().join(',') === [...names].sort().join(',') &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(value => 'value' in value);

export class AbemaProviderFrame implements PlayerSession {
  readonly surface = document.createElement('iframe');
  private readonly source: DiagnosticProviderSource | ConfiguredProviderSource;
  private readonly scope?: Readonly<AbemaAppScope>;
  private readonly ownerSignal?: AbortSignal;
  private readonly ownerCurrent: () => boolean;
  // Whether ABEMA's requests go through a configured route (#1263).
  private readonly routed: () => boolean;
  private readonly ownerRetired = () => this.fail({ stage: 'cancelled', phase: this.phase });
  private readonly lifetime = new AbortController();
  private readonly owned: boolean;
  private deadline: number;
  private expiry: number;
  // The source preparation's readiness deadline, from load (#1554).
  private preparing = Infinity;
  private lastClock = performance.now();
  private lastWall = Date.now();
  private state: Observation['state'] = 'loading';
  private failed?: PlaybackFailure;
  private phase: PlaybackFailurePhase = 'source';
  private timer?: ReturnType<typeof setTimeout>;
  private url?: string;
  private readonly origin: string;
  private port?: ProviderFramePort;
  private observation?: string;
  // Commands reach the frame asynchronously. Until the frame acknowledges the
  // latest one, observations show what was requested rather than stale state.
  private sent = 0;
  private pending: Partial<Pick<Observation, 'volume' | 'muted' | 'paused' | 'quality'>> = {};
  private pendingSince?: number;
  private readonly quality = new ProviderDefaultQuality();
  private initialized = false;
  private lost = false;
  private loading?: Promise<CommandResult>;
  private disposal?: Promise<void>;
  private childClose?: Promise<'confirmed' | 'unconfirmed'>;
  private last: Observation;
  private receipt: AbemaProviderDiagnostic = { cleanup: 'pending', sessionCreated: false, updateAccepted: false,
    sessionClosed: false, mediaKeysDetached: false, violation: false, decodedFrames: 0, mediaAdvanceMs: 0 };
  private license = 'NONE';
  // How the frame's license request ended, from its diagnostic (#1258).
  private licenseOutcome: AbemaLicenseOutcome = { failure: 'NONE', http: 0 };
  // How the media request the frame first failed on ended, from its diagnostic (#1263).
  private mediaOutcome: AbemaMediaOutcome = { failure: 'NONE', http: 0 };
  // Whether the frame refused a declared file whose origin is pending
  // approval, from its diagnostic (#1553); once set it stays.
  private mediaApproval = false;
  // Whether a live source's refused first manifest shows the channel not
  // airing, by the shared core's rule (#1553), as Android's.
  private notAiring?: boolean;
  // #722: the frame's player error, from its diagnostic; once set it stays.
  private playerError?: AbemaPlayerError;

  constructor(source: DiagnosticProviderSource | ConfiguredProviderSource, private readonly core: TimingCore, private readonly changed: () => void,
    private readonly fresh: (signal?: AbortSignal) => Promise<unknown>, options: { lifetimeMs?: number; ownedFixture?: true; scope?: AbemaAppScope;
      signal?: AbortSignal; current?: () => boolean; routed?: () => boolean } = {}) {
    const budget = options.lifetimeMs ?? 120000;
    this.scope = options.scope ? abemaAppScope(options.scope) : undefined;
    if ((this.scope ? source.kind !== 'provider' || source.id !== this.scope.sourceId : source.kind !== 'provider-diagnostic' || source.id !== ABEMA_SOURCE_ID) || typeof fresh !== 'function' ||
      !Number.isSafeInteger(budget) || budget < 1 || budget > 120000 || options.signal?.aborted ||
      options.current !== undefined && typeof options.current !== 'function' || options.routed !== undefined && typeof options.routed !== 'function' ||
      options.ownedFixture !== undefined && (options.ownedFixture !== true || location.origin !== 'http://127.0.0.1:4201')) throw refused();
    const origin = providerFrameOrigin('abema'); if (!origin) throw refused(); this.origin = origin;
    this.source = Object.freeze({ id: source.id, kind: source.kind }); this.owned = options.ownedFixture === true;
    this.ownerSignal = options.signal; this.ownerCurrent = options.current ?? (() => true); this.routed = options.routed ?? (() => false);
    // The runtime's remaining whole-trial budget is consumed before fresh work.
    this.deadline = performance.now() + budget; this.expiry = Date.now() + budget;
    this.last = { id: source.id, state: 'loading', paused: true, seeking: false, width: 0, height: 0,
      volume: 1, muted: true, seekable: false, qualities: [], quality: new ProviderDefaultQuality().snapshot(),
      playheadFormats: { basis: 'last-sdk-buffered-playhead' }, decodedFrames: 0, mediaAdvanceMs: 0 };
    this.surface.title = 'Protected replay media'; this.surface.tabIndex = -1;
    // Name the provider frame origin: the frame is navigated there after it is
    // created, so the default 'src' allowlist would not match it.
    this.surface.allow = `autoplay ${origin}; encrypted-media ${origin}`;
    // Provider code may run scripts but never navigate, open or submit anything.
    // It keeps its own origin, which is already separate from the app's.
    this.surface.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    Object.assign(this.surface.style, { border: '0', width: '100%', height: '100%', display: 'block', pointerEvents: 'none' });
    this.arm(); this.ownerSignal?.addEventListener('abort', this.ownerRetired, { once: true });
  }
  private arm() { clearTimeout(this.timer); this.timer = abemaAppTimer(Math.min(this.deadline - performance.now(), this.expiry - Date.now(),
    this.phase === 'media' ? Infinity : this.preparing - performance.now()), () => {
    if (this.active()) this.arm();
  }); }
  private connected(): boolean {
    return !this.lost && !!this.port?.open && this.surface.isConnected;
  }
  private snapshot = (name: string, value: unknown) => {
    if (this.state === 'disposed' || this.lost) return;
    if (name === 'gone') { this.lost = true; this.fail(this.mediaFailure()); return; }
    if (name === 'notAiring') { this.liveStart(value); return; }
    if (name !== 'snapshot' || !exact(value, ['observation', 'diagnostic', 'changed', 'acknowledged']) || typeof value.observation !== 'string' ||
      value.observation.length > 16384 || typeof value.diagnostic !== 'string' || typeof value.changed !== 'boolean' ||
      !Number.isSafeInteger(value.acknowledged) || (value.acknowledged as number) < 0 || (value.acknowledged as number) > this.sent) { this.fail(this.mediaFailure()); return; }
    this.observation = value.observation;
    if (value.acknowledged === this.sent) { this.pending = {}; this.pendingSince = undefined; }
    // Requested values stand in only briefly; a frame that never applies them fails.
    // The ready player stopped applying commands: Android's player failure.
    else if (this.pendingSince !== undefined && performance.now() - this.pendingSince > ACKNOWLEDGE_LIMIT_MS) { this.fail({ stage: 'timeout', phase: 'media', reason: 'player-failed' }); return; }
    try { this.readDiagnostic(value.diagnostic); } catch { this.fail(this.mediaFailure()); return; }
    if (value.changed && this.initialized && this.active()) this.changed();
  };
  private active(): boolean {
    if (this.state === 'failed' || this.state === 'disposed') return false;
    const retired = { stage: 'cancelled', phase: this.phase } as const;
    try { if (this.ownerSignal?.aborted || !this.ownerCurrent()) { this.fail(retired); return false; } }
    catch { this.fail(retired); return false; }
    const clock = performance.now(), wall = Date.now();
    // A prepared feed that reaches its viewing window or budget end is Android's
    // playback limit; before that, its preparation deadline. Its source
    // preparation also has Android's readiness deadline.
    if (clock < this.lastClock || wall < this.lastWall || clock >= this.deadline || wall >= this.expiry ||
      this.phase !== 'media' && clock >= this.preparing) {
      this.fail({ stage: 'timeout', phase: this.phase, reason: this.state === 'ready' ? 'playback-limit' : 'preparation-timeout' }); return false;
    }
    this.lastClock = clock; this.lastWall = wall;
    if (this.port && !this.connected()) { this.lost = true; this.fail(this.mediaFailure()); return false; }
    return true;
  }
  // The frame refused its live source's first manifest (#1553) and asked
  // its shared core whether that shows the channel not airing. Only the
  // answer crosses the port, once, before the failure it explains.
  private liveStart(value: unknown) {
    if (this.scope?.mode !== 'live' || this.state !== 'loading' || this.phase !== 'media' || this.notAiring !== undefined ||
      typeof value !== 'boolean') { this.fail(this.mediaFailure()); return; }
    this.notAiring = value;
  }
  failure(): PlaybackFailure | undefined { return this.state === 'failed' ? this.failed : undefined; }
  // #722: a failed feed's player evidence for its retry burst: the player's
  // own failure record for its error (the core's reading of Shaka's) and how
  // long before it the live stream crossed a period boundary.
  failureEvidence(): PlayerFailureRecord | undefined {
    const error = this.state === 'failed' ? this.playerError : undefined;
    if (!error) return undefined;
    return { playerFailure: this.core.shakaPlayerFailureEvidence(error.category, error.code) ?? null, periodBoundaryAgeMs: error.periodBoundaryAgeMs };
  }
  // Android's reasons for its helper's license step (CachedPrototypeAbemaSession):
  // its timer, then the core's rule for how the request ended (no HTTP
  // answer, or an answer other than 200), else a license failure. Anything
  // else the frame fails on is its player's failure, unless it was a media
  // request that failed or ran out of time without a usable answer, which is
  // Android's REQUEST_FAILED by the core's rule (#1263).
  private mediaFailure(): PlaybackFailure {
    // Android's CDN review (#1553): an origin pending approval decides the
    // feed's failure before anything else, as its fail() does.
    if (this.mediaApproval) return { stage: 'media', phase: 'media', reason: 'media-approval-required' };
    // An unprotected channel start: the same refusal, worded as not airing.
    if (this.notAiring) return { stage: 'stream', phase: 'media', reason: 'channel-not-airing' };
    const license = this.licenseOutcome;
    if (license.failure === 'NONE') {
      const media = this.mediaOutcome, status = media.failure === 'REFUSED' ? media.http : undefined;
      const reason = abemaMediaRequestReason(this.core, media);
      // Otherwise its player's own failure, with the core's category for
      // Shaka's error, as Android's player failure carries Media3's (#722).
      const player = !reason && this.playerError ? this.core.shakaPlayerFailure(this.playerError.category, this.playerError.code, false) : undefined;
      const category = player?.event === 'playerFailed' ? player.category ?? undefined : undefined;
      return { stage: 'media', phase: 'media', ...(reason ? { reason } : category ? { reason: 'player-failed', playerCategory: category } : {}),
        ...(status === undefined ? {} : { httpStatus: status }) };
    }
    if (license.failure === 'TIMEOUT') return { stage: 'timeout', phase: 'license', reason: 'preparation-timeout' };
    const status = license.http === 0 ? undefined : license.http;
    const reason = abemaAppRequestReason(this.core, license.failure === 'NO_ANSWER', status) ?? 'license-failed';
    return { stage: 'media', phase: 'license', reason, ...(status === undefined ? {} : { httpStatus: status }) };
  }
  private fail(cause: PlaybackFailure = { stage: 'unknown', phase: this.phase }) {
    if (this.state === 'failed' || this.state === 'disposed') return;
    playbackFailureDiagnostic('abemaPlayback', this.scope ? this.scope.mode === 'live' ? 'live' : 'replay' : undefined, cause);
    this.failed = cause; this.state = 'failed'; this.lifetime.abort(); clearTimeout(this.timer); this.quality.close();
    if (this.initialized && this.port?.open && !this.lost) { try { void this.closeChild().catch(() => {}); } catch {} }
    this.changed();
  }
  private async wait<T>(work: Promise<T>): Promise<T> {
    if (this.lifetime.signal.aborted) throw refused();
    let abort: (() => void) | undefined;
    try { return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      abort = () => reject(refused()); this.lifetime.signal.addEventListener('abort', abort, { once: true });
    })]); } finally { if (abort) this.lifetime.signal.removeEventListener('abort', abort); }
  }
  admitting(): boolean { return this.state === 'loading' && this.phase !== 'media'; }
  // Its owner's grant and route are current, its viewing deadline has not
  // passed and its frame still answers, as Android's ABEMA session
  // canContinue. Unlike active(), this never fails the feed.
  admitted(): boolean {
    if (this.state === 'failed' || this.state === 'disposed') return false;
    try { if (this.ownerSignal?.aborted || !this.ownerCurrent()) return false; } catch { return false; }
    const clock = performance.now(), wall = Date.now();
    return clock >= this.lastClock && wall >= this.lastWall && clock < this.deadline && wall < this.expiry && (!this.port || this.connected());
  }
  load(): Promise<CommandResult> {
    if (this.loading) return this.loading;
    if (!this.active()) return Promise.resolve(this.state === 'disposed' ? 'cancelled' : 'failed');
    this.loading = (async () => {
      try {
        const beforeFresh = performance.now(), beforeFreshWall = Date.now();
        // Android's readiness deadline (#1554): the source's preparation, until
        // the protected media's own preparation starts, has the shared core's
        // readiness time. The guest lifetime and packet deadline still apply.
        this.preparing = beforeFresh + this.core.abemaPreparationLimits().readinessMs; this.arm();
        const value = await this.wait(this.fresh(this.lifetime.signal));
        // A live channel or slot packet names its licensed content instead of
        // a replay's episode, advertisement and protection (#885).
        const live = this.scope?.mode === 'live';
        if (!this.active() || !exact(value, ['request', 'userId', 'licenseUri', 'requestStartedNs']) ||
          !decimal(value.requestStartedNs) || !exact(value.request, live ? ['contentType', 'contentId', 'nonce', 'uri', 'mediaToken',
            'clockSampleNs', 'deadlineNs', 'expiresAtMs'] : ['episodeId', 'nonce', 'uri', 'advertisement', 'mediaToken',
            'protection', 'adMode', 'clockSampleNs', 'deadlineNs', 'expiresAtMs']) ||
          !decimal(value.request.clockSampleNs) || !decimal(value.request.deadlineNs)) throw refused();
        const started = BigInt(value.requestStartedNs), sample = BigInt(value.request.clockSampleNs), end = BigInt(value.request.deadlineNs);
        if (started > sample || sample >= end || end > started + 120000000000n) throw refused();
        if (this.scope) {
          // Normal source preparation runs in this browser owner. A cached
          // packet cannot reset its setup deadline on a later fresh callback.
          const now = performance.now(), nowNs = BigInt(Math.floor(now * 1000000));
          if (started < BigInt(Math.floor(beforeFresh * 1000000)) || sample > nowNs || end <= nowNs) throw refused();
          this.deadline = Math.min(this.deadline, Number(end) / 1000000);
        }
        this.deadline = Math.min(this.deadline, beforeFresh + Number(end - started) / 1000000);
        // A live channel has no provider viewing window.
        const viewingDeadline = !this.scope ? this.deadline : live && value.request.expiresAtMs === null ? Infinity :
          beforeFresh + ((value.request.expiresAtMs as number) - beforeFreshWall);
        const packet = { request: value.request, userId: value.userId, licenseUri: value.licenseUri, deadlineMs: viewingDeadline };
        // This page has the shared core, so the packet's source and license
        // pass the core's own rules (#1373); the frame checks them again with
        // its tested copy.
        const binding = protectedAppBinding(packet, performance.now(), Date.now(), this.scope, this.core);
        // No caller-held object may change the fully validated advertisement,
        // token or URI while the separate child document loads asynchronously.
        packet.request = structuredClone(value.request);
        if (this.scope) {
          for (const [nonce, expiry] of appConsumed) if (expiry <= performance.now()) appConsumed.delete(nonce);
          if (appConsumed.has(binding.nonce) || appConsumed.size >= 4096) throw refused();
          appConsumed.set(binding.nonce, Number(end) / 1000000);
        } else {
          if (consumed.has(binding.nonce) || consumed.size >= 32) throw refused(); consumed.add(binding.nonce);
        }
        if (!this.scope) this.expiry = Math.min(this.expiry, binding.expiresAtMs);
        this.arm();
        this.phase = 'media';
        const url = new URL(base + (this.scope ? 'abema-app-player.html' : 'abema-provider-frame.html'), this.origin);
        url.searchParams.set('mediaOrigin', new URL(binding.uri).origin); if (this.owned) url.searchParams.set('owned', '1');
        this.url = url.href;
        if (!this.active() || !this.surface.isConnected || !this.surface.contentWindow) throw refused();
        const connected = awaitProviderFrame(this.surface, this.origin, this.lifetime.signal);
        // Replace initial about:blank; public origin only, no extra Back entry.
        this.surface.contentWindow.location.replace(this.url);
        const port = this.port = await this.wait(connected);
        port.onEvent(this.snapshot); port.onClose(() => { if (this.state !== 'disposed') { this.lost = true; this.fail(this.mediaFailure()); } });
        if (!this.active() || !this.connected()) throw refused();
        // Each document has its own clock, so the frame receives the time left.
        const remaining = Math.floor(Math.min(ABEMA_UNBOUNDED_MS, viewingDeadline - performance.now(), binding.expiresAtMs - Date.now()));
        if (remaining < 1) throw refused();
        const { deadlineMs: _deadline, ...timeless } = packet;
        // The frame has no core, so it receives the core's limit for one
        // request, which its license request uses as Android's helper does (#1258),
        // its media request limits, as Android's player (#1263), and its
        // limits on what one manifest may declare, as Android's (#1276), its
        // retry rule for a failed media request (#1279) and its buffer
        // policy (#1497), and its command seek rule (#1855).
        const wire = JSON.stringify({ source: this.source, packet: timeless, remainingMs: remaining,
          requestMs: this.core.abemaRequestLimits().requestMs, media: coreMediaTiming(this.core, this.routed() === true),
          admission: { ...this.core.dashAdmissionLimits(), ...this.core.dashManifestLimits() }, retry: mediaRetryTable(this.core),
          buffer: this.core.playerBufferPolicy(), seek: commandSeekTable(this.core), ...(this.scope ? { scope: this.scope } : {}) });
        if (wire.length > 32768) throw refused();
        this.initialized = true;
        const result = await this.wait(port.call('initialize', wire));
        if (!this.active() || !this.connected()) throw refused();
        if (result !== 'completed') throw refused();
        if (this.scope) {
          this.deadline = viewingDeadline; this.expiry = binding.expiresAtMs;
          if (!this.active()) throw refused(); this.arm();
        }
        this.state = 'ready'; this.changed(); return 'completed';
      } catch (error) {
        // A classified source refusal, else the step in progress; never its text.
        if (this.state !== 'disposed') this.fail(playbackFailureOf(error) ?? (this.phase === 'media' ? this.mediaFailure() : { stage: 'unknown', phase: 'source' }));
        return this.state === 'disposed' ? 'cancelled' : 'failed';
      }
    })(); return this.loading;
  }
  observe(): Observation {
    if (this.active() && this.initialized && this.observation !== undefined) {
      try {
        const value = JSON.parse(this.observation) as Observation;
        // Only a configured replay or an ended slot's catch-up (#1855), or a
        // live channel or slot (#974) seeks, with its position in its window.
        if (value.id !== this.source.id || !['ready', 'loading', 'failed', 'disposed'].includes(value.state) || !value.quality ||
          typeof value.seekable !== 'boolean' || value.seekable && !this.windowSeekable(value) ||
          value.ended !== undefined && typeof value.ended !== 'boolean' ||
          !Array.isArray(value.qualities) || value.qualities.length) throw refused();
        this.last = { ...value, ...structuredClone(this.pending) };
        if (value.state === 'failed' || value.state === 'disposed') this.fail(this.mediaFailure());
      } catch { this.fail(this.mediaFailure()); }
    }
    return JSON.parse(JSON.stringify({ ...this.last, state: this.state }));
  }
  private readDiagnostic(wire: unknown) {
    if (typeof wire !== 'string' || wire.length > 1024) throw refused();
    const value = JSON.parse(wire);
    if (!exact(value, ['sessionCreated', 'updateAccepted', 'sessionClosed', 'mediaKeysDetached', 'violation', 'license', 'media', 'mediaApproval',
      'decodedFrames', 'mediaAdvanceMs', 'playerError']) || typeof value.mediaApproval !== 'boolean' || this.mediaApproval && !value.mediaApproval ||
      !playerErrorValid(value.playerError) || this.playerError !== undefined && (value.playerError === null ||
        JSON.stringify(value.playerError) !== JSON.stringify(this.playerError)) ||
      !exact(value.media, ['failure', 'http']) || !MEDIA_FAILURES.includes(value.media.failure as AbemaMediaFailure) ||
      !Number.isSafeInteger(value.media.http) || (value.media.failure === 'REFUSED' ?
        (value.media.http as number) < 100 || (value.media.http as number) > 599 || [200, 206].includes(value.media.http as number) : value.media.http !== 0) ||
      this.mediaOutcome.failure !== 'NONE' && (value.media.failure !== this.mediaOutcome.failure || value.media.http !== this.mediaOutcome.http) ||
      ['sessionCreated', 'updateAccepted', 'sessionClosed', 'mediaKeysDetached', 'violation'].some(key => typeof value[key] !== 'boolean') ||
      !exact(value.license, ['failure', 'http']) || !LICENSE_FAILURES.includes(value.license.failure as AbemaLicenseFailure) ||
      !Number.isSafeInteger(value.license.http) || (value.license.failure === 'REFUSED' ?
        value.license.http !== 0 && ((value.license.http as number) < 100 || (value.license.http as number) > 599) : value.license.http !== 0) ||
      // Once the request has ended, how it ended never changes.
      this.licenseOutcome.failure !== 'NONE' && (value.license.failure !== this.licenseOutcome.failure || value.license.http !== this.licenseOutcome.http) ||
      !Number.isSafeInteger(value.decodedFrames) || (value.decodedFrames as number) < 0 || (value.decodedFrames as number) > 1000000 ||
      !Number.isSafeInteger(value.mediaAdvanceMs) || (value.mediaAdvanceMs as number) < 0 || !this.scope && (value.mediaAdvanceMs as number) > 120000) throw refused();
    const { license: outcome, media, mediaApproval, playerError, ...receipt } = value;
    this.mediaApproval = mediaApproval as boolean;
    if (playerError) this.playerError = { ...playerError as AbemaPlayerError };
    this.licenseOutcome = { failure: (outcome as AbemaLicenseOutcome).failure, http: (outcome as AbemaLicenseOutcome).http };
    this.mediaOutcome = { failure: (media as AbemaMediaOutcome).failure, http: (media as AbemaMediaOutcome).http };
    this.receipt = { cleanup: this.receipt.cleanup, ...receipt } as AbemaProviderDiagnostic;
    // The frame's license exchange as it changes (#1206): its key session and
    // whether the license was accepted; the license itself never leaves the frame.
    const license = value.violation ? 'VIOLATION' : value.sessionClosed ? 'CLOSED' : value.updateAccepted ? 'ACCEPTED'
      : value.sessionCreated ? 'SESSION_CREATED' : 'NONE';
    if (license !== this.license) {
      this.license = license;
      diagnostic('abemaPlayback', [['kind', this.scope ? this.scope.mode === 'live' ? 'live' : 'replay' : undefined], ['license', license]]);
    }
  }
  diagnostic(): AbemaProviderDiagnostic { return { ...this.receipt }; }
  play(): Promise<CommandResult> {
    if (!this.active() || this.state !== 'ready' || !this.port) return Promise.resolve('unavailable');
    return this.port.call('play').then(value => {
      if (!RESULTS.includes(value as CommandResult)) throw refused();
      return this.active() && this.connected() ? value as CommandResult : 'cancelled';
    }).catch(() => { this.fail(this.mediaFailure()); return 'failed'; });
  }
  // The frame's player returns to its own live default position, as
  // Android's ABEMA player does.
  seekLiveDefault(): Promise<CommandResult> {
    if (!this.active() || this.state !== 'ready' || !this.port) return Promise.resolve('unavailable');
    return this.port.call('seekLiveDefault').then(value => {
      if (!RESULTS.includes(value as CommandResult)) throw refused();
      return this.active() && this.connected() ? value as CommandResult : 'cancelled';
    }).catch(() => { this.fail(this.mediaFailure()); return 'failed'; });
  }
  private command(method: string, value: unknown, requested: AbemaProviderFrame['pending']) {
    if (!this.port) return;
    Object.assign(this.pending, requested); this.pendingSince ??= performance.now();
    this.port.send(method, { sequence: ++this.sent, value });
  }
  pause() { if (this.active() && this.state === 'ready') this.command('pause', null, { paused: true }); }
  // A configured replay's frame reports its whole presentation as seekable,
  // as does an ended broadcast slot's static catch-up (#1855), and a
  // configured live channel's or slot's its window, which its rewind buffer
  // widens (#974). A live position can lie before its window.
  private windowSeekable(value: Observation): boolean {
    const ms = (item: unknown) => Number.isSafeInteger(item) && (item as number) >= 0;
    if (this.scope?.mode === 'app' || this.scope?.mode === 'live' && this.scope.slotId !== undefined && value.live === false)
      return value.live === false && ms(value.positionMs) && ms(value.durationMs) &&
        (value.durationMs as number) > 0 && value.windowStartMs === 0;
    return this.scope?.mode === 'live' && value.live === true && Number.isSafeInteger(value.positionMs) && ms(value.durationMs) &&
      (value.durationMs as number) > 0 && ms(value.windowStartMs) && ms(value.defaultPositionMs);
  }
  // A configured replay or an ended slot's catch-up (#1855), or a live
  // channel or slot (#974), seeks with the shared core's plans, as Android's
  // do; the frame performs the planned seek.
  relativePlan(delta: bigint): RelativePlan {
    if (!this.active() || this.state !== 'ready') return { outcome: 'unavailable' };
    const value = this.observe();
    if (value.state !== 'ready' || !value.seekable) return { outcome: value.state === 'ready' ? 'unsupported' : 'unavailable' };
    return relativePlan(this.core, value, delta, this.lifetime.signal);
  }
  // The frame's snapshots trail its playhead by up to a few hundred
  // milliseconds, more than a Timing step, so the seek is planned on a
  // fresh observation of the frame.
  async seekRelative(delta: bigint, fullStep = false, dispatched?: () => void): Promise<CommandResult> {
    const port = this.port;
    if (!port || !this.active() || this.state !== 'ready' || !this.observe().seekable) return this.relativePlan(delta).outcome as CommandResult;
    let fresh: unknown;
    try { fresh = await port.call('observe'); } catch { this.fail(this.mediaFailure()); return 'failed'; }
    if (!this.active() || !this.connected() || this.port !== port) return 'cancelled';
    if (typeof fresh !== 'string' || fresh.length > 16384) { this.fail(this.mediaFailure()); return 'failed'; }
    this.observation = fresh;
    return dispatchRelativeSeek(this.relativePlan(delta), delta, fullStep, (seconds, toleranceMs, accepted) => {
      if (!this.active() || this.state !== 'ready') return Promise.resolve('unavailable');
      return port.call('seekTo', JSON.stringify({ seconds, toleranceMs })).then(value => {
        if (!exact(value, ['result', 'dispatched']) || !RESULTS.includes(value.result as CommandResult) || typeof value.dispatched !== 'boolean') throw refused();
        if (value.dispatched) accepted?.();
        return this.active() && this.connected() ? value.result as CommandResult : 'cancelled';
      }).catch((): CommandResult => { this.fail(this.mediaFailure()); return 'failed'; });
    }, dispatched);
  }
  setGain(volume: number, muted: boolean) {
    if (this.active() && this.state === 'ready' && Number.isFinite(volume) && volume >= 0 && volume <= 1 && typeof muted === 'boolean')
      this.command('setGain', { volume, muted }, { volume, muted });
  }
  setQuality(id?: number): CommandResult { return this.active() && this.state === 'ready' ? id === undefined ? 'completed' : 'unsupported' : 'unavailable'; }
  setQualityPreferences(value: QualityPreferences): CommandResult {
    if (!this.active() || this.state !== 'ready' || !this.port) return 'unavailable';
    // The frame applies the same provider-default policy; its answer is known here.
    const result = this.quality.request(value);
    if (result !== 'invalid') this.command('setQualityPreferences', JSON.stringify(value), { quality: this.quality.snapshot() });
    return result;
  }
  private closeChild() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A frame that never answers is reported as unconfirmed cleanup.
    const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(refused()), CLOSE_LIMIT_MS); });
    return this.childClose ??= Promise.race([this.port!.call('close'), limit]).finally(() => clearTimeout(timer)).then(value => {
      if (!exact(value, ['close', 'diagnostic']) || (value.close !== 'confirmed' && value.close !== 'unconfirmed')) throw refused();
      this.readDiagnostic(value.diagnostic); return value.close;
    });
  }
  dispose(): Promise<void> {
    if (!this.disposal) {
      this.state = 'disposed'; this.lifetime.abort(); clearTimeout(this.timer); this.ownerSignal?.removeEventListener('abort', this.ownerRetired);
      this.quality.close();
      this.disposal = (async () => {
        try {
          if (this.initialized || this.port) {
            if (this.lost || !this.port?.open || !this.surface.isConnected) throw refused();
            const close = await this.closeChild();
            if (close !== 'confirmed') throw refused();
            if (this.receipt.sessionCreated && (!this.receipt.sessionClosed || !this.receipt.mediaKeysDetached)) throw refused();
          }
          this.receipt.cleanup = 'confirmed'; this.port?.close(); this.surface.remove();
        } catch { this.receipt.cleanup = 'unconfirmed'; throw refused(); }
      })();
    }
    return this.disposal;
  }
}
