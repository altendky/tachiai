import { abemaAppBody, AbemaAppRuntime } from './abema-app-runtime';
import { abemaAppExact, abemaAppJson, abemaAppToken } from './abema-app-json';
import { ABEMA_APP_REPLAY, eligibleAbemaAppReplay, validateAbemaAppSelection } from './abema-app-replay';
import { abemaAppLiveScope, abemaAppReplayScope, type AbemaAppLiveScope, type AbemaAppReplayScope } from './abema-app-scope';
import { ABEMA_APP_GUEST_ACCESS, AbemaAppLiveRefusal, abemaAppLiveChannel, abemaAppRefusedBy, abemaAppRegion, abemaAppSlotPlan,
  validateAbemaAppLiveSelection, type AbemaAppLivePlaylists, type AbemaAppSlotPlan } from './abema-app-live';
import { loadAbemaMediaCore, loadAbemaProviderCore, type AbemaProviderCore, type AbemaQueryPair } from './abema-media-core';
import { webFeedReason } from './feed-failure';
import type { AbemaAccountFailure } from '../../../build/core/web/tachiai_core_web.js';
import type { AbemaAppOutcomeCore } from './abema-feed-failure';
import { ABEMA_WORKER_STAGES, httpStatus, PlaybackFailureError, type PlaybackFailure, type PlaybackFailurePhase,
  type PlaybackFailureStage } from './playback-failure';
import { diagnostic } from './diagnostics';

// metadata: a guest only for catalog reads (the series content list, #622),
// as Android's metadata runtime: guest login and profile, no media token, and
// it never prepares a source. outcomes: the shared core's rule for a
// request's failure (#991), which a playback guest's failure reason needs; a
// metadata guest's failure has no feed to name. requestMs: the shared core's
// limit for one provider request (abemaRequestLimits, #1258). lengths: a
// guest for listed broadcasts' replay lengths (#672), as Android's metadata
// runtime reads them: guest login, profile and media token, then only
// replayLengths; its requests log as the catalog's.
// timeline: hears a prepared source's timeline thumbnails (#673), the
// shared core's prefix for a replay program or a slot's catch-up, or
// undefined. It stays in the app page for scrub previews; it is not part of
// the packet the provider frame receives.
// account: the desktop app's saved ABEMA account for a playback guest
// (#1856), as Android's feeds play with it: without one the guest signs in
// as before; with one its user ID, the bearer's device and its media token
// replace the guest's, and main makes the requests that need the bearer.
export interface AbemaAppGuestOptions { signal: AbortSignal; requestMs: number; lifetimeMs?: number; fetch?: typeof fetch; metadata?: boolean;
  outcomes?: AbemaAppOutcomeCore; lengths?: boolean; account?: AbemaAppAccountLink;
  timeline?: (prefix: string | undefined) => void }
// The saved account a playback feed plays with, held by the desktop app's
// main process (app-abema-playback-desktop.ts). acquire answers a guest
// when the instance has no saved account; a failed account fails the feed.
// program and slot are main's bearer reads: ABEMA's status, or none when
// the request got no answer.
export type AbemaAppAccountReply = { ok: true; body: string } | { ok: false; status?: number };
export type AbemaAppAccountSlot = { ok: true; plan: AbemaAppSlotPlan } | { ok: false; refusal: { kind: string; startMs?: number } } |
  { ok: false; failure: AbemaAccountFailure } | { ok: false; status?: number };
export interface AbemaAppAccountLink {
  acquire(language: string, timeZone: string): Promise<{ kind: 'guest' } | { kind: 'failed'; failure: AbemaAccountFailure } |
    { kind: 'account'; userId: string; deviceId: string; mediaToken: string }>;
  program(episodeId: string): Promise<AbemaAppAccountReply>;
  slot(channelId: string, slotId: string): Promise<AbemaAppAccountSlot>;
}
// A listed broadcast whose replay length to read.
export interface AbemaAppReplaySlot { channelId: string; slotId: string }
export type AbemaAppGuestPhase = 'runtime' | 'guest' | 'profile' | 'token' | 'ready' | 'program' | 'gateway' |
  'region' | 'channel' | 'slot' | 'selection' | 'source' | 'closed';
export interface AbemaAppGuestDiagnostic { phase: AbemaAppGuestPhase; guestAccepted: boolean; profileMatched: boolean; tokenAccepted: boolean }
export interface AbemaAppBrowserContext { userAgent: string; platform: string; vendor: string; maxTouchPoints: number; osLang: string; osTimezone: string }
interface Context { userId: string; bearer: string; deviceId: string; mediaToken: string }
export interface AbemaAppReplayPacket {
  request: { episodeId: string; nonce: string; uri: string;
    advertisement: { uri: string; systemId: string; adMode: number | string; manifestQuery: AbemaQueryPair[] };
    mediaToken: string; protection: 'CUSTOM'; adMode: string; clockSampleNs: string; deadlineNs: string; expiresAtMs: number };
  userId: string; licenseUri: string; requestStartedNs: string;
}
// A live channel, or a broadcast slot's catch-up. A channel (including a slot
// airing now) has no provider viewing window: expiresAtMs is null.
export interface AbemaAppLivePacket {
  request: { contentType: 'channel' | 'slot'; contentId: string; nonce: string; uri: string; mediaToken: string;
    clockSampleNs: string; deadlineNs: string; expiresAtMs: number | null };
  userId: string; licenseUri: string; requestStartedNs: string;
}
const refused = () => Error('ABEMA preparation unavailable.');
// Anonymous guest setup is ABEMA's account step; the rest prepares the stream.
const GUEST_STAGES: Record<AbemaAppGuestPhase, PlaybackFailureStage> = { runtime: 'stream', guest: 'account', profile: 'account',
  token: 'account', ready: 'stream', program: 'stream', gateway: 'stream', region: 'stream', channel: 'stream', slot: 'stream',
  selection: 'stream', source: 'stream', closed: 'cancelled' };
const guestPhase = (phase: AbemaAppGuestPhase): PlaybackFailurePhase | undefined =>
  phase === 'closed' ? undefined : phase === 'ready' || phase === 'source' ? 'source' : phase;
const user = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

export function validateAbemaAppBrowser(value: unknown): AbemaAppBrowserContext {
  if (!abemaAppExact(value, ['userAgent', 'platform', 'vendor', 'maxTouchPoints', 'osLang', 'osTimezone']) ||
      ['userAgent', 'platform', 'vendor'].some(key => typeof value[key] !== 'string' || (value[key] as string).length > 1024) ||
      !Number.isSafeInteger(value.maxTouchPoints) || (value.maxTouchPoints as number) < 0 || (value.maxTouchPoints as number) > 64 ||
      typeof value.osLang !== 'string' || value.osLang.length > 128 || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(value.osLang) ||
      typeof value.osTimezone !== 'string' || value.osTimezone.length > 128 || !/^[A-Za-z0-9_+-]{1,64}(?:\/[A-Za-z0-9_+-]{1,64}){0,3}$/.test(value.osTimezone)) throw refused();
  return Object.freeze({ ...value }) as unknown as AbemaAppBrowserContext;
}
export function captureAbemaAppBrowser(): AbemaAppBrowserContext {
  return validateAbemaAppBrowser({ userAgent: navigator.userAgent, platform: navigator.platform, vendor: navigator.vendor,
    maxTouchPoints: navigator.maxTouchPoints, osLang: navigator.language, osTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}

// The shared core's URL for one ABEMA request (#1300).
function request(core: AbemaProviderCore, value: Parameters<AbemaProviderCore['abemaRequestUrl']>[0]): string {
  const uri = core.abemaRequestUrl(value); if (uri === null) throw refused(); return uri;
}
// The most of an answer read, the shared core's limit for its request (#991).
function bytes(core: AbemaProviderCore, operation: Parameters<AbemaProviderCore['abemaResponseBytes']>[0]): number {
  const maximum = core.abemaResponseBytes(operation); if (maximum === null) throw refused(); return maximum;
}

// What one replay-length run reads (#672): a slot's answer, the provider
// selector's checked catch-up manifest for its playback and that
// manifest's text, each undefined when refused or unreadable. alive throws
// once the run has ended (its guest closed or out of time).
export interface AbemaAppReplayLengthReads {
  slot(slot: AbemaAppReplaySlot): Promise<string | undefined>;
  select(slot: AbemaAppReplaySlot, playback: Record<string, unknown>, isDrm: boolean): Promise<string | undefined>;
  manifest(uri: string): Promise<string | undefined>;
  alive(): void;
}
// One run of Android's metadata runtime replayLengths: the shared core's
// replayLengthLimits (#1382) say how many slots are read at once and how
// long after `began` a slot may still start. The shared core
// reads each slot's answer (a finished broadcast with catch-up) and the
// selected manifest's length. A slot refused, unreadable, live or upcoming
// is omitted and keeps its listed span; unread is the suffix never started,
// for another run.
export async function abemaAppReplayLengthRun(core: Pick<AbemaProviderCore, 'abemaReplayLengthSlot' | 'abemaManifestSeconds' | 'replayLengthLimits'>,
  slots: readonly AbemaAppReplaySlot[], began: number, reads: AbemaAppReplayLengthReads): Promise<{ seconds: (number | undefined)[]; unread: number }> {
  const length = async (slot: AbemaAppReplaySlot): Promise<number | undefined> => {
    const body = await reads.slot(slot);
    const admitted = body === undefined ? undefined : core.abemaReplayLengthSlot(body, slot.channelId, slot.slotId, Date.now());
    if (!admitted) return undefined;
    // The slot's playback object goes to the selector unchanged, as Android's.
    const uri = await reads.select(slot, JSON.parse(admitted.playback) as Record<string, unknown>, admitted.drm);
    const text = uri === undefined ? undefined : await reads.manifest(uri);
    return text === undefined ? undefined : core.abemaManifestSeconds(text) ?? undefined;
  };
  const seconds: (number | undefined)[] = slots.map(() => undefined), limits = core.replayLengthLimits();
  let next = 0;
  const worker = async () => {
    while (next < slots.length && performance.now() - began < limits.abemaStartMs) {
      const at = next++;
      // One slot's refusal keeps its listed span; an ended run fails.
      try { seconds[at] = await length(slots[at]); } catch { reads.alive(); }
    }
  };
  await Promise.all(Array.from({ length: limits.abemaWorkers }, worker)); reads.alive();
  return { seconds, unread: slots.length - next };
}

// Browser-only, anonymous guest scope. The setup bearer is private even from
// diagnostic object enumeration; caller-owned abort and fixed expiry retire it.
export class AbemaAppGuest {
  #context?: Context;
  #runtime?: AbemaAppRuntime;
  private readonly life = new AbortController();
  private readonly signal: AbortSignal;
  private readonly fetch: typeof fetch;
  private readonly browser = captureAbemaAppBrowser();
  private readonly deadline: number;
  private readonly expiry: number;
  private readonly started: number;
  private resourceDeadline = Infinity;
  // When the media token was requested: a replay-length run starts slots
  // until the core's abemaStartMs after it, as Android's run counts from its token.
  private tokenRequested?: number;
  private resourceExpiry = Infinity;
  private sourceUsed = false;
  // The saved account's identity replaced the guest's (#1856).
  private withAccount = false;
  private lastClock = performance.now();
  private lastWall = Date.now();
  private timer: ReturnType<typeof setTimeout>;
  private state: AbemaAppGuestDiagnostic = { phase: 'runtime', guestAccepted: false, profileMatched: false, tokenAccepted: false };
  // Closed diagnostics only: the step that was open, its HTTP status and why.
  private closedPhase?: AbemaAppGuestPhase;
  private status?: number;
  // A provider request rejected before any HTTP response (Android's FETCH_REJECTED_BEFORE_HTTP).
  private networkFailed = false;
  private timedOut = false;
  private readonly externalAbort = () => this.close();
  private constructor(private readonly options: AbemaAppGuestOptions) {
    const budget = options.lifetimeMs ?? 120000;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 120000 || options.signal.aborted ||
      !Number.isSafeInteger(options.requestMs) || options.requestMs < 1 || options.requestMs > 120000) throw refused();
    this.started = this.lastClock; this.deadline = this.lastClock + budget; this.expiry = this.lastWall + budget;
    this.signal = AbortSignal.any([options.signal, this.life.signal]); this.fetch = options.fetch ?? fetch.bind(window);
    this.timer = setTimeout(() => this.expire(), budget); options.signal.addEventListener('abort', this.externalAbort, { once: true });
  }
  // The core's ABEMA failure table, once it has loaded.
  private failures?: Pick<AbemaProviderCore, 'abemaBootstrapFeedFailure' | 'abemaAccountFeedFailure' | 'feedFailureLimits'>;
  static async prepare(options: AbemaAppGuestOptions): Promise<AbemaAppGuest> {
    const owner = new AbemaAppGuest(options);
    try { owner.failures = await loadAbemaProviderCore(); await owner.prepare(); owner.active(); return owner; }
    catch (error) { const failure = owner.failure(error); owner.close(); throw failure; }
  }
  private expire(): void { this.timedOut = true; this.close(); }
  private failure(error: unknown): PlaybackFailureError {
    if (error instanceof PlaybackFailureError) return error;
    const closed = this.state.phase === 'closed', phase = guestPhase(closed ? this.closedPhase ?? 'closed' : this.state.phase);
    const refusal = error instanceof AbemaAppLiveRefusal ? error : undefined;
    // The step the provider worker refused in, when it refused (#1221).
    const workerStage = ABEMA_WORKER_STAGES.find(value => value === (error as { abemaStage?: unknown } | null | undefined)?.abemaStage);
    const stage = this.timedOut ? 'timeout' : closed || this.options.signal.aborted ? 'cancelled' : GUEST_STAGES[this.state.phase];
    // The core's table for Android's same helper outcomes (CachedPrototypeAbemaSession,
    // #1498): its deadline, a stop, a request rejected before any HTTP
    // response, an HTTP refusal, then the provider's own refusal; else the
    // stage's fallback. Only a playback guest's requests name a feed's reason.
    const status = this.status, outcomes = this.options.outcomes;
    const decided = this.failures?.abemaBootstrapFeedFailure({ timedOut: stage === 'timeout', cancelled: stage === 'cancelled',
      request: !outcomes ? null : this.networkFailed ? { kind: 'noAnswer' } : status === undefined ? null : { kind: 'answered', httpStatus: status },
      refusal: refusal?.refusal ?? null, scheduledStartEpochMs: refusal?.startMs ?? null });
    const reason = decided ? webFeedReason(decided.reason) : undefined, start = decided?.scheduledStartEpochMs ?? undefined;
    const value: PlaybackFailure = { stage, ...(phase ? { phase } : {}), ...(workerStage ? { workerStage } : {}),
      ...(status === undefined ? {} : { httpStatus: status }),
      ...(reason ? { reason } : {}), ...(start !== undefined ? { scheduledStartMs: start } : {}) };
    return new PlaybackFailureError('ABEMA preparation unavailable.', value, this.failures);
  }
  private active(): void {
    const clock = performance.now(), wall = Date.now();
    const late = clock < this.lastClock || wall < this.lastWall ||
      clock >= Math.min(this.deadline, this.resourceDeadline) || wall >= Math.min(this.expiry, this.resourceExpiry);
    if (this.signal.aborted || this.state.phase === 'closed' || late) {
      if (late) this.timedOut = true;
      const failure = this.failure(refused()); this.close(); throw failure;
    }
    this.lastClock = clock; this.lastWall = wall;
  }
  // Each request's step and HTTP status (#1206): the guest, profile, media
  // token, program, gateway, region, channel or slot read; never its address.
  private logStep(status: number): void {
    const catalog = this.options.metadata || this.options.lengths;
    diagnostic(catalog ? 'catalog' : 'abemaPlayback', [['provider', catalog ? 'ABEMA' : undefined],
      ['phase', this.state.phase], ['http', status]]);
  }
  private async request(uri: string, init: RequestInit): Promise<Response> {
    try { return await this.fetch(uri, init); }
    catch (error) { if (!this.signal.aborted) this.networkFailed = true; throw error; }
  }
  // Each provider request, from sending it to the end of its answer, has the
  // shared core's limit, as Android's helper times each request (#1258);
  // running out is the guest's timeout, as there.
  private async timed<T>(work: () => Promise<T>): Promise<T> {
    const timer = setTimeout(() => this.expire(), this.options.requestMs);
    try { return await work(); } finally { clearTimeout(timer); }
  }
  // One provider request's answer: its status logged, and only a direct 200 read.
  private async answer(uri: string, init: RequestInit, maximum: number): Promise<string> {
    return this.timed(async () => {
      this.active(); this.status = undefined;
      const response = await this.request(uri, { ...init, mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: this.signal });
      this.status = httpStatus(response.status); this.logStep(response.status);
      this.active(); if (response.status !== 200 || response.redirected) throw refused();
      return await abemaAppBody(response, maximum, this.signal);
    });
  }
  private async json(uri: string, init: RequestInit, maximum: number): Promise<Record<string, unknown>> {
    return this.object(await this.answer(uri, init, maximum), maximum);
  }
  private object(text: string, maximum: number): Record<string, unknown> {
    const value = abemaAppJson(text, maximum); this.active();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw refused(); return value as Record<string, unknown>;
  }
  private async prepare(): Promise<void> {
    this.#runtime = await AbemaAppRuntime.create({ signal: this.signal, deadlineMs: this.deadline, fetch: this.fetch });
    if (await this.prepareAccount()) return;
    const prepared = await this.#runtime.run('guest', {}); this.active();
    if (!abemaAppExact(prepared, ['body', 'deviceId']) || typeof prepared.body !== 'string' || !uuid(prepared.deviceId)) throw refused();
    const dto = abemaAppJson(prepared.body, 16384);
    if (!abemaAppExact(dto, ['application_key_secret', 'device_id', 'device_type']) || dto.device_type !== 3 ||
      dto.device_id !== prepared.deviceId || !abemaAppToken(dto.application_key_secret)) throw refused();
    // The guest, its profile and the media token are the core's requests,
    // and the core reads the profile, as on Android (#1374).
    const provider = await loadAbemaProviderCore(); this.active();
    this.state.phase = 'guest';
    const guest = await this.json(request(provider, { kind: 'guest' }), { method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: prepared.body }, bytes(provider, 'guest'));
    if (Object.keys(guest).some(key => !['user_id', 'access_token', 'refresh_token'].includes(key)) ||
      !user(guest.user_id) || !abemaAppToken(guest.access_token) || 'refresh_token' in guest && !abemaAppToken(guest.refresh_token)) throw refused();
    const context: Context = { userId: guest.user_id, bearer: guest.access_token, deviceId: prepared.deviceId, mediaToken: '' };
    this.#context = context; this.state.guestAccepted = true; this.state.phase = 'profile';
    const profile = await this.answer(request(provider, { kind: 'profile', userId: context.userId }), {
      method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + context.bearer } }, bytes(provider, 'profile'));
    let profileId: string;
    try { profileId = provider.abemaGuestProfileUserId(profile); } catch { throw refused(); }
    this.active(); if (profileId !== context.userId) throw refused();
    this.state.profileMatched = true;
    if (this.options.metadata) { this.state.phase = 'ready'; return; }
    this.state.phase = 'token'; this.tokenRequested = performance.now();
    const token = await this.json(request(provider, { kind: 'mediaToken', language: this.browser.osLang, timeZone: this.browser.osTimezone }), {
      method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + context.bearer } }, bytes(provider, 'mediaToken'));
    if (!abemaAppToken(token.token)) throw refused(); context.mediaToken = token.token;
    this.state.tokenAccepted = true; this.state.phase = 'ready';
  }
  // The saved account in the guest's place, as Android's feed takes it
  // before its page signs a guest in: its profile and email registration
  // are checked and its media token asked for by main. False without a
  // saved account; a failed account fails the feed and never plays as a guest.
  private async prepareAccount(): Promise<boolean> {
    const account = this.options.account;
    if (!account || this.options.metadata || this.options.lengths) return false;
    this.state.phase = 'token'; this.tokenRequested = performance.now();
    const acquired = await account.acquire(this.browser.osLang, this.browser.osTimezone); this.active();
    diagnostic('abemaPlayback', [['phase', 'token'], ['outcome', acquired.kind]]);
    if (acquired.kind === 'guest') { this.state.phase = 'runtime'; return false; }
    if (acquired.kind === 'failed') {
      throw this.accountFailure(acquired.failure, 'token');
    }
    if (!user(acquired.userId) || !abemaAppToken(acquired.mediaToken) || typeof acquired.deviceId !== 'string' ||
      !/^[\x21-\x7e]{1,256}$/.test(acquired.deviceId)) throw refused();
    this.#context = { userId: acquired.userId, bearer: '', deviceId: acquired.deviceId, mediaToken: acquired.mediaToken };
    this.withAccount = true;
    Object.assign(this.state, { guestAccepted: true, profileMatched: true, tokenAccepted: true, phase: 'ready' });
    return true;
  }
  // The saved account's failure as the feed's, by the core's rule (Android's
  // account step): a temporary one may continue an active recovery.
  private accountFailure(failure: AbemaAccountFailure, phase: 'token' | 'slot'): PlaybackFailureError {
    const decided = this.failures?.abemaAccountFeedFailure(failure);
    return new PlaybackFailureError('ABEMA preparation unavailable.', { stage: 'account', phase,
      ...(decided ? { reason: webFeedReason(decided.reason) } : {}), ...(decided?.transientPreparation ? { transientPreparation: true } : {}) },
    this.failures);
  }
  // A bearer read main made for the account, as answer() reads the guest's:
  // its status logged, and only a 200 read.
  private async accountAnswer(read: () => Promise<AbemaAppAccountReply>): Promise<string> {
    return this.timed(async () => {
      this.active(); this.status = undefined;
      let reply: AbemaAppAccountReply;
      try { reply = await read(); } catch (error) { if (!this.signal.aborted) this.networkFailed = true; throw error; }
      this.active();
      if (!reply.ok) {
        this.status = httpStatus(reply.status);
        if (this.status === undefined) this.networkFailed = true; else this.logStep(this.status);
        throw refused();
      }
      this.status = 200; this.logStep(200);
      return reply.body;
    });
  }
  async replay(episodeId: string, expected?: AbemaAppReplayScope): Promise<AbemaAppReplayPacket> {
    this.active();
    const scope = expected ? abemaAppReplayScope(expected) : undefined;
    if (episodeId !== (scope?.episodeId ?? ABEMA_APP_REPLAY) || this.options.metadata || this.options.lengths || this.sourceUsed || this.state.phase !== 'ready' || !this.#context || !this.#runtime) throw refused();
    this.sourceUsed = true;
    try {
      const provider = await loadAbemaProviderCore(); this.active();
      this.state.phase = 'program';
      const context = this.#context, clock = performance.now(), wall = Date.now();
      const account = this.withAccount ? this.options.account : undefined;
      const body = account ? await this.accountAnswer(() => account.program(episodeId)) :
        await this.answer(request(provider, { kind: 'program', episodeId }), {
          method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + context.bearer } }, bytes(provider, 'program'));
      const metadata = this.object(body, bytes(provider, 'program'));
      const eligibility = eligibleAbemaAppReplay(provider, body, metadata, Date.now(), episodeId, scope !== undefined);
      // The program's timeline thumbnails, as Android's bootstrap reads them.
      const timeline = provider.abemaTimelineAnswerPrefix(body, 'program', episodeId) ?? undefined;
      this.resourceDeadline = Math.min(this.deadline, clock + (eligibility.expiresAtMs - wall));
      this.resourceExpiry = Math.min(this.expiry, eligibility.expiresAtMs); this.active();
      clearTimeout(this.timer); this.timer = setTimeout(() => this.expire(), Math.max(1, this.resourceDeadline - performance.now()));
      const nonce = crypto.randomUUID().replaceAll('-', '');
      const { userAgent, platform, vendor, maxTouchPoints } = this.browser;
      const input = { episodeId, metadata, gateway: null as unknown, nonce, expiresAtMs: eligibility.expiresAtMs,
        // The provider's client version and gateway URL for the worker, the shared core's (#1554).
        appVersion: provider.abemaAppVersion(), gatewayUri: request(provider, { kind: 'playbackResources', arin: eligibility.arin }),
        navigator: { userAgent, platform, vendor, maxTouchPoints },
        context: { userId: context.userId, deviceId: context.deviceId, mediaToken: context.mediaToken } };
      const dto = await this.#runtime.run('metadata', input); this.active();
      if (!abemaAppExact(dto, ['nonce', 'episodeId', 'arin', 'expiresAtMs', 'browser']) ||
        dto.nonce !== nonce || dto.episodeId !== episodeId || dto.arin !== eligibility.arin || dto.expiresAtMs !== eligibility.expiresAtMs ||
        !abemaAppExact(dto.browser, ['name', 'major', 'os', 'engine'])) throw refused();
      let expectedBrowser: { name: string; major: string; os: string; engine: string };
      if (scope) {
        // Use the unchanged verified classifier on the actual captured
        // navigator, then require the separate selection worker to reproduce
        // it. Do not recreate its algorithms or invent a browser identity.
        if (Object.values(dto.browser).some(value => typeof value !== 'string' || !/^[\x20-\x7e]{1,128}$/.test(value)) ||
          typeof dto.browser.major !== 'string' || !/^[1-9][0-9]{0,5}$/.test(dto.browser.major)) throw refused();
        expectedBrowser = { ...dto.browser } as typeof expectedBrowser;
      } else {
        // The original bounded diagnostic keeps its proven desktop contract.
        const major = /(?:^|\s)Chrome\/([0-9]+)\./.exec(userAgent)?.[1];
        if (!major || !platform.startsWith('Linux')) throw refused();
        expectedBrowser = { name: 'Chrome', major, os: 'Linux', engine: 'Blink' };
        if (Object.entries(expectedBrowser).some(([key, value]) => (dto.browser as Record<string, unknown>)[key] !== value)) throw refused();
      }
      this.state.phase = 'gateway';
      const gateway = await this.json(request(provider, { kind: 'playbackResources', arin: eligibility.arin }),
        { method: 'GET', headers: { Accept: 'application/json' } }, bytes(provider, 'playbackResources'));
      if (!Array.isArray(gateway.streams) || !gateway.streams.length || gateway.streams.length > 128) throw refused();
      input.gateway = gateway; this.state.phase = 'selection';
      const core = await loadAbemaMediaCore(); this.active();
      const selected = validateAbemaAppSelection(core, await this.#runtime.run('selection', input), eligibility, nonce, gateway,
        context.mediaToken, expectedBrowser, episodeId); this.active();
      const stream = (gateway.streams as Array<Record<string, any>>)[selected.streamIndex], manifest = stream.manifests[selected.manifestIndex];
      const sample = performance.now(), end = Math.min(this.deadline, this.resourceDeadline);
      const ns = (value: number) => BigInt(Math.floor(value * 1_000_000)).toString();
      const result: AbemaAppReplayPacket = { request: { episodeId, nonce, uri: selected.uri,
        advertisement: { uri: manifest.url, systemId: stream.drm.systemId, adMode: manifest.adInsertion.mode,
          manifestQuery: selected.manifestQuery },
        mediaToken: context.mediaToken, protection: selected.drm, adMode: selected.adMode,
        clockSampleNs: ns(sample), deadlineNs: ns(end), expiresAtMs: eligibility.expiresAtMs },
      userId: context.userId, licenseUri: selected.licenseUri, requestStartedNs: ns(this.started) };
      if (JSON.stringify(result).length > 32768) throw refused();
      this.state.phase = 'source'; this.options.timeline?.(timeline); return result;
    } catch (error) { const failure = this.failure(error); this.close(); throw failure; }
  }
  // Bounded provider text (the public region page and region CDN check).
  private async text(uri: string, maximum: number): Promise<string> {
    const text = await this.answer(uri, { method: 'GET' }, maximum); this.active(); return text;
  }
  // Guest live channel or broadcast slot (#885), as Android's guest legacy
  // channel path. Only one source per guest.
  async live(expected: AbemaAppLiveScope): Promise<AbemaAppLivePacket> {
    this.active();
    const scope = abemaAppLiveScope(expected);
    if (this.options.metadata || this.options.lengths || this.sourceUsed || this.state.phase !== 'ready' || !this.#context || !this.#runtime) throw refused();
    this.sourceUsed = true;
    try {
      const provider = await loadAbemaProviderCore(); this.active();
      const context = this.#context, bearer = { Accept: 'application/json', Authorization: 'Bearer ' + context.bearer };
      let contentType: 'channel' | 'slot' = 'channel', contentId = scope.channelId, expiresAtMs: number | null = null;
      let playlists: AbemaAppLivePlaylists | undefined, timeline: string | undefined;
      if (scope.slotId !== undefined) {
        this.state.phase = 'region';
        const region = abemaAppRegion(provider, await this.text(request(provider, { kind: 'regionPage' }), bytes(provider, 'regionPage')));
        if (region.status) await this.text(region.cdnURL, bytes(provider, 'regionCheck'));
        this.state.phase = 'slot';
        const clock = performance.now(), wall = Date.now();
        // A guest's slot answer; the saved account's stays in main (#1856).
        let slot: string | undefined;
        const plan = this.withAccount ? await this.accountSlot(provider, scope.channelId, scope.slotId) : abemaAppSlotPlan(provider,
          slot = await this.answer(request(provider, { kind: 'slot', slotId: scope.slotId }), { method: 'GET', headers: bearer }, bytes(provider, 'slot')),
          scope.channelId, scope.slotId, ABEMA_APP_GUEST_ACCESS, Date.now());
        this.active();
        if (plan.mode === 'catch-up') {
          contentType = 'slot'; contentId = scope.slotId; playlists = plan.playlists; expiresAtMs = plan.expiresAtMs;
          // A catch-up's timeline thumbnails, as Android's bootstrap reads them.
          timeline = slot === undefined ? undefined : provider.abemaTimelineAnswerPrefix(slot, 'slot', scope.slotId) ?? undefined;
          this.resourceDeadline = Math.min(this.deadline, clock + (plan.expiresAtMs - wall));
          this.resourceExpiry = Math.min(this.expiry, plan.expiresAtMs); this.active();
          clearTimeout(this.timer); this.timer = setTimeout(() => this.expire(), Math.max(1, this.resourceDeadline - performance.now()));
        }
      }
      if (!playlists) {
        // A configured channel, or a slot airing now: its live channel.
        this.state.phase = 'channel';
        const channels = await this.answer(request(provider, { kind: 'channels' }), { method: 'GET', headers: { Accept: 'application/json' } }, bytes(provider, 'channels'));
        this.active();
        playlists = abemaAppLiveChannel(provider, channels, scope.channelId);
      }
      this.state.phase = 'selection';
      const nonce = crypto.randomUUID().replaceAll('-', '');
      const { userAgent, platform, vendor, maxTouchPoints } = this.browser;
      const core = await loadAbemaMediaCore(); this.active();
      const selected = validateAbemaAppLiveSelection(core, await this.#runtime.run('live', { contentType, contentId, playlists,
        mediaToken: context.mediaToken, nonce, navigator: { userAgent, platform, vendor, maxTouchPoints } }),
      { nonce, contentType, channelId: scope.channelId, contentId, mediaToken: context.mediaToken }); this.active();
      const sample = performance.now(), end = Math.min(this.deadline, this.resourceDeadline);
      const ns = (value: number) => BigInt(Math.floor(value * 1_000_000)).toString();
      const result: AbemaAppLivePacket = { request: { contentType, contentId, nonce, uri: selected.uri, mediaToken: context.mediaToken,
        clockSampleNs: ns(sample), deadlineNs: ns(end), expiresAtMs },
      userId: context.userId, licenseUri: selected.licenseUri, requestStartedNs: ns(this.started) };
      if (JSON.stringify(result).length > 32768) throw refused();
      this.state.phase = 'source'; this.options.timeline?.(timeline); return result;
    } catch (error) { const failure = this.failure(error); this.close(); throw failure; }
  }
  // A broadcast slot with the saved account (#1813, #1856): main reads the
  // account's subscriptions and the slot with its bearer and the core plans
  // it there, as Android's bootstrap reads it. A refusal is the slot's, as a
  // guest's; the account's own failure fails the feed.
  private async accountSlot(provider: AbemaProviderCore, channelId: string, slotId: string): Promise<AbemaAppSlotPlan> {
    const account = this.options.account!;
    let failed: AbemaAccountFailure | undefined, refusal: { kind: string; startMs?: number } | undefined, plan: AbemaAppSlotPlan | undefined;
    await this.accountAnswer(async () => {
      const read = await account.slot(channelId, slotId);
      if (read.ok) { plan = read.plan; return { ok: true, body: '' }; }
      if ('failure' in read) { failed = read.failure; return { ok: true, body: '' }; }
      if ('refusal' in read) { refusal = read.refusal; return { ok: true, body: '' }; }
      return read;
    });
    if (failed !== undefined) throw this.accountFailure(failed, 'slot');
    if (refusal?.kind === 'notStarted' && Number.isSafeInteger(refusal.startMs))
      throw new AbemaAppLiveRefusal({ kind: 'notStarted' }, refusal.startMs, provider);
    if (refusal) return abemaAppRefusedBy(provider, { detail: { kind: refusal.kind } });
    if (!plan) throw refused();
    return plan;
  }
  // A metadata guest's bearer GET of one catalog document: a series
  // content-list document (#622), the timetable or a search (#946), as
  // Android's metadata runtime reads them. Only the core's URLs for those
  // reach here; the reply is the HTTP status and, for 200, the body, which
  // the core reads.
  async read(uri: string, maximum: number): Promise<{ status?: number; body?: string }> {
    this.active();
    const operation = (await loadAbemaProviderCore()).abemaRequestOperation(uri); this.active();
    if (!this.options.metadata || this.state.phase !== 'ready' || !this.#context ||
      !['seriesStructure', 'seriesSections', 'seriesContents', 'timetable', 'search'].includes(operation ?? '')) throw refused();
    try {
      return { status: 200, body: await this.answer(uri, { method: 'GET', headers: { Accept: 'application/json',
        Authorization: 'Bearer ' + this.#context.bearer } }, maximum) };
    } catch { this.active(); return { status: this.status }; }
  }
  // Finished broadcasts' replay lengths (#672): one run of Android's
  // metadata runtime replayLengths, through playback's own source path:
  // each slot's answer (read by the shared core), the provider's unchanged
  // selector for its catch-up manifest (checked by the core as Android's
  // replayManifest checks it), then that manifest alone, whose length the core reads. No
  // segment, license or player request is made. Five slots at a time,
  // starting nothing the core's abemaStartMs after the media token was requested; a
  // slot refused, unreadable, live or upcoming is omitted and keeps its
  // listed span. unread: the suffix never started, for another run. Only
  // whole seconds leave.
  async replayLengths(slots: readonly AbemaAppReplaySlot[]): Promise<{ seconds: (number | undefined)[]; unread: number }> {
    this.active();
    const provider = await loadAbemaProviderCore(); this.active();
    // Each slot's channel and slot IDs by the shared core's grammar (#1554).
    const id = (value: unknown) => typeof value === 'string' && provider.abemaIdentityValid('channel', value);
    if (!this.options.lengths || this.sourceUsed || this.state.phase !== 'ready' || !this.#context || !this.#runtime ||
      !slots.length || slots.length > 20 || slots.some(slot => !id(slot.channelId) || !id(slot.slotId)) ||
      new Set(slots.map(slot => slot.channelId + '/' + slot.slotId)).size !== slots.length) throw refused();
    this.sourceUsed = true;
    const context = this.#context, runtime = this.#runtime, began = this.tokenRequested ?? performance.now();
    const bearer = { Accept: 'application/json', Authorization: 'Bearer ' + context.bearer }, manifestBytes = provider.dashManifestLimits().bytes;
    const requestMs = provider.replayLengthLimits().abemaRequestMs;
    // The runtime runs one selection at a time.
    let selecting: Promise<unknown> = Promise.resolve();
    return abemaAppReplayLengthRun(provider, slots, began, {
      slot: slot => this.optional(request(provider, { kind: 'slot', slotId: slot.slotId }), bearer, bytes(provider, 'slot'), requestMs),
      select: (slot, playback, isDrm) => {
        const nonce = crypto.randomUUID().replaceAll('-', ''), { userAgent, platform, vendor, maxTouchPoints } = this.browser;
        const run = selecting.then(() => runtime.run('length', { contentId: slot.slotId, playlists: playback, isDrm, mediaToken: context.mediaToken, nonce,
          navigator: { userAgent, platform, vendor, maxTouchPoints } }));
        selecting = run.catch(() => {});
        return run.then(raw => {
          this.active();
          return abemaAppExact(raw, ['nonce', 'contentId', 'uri']) && raw.nonce === nonce && raw.contentId === slot.slotId && typeof raw.uri === 'string' &&
            provider.abemaReplayLengthManifest(raw.uri, slot.slotId, context.mediaToken) ?
            raw.uri : undefined;
        });
      },
      manifest: uri => this.optional(uri, {}, manifestBytes, requestMs),
      alive: () => this.active(),
    });
  }
  // One request of a replay-length run: its 200 body, or undefined when it
  // is refused, fails or outlives `requestMs`. Only a closed guest
  // ends the run.
  private async optional(uri: string, headers: Record<string, string>, maximum: number, requestMs: number): Promise<string | undefined> {
    this.active();
    const timeout = new AbortController(), timer = setTimeout(() => timeout.abort(), requestMs);
    const signal = AbortSignal.any([this.signal, timeout.signal]);
    try {
      const response = await this.fetch(uri, { method: 'GET', headers, mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', signal });
      this.active();
      if (response.status !== 200 || response.redirected) { await response.body?.cancel().catch(() => {}); return undefined; }
      return await abemaAppBody(response, maximum, signal);
    } catch { this.active(); return undefined; } finally { clearTimeout(timer); }
  }
  // Throws unless the guest is still open and within its lifetime: a
  // metadata run's answer that arrives after its deadline is dropped, as
  // Android's metadata client drops it.
  confirm(): void { this.active(); }
  diagnostic(): AbemaAppGuestDiagnostic { return { ...this.state }; }
  close(): void {
    if (this.state.phase === 'closed') return;
    this.closedPhase = this.state.phase; this.state.phase = 'closed'; this.life.abort(); clearTimeout(this.timer);
    this.options.signal.removeEventListener('abort', this.externalAbort); this.#runtime?.close(); this.#runtime = undefined;
    if (this.#context) Object.assign(this.#context, { userId: '', bearer: '', deviceId: '', mediaToken: '' }); this.#context = undefined;
  }
}

// One fresh, bounded anonymous setup attempt for a configured live channel or
// broadcast slot. Closing its computation owner does not retire the media owner.
export async function prepareAbemaAppLive(expected: AbemaAppLiveScope, options: AbemaAppGuestOptions): Promise<AbemaAppLivePacket> {
  const scope = abemaAppLiveScope(expected), guest = await AbemaAppGuest.prepare(options);
  try { return await guest.live(scope); } finally { guest.close(); }
}

// One fresh, bounded anonymous setup attempt for an immutable configured replay.
// Closing its computation owner does not retire the independent media owner.
export async function prepareAbemaAppReplay(expected: AbemaAppReplayScope, options: AbemaAppGuestOptions): Promise<AbemaAppReplayPacket> {
  const scope = abemaAppReplayScope(expected), guest = await AbemaAppGuest.prepare(options);
  try { return await guest.replay(scope.episodeId, scope); } finally { guest.close(); }
}
