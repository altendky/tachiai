import type { PollResult } from './twitch-proof';
import { admittedTwitchApi, createClosedBrowserFetch } from './twitch-transport';
import { TwitchAppAccountStore, validTwitchAppAccess, validTwitchAppRefresh,
  validTwitchAppInstance, validTwitchAppLogin, validTwitchAppUser, type TwitchAppAccountStorage, type TwitchAppGrant,
  type TwitchAppStoredAccount } from './twitch-app-account-store';
import type { TwitchCodeField, TwitchFieldMatch, TwitchNumberField, TwitchOauthEndpoint } from '../../../build/core/web/tachiai_core_web.js';

// Twitch's account rules come from the shared core (#991), as on Android
// (TwitchAccountCore.kt): the device challenge's lifetime and poll interval,
// poll pacing and answers, the acceptance budget, what token and validation
// answers mean, when a saved pair is validated or refreshed, and the
// authorization endpoints' request limits, URLs and form bodies, and the
// device challenge's codes and activation link. Tokens, refresh tokens and
// device codes enter it only to be checked or written into a request by its
// reveal functions; responses enter it only as metadata: numbers, status and
// error codes, scope names and whether identifiers and tokens match.
export type TwitchAccountCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'twitchAccountPolicy' | 'twitchAdmissionDeadlineMs' | 'twitchAuthFailureReconnects' | 'twitchDeviceAcceptance' | 'twitchDeviceChallenge' |
  'twitchDeviceDeadlineMs' | 'twitchDeviceNextIntervalMs' | 'twitchDevicePoll' | 'twitchDeviceWait' | 'twitchTokenResponse' |
  'twitchValidationPlan' | 'twitchValidationResponse' | 'twitchValidationStatus' | 'twitchActivationLink' | 'twitchDeviceCodeValid' |
  'twitchDeviceForm' | 'twitchOauthUrl' | 'revealTwitchDeviceTokenForm' | 'revealTwitchRefreshForm' | 'revealTwitchRevokeForm' |
  'revealTwitchValidateAuthorization'>;
let loadingCore: Promise<TwitchAccountCore> | undefined;
export function loadTwitchAccountCore(): Promise<TwitchAccountCore> {
  const loading = loadingCore ??= (async () => {
    const core: typeof import('../../../build/core/web/tachiai_core_web.js') =
      await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
  // A failed load is tried again by the next operation.
  loading.catch(() => { if (loadingCore === loading) loadingCore = undefined; });
  return loading;
}

export type TwitchAppAccountReason = 'network' | 'invalid-response' | 'invalid-code' | 'validation-failed' | 'expired' | 'denied' |
  'cancelled' | 'storage-failed' | 'stale' | 'busy' | 'cleanup-unconfirmed';
export type TwitchAppAccountState = 'disconnected' | 'restoring' | 'requesting' | 'challenge' | 'polling' | 'checking' | 'connected' | 'forgetting' | 'failed';
export interface TwitchAppChallenge { userCode: string; verificationUri: string; expiresInSeconds: number; intervalSeconds: number }
export interface TwitchAppAccountObservation {
  state: TwitchAppAccountState; connected: boolean; hasSavedGrant: boolean; displayName?: string; reason?: TwitchAppAccountReason;
  localRecordUncertain?: true;
  challenge?: TwitchAppChallenge; providerExpiresAtMs?: number | null;
}
export interface TwitchAppRequest { method?: 'GET' | 'POST'; body?: string; signal?: AbortSignal }
export interface TwitchAppAccountDependencies {
  store?: TwitchAppAccountStorage; fetch?: typeof fetch; now?: () => number; wallNow?: () => number;
  core?: TwitchAccountCore | Promise<TwitchAccountCore>;
}
class AccountFailure extends Error {
  constructor(readonly reason: TwitchAppAccountReason) { super('Twitch account ' + reason); }
}
function failure(reason: TwitchAppAccountReason): never { throw new AccountFailure(reason); }
// The closed reason an account request was refused with, for diagnostics.
export function twitchAppAccountFailureReason(error: unknown): TwitchAppAccountReason | undefined {
  return error instanceof AccountFailure ? error.reason : undefined;
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('invalid-response');
  return value as Record<string, unknown>;
};
// A numeric field as JSON decoding produced it (Android's numberField).
function numberField(body: Record<string, unknown>, key: string): TwitchNumberField {
  if (!Object.hasOwn(body, key)) return { kind: 'omitted' };
  const value = body[key];
  return value === null ? { kind: 'null' } : typeof value === 'number' && Number.isSafeInteger(value) ? { kind: 'integer', value } : { kind: 'other' };
}
// A device poll's error or message field; null and non-strings are other.
function codeField(body: Record<string, unknown>, key: string): TwitchCodeField {
  if (!Object.hasOwn(body, key)) return { kind: 'omitted' };
  const value = body[key];
  return typeof value === 'string' ? { kind: 'text', value } : { kind: 'other' };
}
const errorFields = (body: Record<string, unknown>) => body.error != null || body.message != null;
const scopeNames = (value: unknown): string[] | null => Array.isArray(value) && value.every(item => typeof item === 'string') ? value : null;
// A token answer's metadata: the tokens only as whether both are well formed.
const tokenAnswer = (status: number, body: Record<string, unknown>) => ({ status, errorFields: errorFields(body),
  tokenType: typeof body.token_type === 'string' ? body.token_type : null, scope: scopeNames(body.scope),
  credentialsValid: validTwitchAppAccess(body.access_token) && validTwitchAppRefresh(body.refresh_token), expiresIn: numberField(body, 'expires_in') });
// A request's limits: the whole request, and optionally the response's start and each body read.
interface HttpTiming { budgetMs: number; headersMs?: number; readMs?: number }
// Helix and GraphQL requests keep their own 10-second limit.
const HELIX_TIMING: HttpTiming = { budgetMs: 10000 };
// Aborts `signal` when a limit passes. `read` restarts the per-read limit
// before each body read; `end` clears them all.
function requestLimits(timing: HttpTiming) {
  const expiry = new AbortController(), timers = new Set<ReturnType<typeof setTimeout>>();
  const after = (ms: number) => { const timer = setTimeout(() => expiry.abort(), ms); timers.add(timer); return timer; };
  let waiting = timing.headersMs === undefined ? undefined : after(timing.headersMs);
  after(timing.budgetMs);
  return { signal: expiry.signal,
    read() { if (timing.readMs === undefined) return; if (waiting !== undefined) { clearTimeout(waiting); timers.delete(waiting); } waiting = after(timing.readMs); },
    end() { for (const timer of timers) clearTimeout(timer); timers.clear(); } };
}
export function admittedTwitchAppApi(url: URL, method: string): boolean {
  if (admittedTwitchApi(url, method)) return true;
  if (url.origin !== 'https://api.twitch.tv' || url.port || url.username || url.password || url.hash || method !== 'GET' || url.href.length > 8192) return false;
  const keys = [...new Set(url.searchParams.keys())], id = (key: string) => url.searchParams.getAll(key).length === 1 && validTwitchAppUser(url.searchParams.get(key));
  // Only Android's streams read for several broadcasters repeats a key: up to
  // twenty distinct user IDs, one page of followed channels.
  const users = url.searchParams.getAll('user_id');
  if (url.pathname === '/helix/streams' && users.length > 1)
    return keys.every(key => ['user_id', 'first', 'after'].includes(key)) && users.length <= 20 && new Set(users).size === users.length &&
      users.every(validTwitchAppUser) && ['first', 'after'].every(key => url.searchParams.getAll(key).length <= 1) && url.searchParams.get('first') === '20' &&
      (!url.searchParams.has('after') || /^[\x21-\x7e]{1,2048}$/.test(url.searchParams.get('after')!));
  if (keys.some(key => url.searchParams.getAll(key).length !== 1)) return false;
  const only = (allowed: string[]) => keys.every(key => allowed.includes(key));
  const cursor = () => !url.searchParams.has('after') || /^[\x21-\x7e]{1,2048}$/.test(url.searchParams.get('after')!);
  const first = () => url.searchParams.get('first') === '20';
  if (url.pathname === '/helix/users') return keys.length === 1 && (keys[0] === 'id' && id('id') || keys[0] === 'login' && validTwitchAppLogin(url.searchParams.get('login')));
  if (url.pathname === '/helix/videos') return keys.length === 1 && keys[0] === 'id' && id('id') ||
    only(['user_id', 'type', 'sort', 'first', 'after']) && id('user_id') && url.searchParams.get('type') === 'all' && url.searchParams.get('sort') === 'time' && first() && cursor();
  if (url.pathname === '/helix/streams') return only(['user_id', 'first', 'after']) && (!url.searchParams.has('user_id') || id('user_id')) && first() && cursor();
  // Following is read whole, a full Helix page at a time.
  if (url.pathname === '/helix/channels/followed' || url.pathname === '/helix/streams/followed')
    return only(['user_id', 'first', 'after']) && id('user_id') && url.searchParams.get('first') === '100' && cursor();
  const query = url.searchParams.get('query');
  return url.pathname === '/helix/search/channels' && only(['query', 'live_only', 'first', 'after']) &&
    typeof query === 'string' && query.length >= 1 && query.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(query) &&
    url.searchParams.get('live_only') === 'false' && first() && cursor();
}

// One refresh per stored pair in this page. Web Locks extend the exclusion to
// other tabs and windows of this origin, so concurrent users share one
// single-use exchange instead of spending the refresh token twice.
const refreshes = new Map<string, Promise<TwitchAppStoredAccount | 'changed'>>();
const pageLocks = new Map<string, Promise<unknown>>();
function exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (locks) return locks.request(name, () => work()) as Promise<T>;
  const next = (pageLocks.get(name) ?? Promise.resolve()).then(work), tail = next.then(() => {}, () => {});
  pageLocks.set(name, tail); void tail.then(() => { if (pageLocks.get(name) === tail) pageLocks.delete(name); });
  return next;
}
const refreshLock = (instanceId: string) => 'tachiai-twitch-refresh-' + instanceId;

interface Attempt {
  generation: number; abort: AbortController; work?: Promise<unknown>; candidate?: string; reservation?: string;
  committed?: string; adopted?: boolean; cleanup?: Promise<boolean>; tokenRequested?: boolean; tokenParsed?: boolean;
  previous?: TwitchAppStoredAccount; previousCurrent?: boolean; restored?: TwitchAppStoredAccount;
  retiring?: { token: string; work: Promise<boolean> };
  localOnlyCleanup?: boolean;
}
export class TwitchAppAccount {
  private readonly store: TwitchAppAccountStorage;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly wall: () => number;
  private readonly coreSource: () => TwitchAccountCore | Promise<TwitchAccountCore>;
  private core?: TwitchAccountCore;
  private coreLoading?: Promise<TwitchAccountCore>;
  private readonly listeners = new Set<() => void>();
  private readonly invalidations = new Set<() => void>();
  private readonly unsubscribeStore: () => void;
  private stored?: TwitchAppStoredAccount;
  private localRecordUncertain = false;
  private validated = false;
  // Twitch's stated expiry passed after this controller validated the pair.
  // The next admitted use refreshes it (user decision, 2026-12-02).
  private lapsed = false;
  private refreshWaits = 0;
  private monotonicDeadline = 0;
  private deadlineIdentity?: { token: string; user: string };
  private timer?: ReturnType<typeof setTimeout>;
  private state: TwitchAppAccountState = 'disconnected';
  private reason?: TwitchAppAccountReason;
  private generation = 0;
  private operation?: Attempt;
  private writes = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private forgetting?: Promise<'revoked' | 'unconfirmed' | 'no-grant-held'>;
  private forgettingLocalOnly = false;
  private disposed = false;
  private cancellation = 0;
  private challengeTimer?: ReturnType<typeof setTimeout>;
  private challenge?: { userCode: string; verificationUri: string; deviceCode: string; deadline: number; expires: number; interval: number; nextPoll: number; revision: string;
    previous?: TwitchAppStoredAccount; previousCurrent: boolean };

  constructor(readonly instanceId: string, dependencies: TwitchAppAccountDependencies = {}) {
    if (!validTwitchAppInstance(instanceId)) throw new AccountFailure('storage-failed');
    this.store = dependencies.store ?? new TwitchAppAccountStore();
    this.fetcher = dependencies.fetch ?? createClosedBrowserFetch(admittedTwitchAppApi);
    this.now = dependencies.now ?? (() => Math.floor(performance.now())); this.wall = dependencies.wallNow ?? (() => Date.now());
    const core = dependencies.core; this.coreSource = core ? () => core : loadTwitchAccountCore;
    this.unsubscribeStore = this.store.subscribe(instanceId, () => {
      if (!this.writes && !this.refreshWaits && this.stored?.grant) void this.verifyRevision().catch(() => this.invalidate('storage-failed'));
    });
  }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  onInvalidated(changed: () => void): () => void { this.invalidations.add(changed); return () => { this.invalidations.delete(changed); }; }
  private publish() { for (const changed of this.listeners) { try { changed(); } catch {} } }
  private invalidate(reason?: TwitchAppAccountReason) {
    const previous = this.validated; this.validated = false; this.lapsed = false; clearTimeout(this.timer); this.reason = reason;
    if (previous) for (const changed of this.invalidations) { try { changed(); } catch {} }
  }
  current(): boolean {
    if (this.disposed) return false;
    const grant = this.stored?.grant;
    // Validated implies the core has loaded.
    const plan = this.validated && grant ? this.core?.twitchValidationPlan(grant.savedAtMs, grant.providerExpiresAtMs, this.wall(), false, true) ?? 'refresh' : undefined;
    if (grant && plan && (plan !== 'validate' || this.now() >= this.monotonicDeadline)) {
      // A rolled-back clock needs reconnecting; a passed provider expiry only
      // needs the refresh that the next admitted use performs.
      const rolledBack = plan === 'reconnectRequired';
      this.invalidate(rolledBack ? 'expired' : undefined); this.lapsed = !rolledBack; this.state = 'failed'; this.publish();
    }
    return this.validated && !!grant;
  }
  // The saved pair lapsed at Twitch's stated expiry; a request may refresh it.
  canRefresh(): boolean { return !this.current() && !this.disposed && this.lapsed && !!this.stored?.grant; }
  // A refresh must validate the same user, so a lapsed pair keeps its user.
  userId(): string | undefined { return this.current() || this.canRefresh() ? this.stored?.grant?.userId : undefined; }
  observe(): TwitchAppAccountObservation {
    const connected = this.current(), grant = this.stored?.grant, challenge = this.challenge;
    return { state: this.state, connected, hasSavedGrant: !!grant, ...(connected && grant?.login ? { displayName: grant.login } : {}),
      ...(this.localRecordUncertain ? { localRecordUncertain: true as const } : {}),
      ...(this.reason ? { reason: this.reason } : {}), ...(connected && grant ? { providerExpiresAtMs: grant.providerExpiresAtMs } : {}),
      ...(challenge ? { challenge: { userCode: challenge.userCode, verificationUri: challenge.verificationUri,
        expiresInSeconds: Math.max(0, Math.ceil((challenge.deadline - this.now()) / 1000)), intervalSeconds: challenge.interval / 1000 } } : {}) };
  }
  private active(attempt: Attempt) {
    if (this.disposed || this.operation !== attempt || attempt.generation !== this.generation || attempt.abort.signal.aborted || this.forgetting) failure('cancelled');
  }
  private async write(revision: string | null, grant: TwitchAppGrant | null) {
    this.writes++;
    try { return await this.store.replace(this.instanceId, revision, grant); }
    catch { return failure('storage-failed'); }
    finally { this.writes--; }
  }
  private async verifyRevision() {
    if (this.disposed) failure('cancelled');
    const expected = this.stored;
    if (!expected?.grant) return;
    const value = await this.store.read(this.instanceId);
    // A refresh of this same pair has started elsewhere; its result notifies again.
    if (value?.grant?.refreshing && value.grant.accessToken === expected.grant.accessToken) return;
    if (this.stored === expected && value?.revision !== expected.revision) {
      this.invalidate('stale'); this.operation?.abort.abort(); this.state = 'failed'; this.publish(); failure('stale');
    }
  }
  private adopt(value: TwitchAppStoredAccount, fresh = false) {
    const grant = value.grant!;
    const deadline = this.now() + Math.max(0, (grant.providerExpiresAtMs ?? Infinity) - this.wall());
    this.monotonicDeadline = !fresh && this.deadlineIdentity?.token === grant.accessToken && this.deadlineIdentity.user === grant.userId && this.monotonicDeadline > 0 ? Math.min(this.monotonicDeadline, deadline) : deadline;
    this.deadlineIdentity = { token: grant.accessToken, user: grant.userId };
    this.stored = value; this.localRecordUncertain = false; this.validated = true; this.lapsed = false; this.reason = undefined; this.state = 'connected';
    // No provider-stated expiry means no deadline timer. Longer delays than
    // setTimeout's 32-bit limit are rearmed rather than firing immediately.
    clearTimeout(this.timer);
    const arm = () => {
      if (!Number.isFinite(this.monotonicDeadline)) return;
      const remaining = this.monotonicDeadline - this.now();
      this.timer = setTimeout(() => { if (this.current() && remaining > 0x7fffffff) arm(); }, Math.max(1, Math.min(remaining, 0x7fffffff)));
    };
    arm();
    if (!this.current()) failure('expired');
  }

  // The limits cover both network and body reading. A returned Response
  // owns detached bounded bytes; callers cannot outlive its transport.
  private async http(url: string, init: RequestInit, signal?: AbortSignal, limit = 65536, timing = HELIX_TIMING): Promise<Response> {
    const limits = requestLimits(timing), timeout = limits.signal, combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try { response = await this.fetcher(url, { ...init, mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: combined }); }
    catch { limits.end(); return failure(signal?.aborted ? 'cancelled' : 'network'); }
    const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
    const abort = () => { void reader?.cancel().catch(() => {}); };
    timeout.addEventListener('abort', abort, { once: true });
    try {
      if (timeout.aborted) failure('network');
      if (reader) for (;;) {
        limits.read();
        const next = await reader.read(); if (next.done) break;
        size += next.value.length; if (size > limit) failure('invalid-response'); chunks.push(next.value);
      }
      if (timeout.aborted) failure('network');
      const bytes = new Uint8Array(size); let position = 0; for (const chunk of chunks) { bytes.set(chunk, position); position += chunk.length; }
      return new Response([204, 205, 304].includes(response.status) ? null : bytes, { status: response.status,
        headers: { 'Content-Type': response.headers.get('content-type')?.split(';')[0] === 'application/json' ? 'application/json' : 'application/octet-stream' } });
    } catch (error) { if (error instanceof AccountFailure) throw error; return failure(signal?.aborted ? 'cancelled' : 'network'); }
    finally { limits.end(); timeout.removeEventListener('abort', abort); await reader?.cancel().catch(() => {}); }
  }
  private async json(response: Response): Promise<Record<string, unknown>> {
    try { return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await response.arrayBuffer()))); }
    catch (error) { if (error instanceof AccountFailure) throw error; return failure('invalid-response'); }
  }
  // The authorization endpoints take Android's request limits from the core:
  // a fetch cannot tell connecting from waiting, so the response must begin
  // within the connect and read timeouts together.
  private async oauth(endpoint: TwitchOauthEndpoint, form?: string, authorization?: string, signal?: AbortSignal) {
    const core = await this.loadCore(), policy = core.twitchAccountPolicy();
    return this.http(core.twitchOauthUrl(endpoint), { method: endpoint === 'validate' ? 'GET' : 'POST',
      headers: form !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : authorization ? { Authorization: authorization } : {},
      body: form }, signal, policy.responseLimitBytes,
      { budgetMs: policy.responseBudgetMs, headersMs: policy.connectTimeoutMs + policy.readTimeoutMs, readMs: policy.readTimeoutMs });
  }
  // The shared core's client and scope for every Twitch connection.
  private policy() { return this.loaded().twitchAccountPolicy(); }
  private loadCore(): Promise<TwitchAccountCore> {
    if (this.core) return Promise.resolve(this.core);
    return this.coreLoading ??= Promise.resolve().then(this.coreSource).then(core => { this.core = core; return core; },
      () => { this.coreLoading = undefined; return failure('network'); });
  }
  // The core, once an operation has loaded it.
  private loaded(): TwitchAccountCore { return this.core ?? failure('network'); }
  private async revoke(token: string): Promise<boolean> {
    try {
      const form = (await this.loadCore()).revealTwitchRevokeForm(token);
      return form != null && (await this.oauth('revoke', form)).status === 200;
    }
    catch { return false; }
  }
  private async cleanup(attempt: Attempt): Promise<boolean> {
    if (!attempt.cleanup) attempt.cleanup = (async () => {
      if (attempt.adopted) return true;
      const revision = attempt.committed ?? attempt.reservation;
      if (revision) attempt.restored = await this.write(revision, attempt.previous?.grant ?? null) ?? attempt.restored;
      if (!attempt.candidate) return !attempt.tokenRequested || attempt.tokenParsed === true;
      // Never revoke a credential already owned by a newer durable revision.
      const saved = await this.store.read(this.instanceId);
      if (saved?.grant?.accessToken === attempt.candidate) return true;
      if (attempt.localOnlyCleanup) return false;
      return this.revoke(attempt.candidate);
    })().catch(() => false);
    return attempt.cleanup;
  }
  private execute<T>(state: TwitchAppAccountState, work: (attempt: Attempt) => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new AccountFailure('cancelled'));
    if (this.operation || this.forgetting) return Promise.reject(new AccountFailure('busy'));
    const attempt: Attempt = { generation: ++this.generation, abort: new AbortController() };
    this.operation = attempt; this.state = state; this.reason = undefined; this.publish();
    const task = Promise.resolve().then(() => this.loadCore()).then(() => work(attempt)).catch(async error => {
      const cleaned = await this.cleanup(attempt), reason = !cleaned ? 'cleanup-unconfirmed' : error instanceof AccountFailure ? error.reason : 'storage-failed';
      if (this.operation === attempt && attempt.generation === this.generation) { this.invalidate(reason); this.state = 'failed'; this.publish(); }
      throw new AccountFailure(reason);
    }).finally(() => { if (this.operation === attempt) this.operation = undefined; });
    attempt.work = task; return task;
  }
  private async validate(attempt: Attempt, grant: TwitchAppGrant): Promise<TwitchAppGrant> {
    this.active(attempt);
    return await this.checkToken(grant, false, attempt.abort.signal, () => this.active(attempt)) as TwitchAppGrant;
  }
  // With `unauthorized`, Twitch's 401 is returned for the caller to refresh.
  private async checkToken(grant: TwitchAppGrant, unauthorized: boolean, signal: AbortSignal | undefined,
    check: () => void): Promise<TwitchAppGrant | 'unauthorized'> {
    const core = this.loaded();
    if (core.twitchValidationPlan(grant.savedAtMs, grant.providerExpiresAtMs, this.wall(), false, false) !== 'validate') failure('expired');
    const authorization = core.revealTwitchValidateAuthorization(grant.accessToken) ?? failure('invalid-response');
    const started = this.wall(), response = await this.oauth('validate', undefined, authorization, signal);
    check();
    // Only 200 and Twitch's 400/401 answers describe the grant. Rate limits,
    // edge refusals, redirects and 5xx are temporary and keep the saved pair.
    switch (core.twitchValidationStatus(response.status, unauthorized)) {
      case 'refresh': return 'unauthorized';
      case 'authorizationRequired': return failure('validation-failed');
      case 'temporaryFailure': return failure('network');
      case 'answered': break;
    }
    const body = response.status === 200 ? await this.json(response) : {}; check();
    const client = typeof body.client_id !== 'string' || !body.client_id.length || body.client_id.length > 64 ? 'invalid' :
      body.client_id === core.twitchAccountPolicy().clientId ? 'match' : 'mismatch';
    const user: TwitchFieldMatch = !validTwitchAppUser(body.user_id) ? 'invalid' : grant.userId && body.user_id !== grant.userId ? 'mismatch' : 'match';
    const answer = core.twitchValidationResponse({ status: response.status, errorFields: errorFields(body), client, user,
      scopes: scopeNames(body.scopes), loginValid: body.login === undefined || body.login === null || validTwitchAppLogin(body.login),
      expiresIn: numberField(body, 'expires_in') });
    // A rejection, expiry or another client, user or scope needs reconnecting;
    // a malformed answer is not a rejection.
    if (answer.kind === 'failed') failure(core.twitchAuthFailureReconnects(answer.failure) ? 'validation-failed' : 'invalid-response');
    const ttl = answer.lifetimeMs, provider = ttl === null ? grant.providerExpiresAtMs : Math.min(grant.providerExpiresAtMs ?? Infinity, started + ttl);
    const value = { ...grant, userId: body.user_id as string, login: validTwitchAppLogin(body.login) ? body.login : grant.login,
      validatedAtMs: this.wall(), providerExpiresAtMs: provider };
    if (this.wall() >= (value.providerExpiresAtMs ?? Infinity)) failure('expired');
    return value;
  }
  // `unauthorized` names a stored revision whose access token Twitch just
  // answered 401; that pair is refreshed instead of validated again.
  private async restoreIn(attempt: Attempt, unauthorized?: string, restarted = false): Promise<'connected' | 'disconnected'> {
    let previous: TwitchAppStoredAccount | undefined;
    try { previous = await this.store.read(this.instanceId); }
    catch { this.active(attempt); this.localRecordUncertain = true; failure('storage-failed'); }
    this.active(attempt); this.localRecordUncertain = false;
    if (!previous?.grant) { this.invalidate('stale'); this.stored = previous; this.reason = undefined; this.state = 'disconnected'; this.publish(); return 'disconnected'; }
    if (this.validated && this.stored?.revision !== previous.revision) this.invalidate('stale');
    this.stored = previous;
    // A refresh marker outlasting the refresh lock means its single-use result
    // was rejected or lost; only reconnecting can replace the pair. Another
    // user's refresh still in progress is awaited instead.
    if (previous.grant.refreshing && !restarted) {
      this.refreshWaits++;
      try { await exclusive(refreshLock(this.instanceId), async () => {}); } finally { this.refreshWaits--; }
      this.active(attempt); return this.restoreIn(attempt, undefined, true);
    }
    // A rolled-back clock needs reconnecting; a passed provider-stated expiry
    // or Twitch's 401 refreshes the pair.
    const plan = this.loaded().twitchValidationPlan(previous.grant.savedAtMs, previous.grant.providerExpiresAtMs, this.wall(),
      unauthorized === previous.revision, true);
    if (previous.grant.refreshing || plan === 'reconnectRequired') failure('expired');
    let base = previous, checked = plan === 'refresh' ? 'unauthorized' as const :
      await this.checkToken(previous.grant, true, attempt.abort.signal, () => this.active(attempt));
    this.active(attempt);
    if (checked === 'unauthorized') {
      const refreshed = await this.awaitRefresh(previous); this.active(attempt);
      // Another user changed the record first: check what it holds now.
      if (refreshed === 'changed') { if (restarted) failure('stale'); return this.restoreIn(attempt, undefined, true); }
      base = refreshed; checked = refreshed.grant!; this.stored = refreshed;
    }
    if (checked.retiringAccessToken) {
      attempt.retiring = { token: checked.retiringAccessToken, work: this.revoke(checked.retiringAccessToken) };
      if (!await attempt.retiring.work) failure('cleanup-unconfirmed');
      this.active(attempt); checked = { ...checked, retiringAccessToken: null };
    }
    const committed = checked === base.grant ? base : await this.write(base.revision, checked); this.active(attempt);
    if (!committed) failure('stale'); this.adopt(committed, base !== previous); this.active(attempt); this.publish(); this.active(attempt); return 'connected';
  }
  private async awaitRefresh(expected: TwitchAppStoredAccount): Promise<TwitchAppStoredAccount | 'changed'> {
    this.refreshWaits++;
    try {
      const key = this.instanceId + '/' + expected.revision;
      let shared = refreshes.get(key);
      if (!shared) {
        const started = exclusive(refreshLock(this.instanceId), () => this.refreshPair(expected));
        refreshes.set(key, shared = started);
        void started.catch(() => {}).finally(() => { if (refreshes.get(key) === started) refreshes.delete(key); });
      }
      return await shared;
    } finally { this.refreshWaits--; }
  }
  // Twitch's public-client refresh (client_id and refresh_token, no secret).
  // The refresh token is single-use: a durable marker replaces the old pair
  // before the request, so a lost, rejected or uncommitted result requires
  // reconnecting and the old token is never sent again. Failures before the
  // marker keep the saved pair. The replacement must validate the same
  // client, user and scope within 30 seconds before it is atomically saved,
  // carrying only its own Twitch-stated expiry (none for zero or omitted).
  // Neither cancellation nor a closed controller aborts a sent refresh.
  private async refreshPair(expected: TwitchAppStoredAccount): Promise<TwitchAppStoredAccount | 'changed'> {
    const began = this.now(), core = this.loaded(), admission = core.twitchAdmissionDeadlineMs(began) ?? failure('expired');
    let current: TwitchAppStoredAccount | undefined;
    try { current = await this.store.read(this.instanceId); } catch { return failure('storage-failed'); }
    if (!current?.grant) return failure('stale');
    if (current.revision !== expected.revision) return current.grant.refreshing ? failure('expired') : 'changed';
    const old = current.grant;
    if (old.refreshing) return failure('expired');
    const marker = await this.write(current.revision, { ...old, refreshing: true });
    if (!marker) return 'changed';
    try {
      const inBudget = () => this.now() >= began && this.now() < admission;
      const requested = this.now(), started = this.wall();
      const response = await this.oauth('token', core.revealTwitchRefreshForm(old.refreshToken) ?? failure('expired'));
      if (!inBudget() || response.status !== 200) failure('expired');
      const body = await this.json(response);
      const answer = core.twitchTokenResponse(tokenAnswer(response.status, body));
      if (answer.kind === 'failed') return failure('invalid-response');
      const ttl = answer.lifetimeMs, acceptance = Math.min(admission, requested + (ttl ?? Infinity));
      const replacement: TwitchAppGrant = { clientId: this.policy().clientId, userId: old.userId, login: old.login, scopes: [this.policy().catalogScope],
        accessToken: body.access_token as string, refreshToken: body.refresh_token as string,
        retiringAccessToken: old.retiringAccessToken === body.access_token ? null : old.retiringAccessToken,
        savedAtMs: started, validatedAtMs: started, providerExpiresAtMs: ttl === null ? null : started + ttl };
      if (this.now() >= acceptance) failure('expired');
      const checked = await this.checkToken(replacement, false, undefined, () => { if (!inBudget()) failure('expired'); }) as TwitchAppGrant;
      if (this.now() >= acceptance || !inBudget()) failure('expired');
      const committed = await this.write(marker.revision, checked);
      if (!committed) failure('stale');
      return committed;
    } catch (error) {
      const reason = error instanceof AccountFailure ? error.reason : undefined;
      throw new AccountFailure(reason === 'stale' || reason === 'storage-failed' ? reason : 'expired');
    }
  }
  async restore(): Promise<'connected' | 'disconnected' | 'failed' | 'cancelled'> {
    try { return await this.execute('restoring', attempt => this.restoreIn(attempt)); }
    catch (error) { return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }
  async check(): Promise<'connected' | 'disconnected' | 'failed' | 'cancelled'> {
    try { return await this.execute('checking', attempt => this.restoreIn(attempt)); }
    catch (error) { return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }
  // An unavailable route still permits reading or forgetting local state.
  // This never validates a grant, restores playback authority or uses transport.
  async readLocal(): Promise<'disconnected' | 'failed' | 'cancelled'> {
    if (this.disposed) return 'cancelled';
    if (this.operation || this.forgetting) return 'failed';
    ++this.cancellation; this.challenge = undefined; clearTimeout(this.challengeTimer); this.invalidate('cancelled');
    try { return await this.execute('restoring', async attempt => {
      this.active(attempt);
      let saved: TwitchAppStoredAccount | undefined;
      try { saved = await this.store.read(this.instanceId); }
      catch { this.active(attempt); this.localRecordUncertain = true; failure('storage-failed'); }
      this.active(attempt); this.stored = saved; this.localRecordUncertain = false;
      this.reason = undefined; this.state = 'disconnected'; this.publish(); return 'disconnected' as const;
    }); } catch (error) { return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }
  connect(): Promise<'challenge' | 'connected' | 'failed' | 'cancelled'> { return this.beginConnect(false); }
  reconnect(): Promise<'challenge' | 'connected' | 'failed' | 'cancelled'> { return this.beginConnect(true); }
  private async beginConnect(replace: boolean): Promise<'challenge' | 'connected' | 'failed' | 'cancelled'> {
    if (this.challenge && this.now() < this.challenge.deadline) return 'challenge';
    try { return await this.execute('requesting', async attempt => {
      const previous = await this.store.read(this.instanceId); this.active(attempt);
      if (previous?.grant && !replace) { if (await this.restoreIn(attempt) !== 'connected') failure('stale'); return 'connected'; }
      if (previous?.grant?.retiringAccessToken) failure('cleanup-unconfirmed');
      attempt.previous = previous; attempt.previousCurrent = this.current();
      const reservation = await this.write(previous?.revision ?? null, previous?.grant ?? null); this.active(attempt);
      if (!reservation) failure('stale'); attempt.reservation = reservation.revision;
      ++this.cancellation; this.stored = reservation; this.invalidate('cancelled');
      const started = this.now(), response = await this.oauth('device', this.loaded().twitchDeviceForm(), undefined, attempt.abort.signal);
      const body = await this.json(response); this.active(attempt);
      // A lifetime of 1 to 3,600 seconds, and a poll interval of 1 to 300
      // seconds or 5 when Twitch states none.
      const core = this.loaded(), timing = core.twitchDeviceChallenge(numberField(body, 'expires_in'), numberField(body, 'interval'));
      // The core's user code, device code and verification URI checks, and the
      // activation link Android shows (parseDeviceChallenge, twitchActivationUri).
      if (response.status !== 200 || typeof body.device_code !== 'string' || !core.twitchDeviceCodeValid(body.device_code) ||
        typeof body.user_code !== 'string' || typeof body.verification_uri !== 'string' || !timing) return failure('invalid-response');
      const full = core.twitchActivationLink(body.verification_uri, body.user_code) ?? failure('invalid-response');
      const deadline = core.twitchDeviceDeadlineMs(started, timing.expiresMs) ?? failure('invalid-response'), now = this.now();
      const first = core.twitchDeviceWait(deadline, now, timing.intervalMs);
      if (first.kind === 'expired') failure('expired');
      this.challenge = { userCode: body.user_code, verificationUri: full, deviceCode: body.device_code, deadline, expires: timing.expiresMs,
        interval: timing.intervalMs, nextPoll: now + first.ms, revision: reservation.revision,
        previous, previousCurrent: attempt.previousCurrent };
      const challenge = this.challenge;
      clearTimeout(this.challengeTimer); this.challengeTimer = setTimeout(() => {
        if (this.challenge !== challenge) return;
        void this.cancel().then(() => { if (!this.challenge && !this.current()) { this.state = 'disconnected'; this.reason = 'expired'; this.publish(); } });
      }, Math.max(1, challenge.deadline - this.now()));
      this.state = 'challenge'; this.reason = undefined; this.publish(); return 'challenge';
    }); } catch (error) { return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }
  async poll(): Promise<PollResult | 'failed' | 'cancelled'> {
    // A challenge exists only once an operation has loaded the core.
    const challenge = this.challenge, core = this.core;
    if (!challenge || !core || this.operation || this.forgetting) return 'waiting';
    const now = this.now(), next = core.twitchDeviceWait(challenge.deadline, now, challenge.interval);
    if (next.kind === 'expired') { this.challenge = undefined; this.reason = 'expired'; this.state = 'disconnected'; this.publish(); return 'expired'; }
    if (now < challenge.nextPoll) return 'waiting';
    challenge.nextPoll = now + next.ms;
    try { return await this.execute('polling', async attempt => {
      attempt.reservation = challenge.revision;
      attempt.previous = challenge.previous; attempt.previousCurrent = challenge.previousCurrent;
      attempt.tokenRequested = true;
      const pollStarted = this.now(), started = this.wall(), response = await this.oauth('token',
        core.revealTwitchDeviceTokenForm(challenge.deviceCode) ?? failure('invalid-response'), undefined, attempt.abort.signal);
      const body = await this.json(response); attempt.tokenParsed = true;
      if (response.status === 200 && validTwitchAppAccess(body.access_token)) attempt.candidate = body.access_token;
      this.active(attempt); if (core.twitchDeviceWait(challenge.deadline, this.now(), challenge.interval).kind === 'expired') failure('expired');
      const answer = core.twitchDevicePoll(response.status, codeField(body, 'error'), codeField(body, 'message'));
      if (answer === 'pending' || answer === 'slowDown') {
        if (answer === 'slowDown') {
          // Five seconds longer, at most the challenge's lifetime.
          challenge.interval = core.twitchDeviceNextIntervalMs(challenge.interval, challenge.expires, 'slowDown');
          const wait = core.twitchDeviceWait(challenge.deadline, this.now(), challenge.interval);
          challenge.nextPoll = this.now() + (wait.kind === 'wait' ? wait.ms : 0);
        }
        this.state = 'challenge'; this.publish(); return answer === 'slowDown' ? 'slow-down' : 'pending';
      }
      if (answer === 'denied' || answer === 'expired') {
        this.challenge = undefined; this.state = 'disconnected'; this.reason = answer; this.publish();
        return answer;
      }
      // Android's INVALID_CODE: the device code was rejected or already used.
      if (answer === 'invalidCode') return failure('invalid-code');
      // Another status or an unrecognized or conflicting answer.
      if (answer !== 'granted' || !attempt.candidate) return failure('invalid-response');
      const token = core.twitchTokenResponse(tokenAnswer(response.status, body));
      if (token.kind === 'failed') return failure('invalid-response');
      const ttl = token.lifetimeMs;
      const initial: TwitchAppGrant = { clientId: this.policy().clientId, accessToken: attempt.candidate, refreshToken: body.refresh_token as string,
        retiringAccessToken: null, userId: '', login: null, scopes: [this.policy().catalogScope], savedAtMs: started, validatedAtMs: started,
        providerExpiresAtMs: ttl === null ? null : started + ttl };
      // Native accepts an unspecified token TTL only after exact validation
      // within 30 seconds; only Twitch's rejection then ends the grant.
      const acceptance = core.twitchDeviceAcceptance(pollStarted, ttl)?.acceptanceDeadlineMs ?? failure('expired');
      if (this.now() >= acceptance) failure('expired');
      const checked = await this.validate(attempt, initial);
      if (this.now() >= acceptance) failure('expired'); this.active(attempt);
      const old = challenge.previous?.grant;
      if (old?.accessToken === checked.accessToken && old.userId !== checked.userId) failure('validation-failed');
      const retiring = old?.accessToken && old.accessToken !== checked.accessToken ? old.accessToken : null;
      let committed = await this.write(challenge.revision, { ...checked, retiringAccessToken: retiring });
      if (committed) attempt.committed = committed.revision;
      this.active(attempt); if (this.now() >= acceptance) failure('expired'); if (!committed) failure('stale');
      attempt.adopted = true; this.stored = committed; this.challenge = undefined; clearTimeout(this.challengeTimer);
      if (retiring) {
        attempt.retiring = { token: retiring, work: this.revoke(retiring) };
        if (!await attempt.retiring.work) failure('cleanup-unconfirmed');
        this.active(attempt); committed = await this.write(committed.revision, { ...checked, retiringAccessToken: null });
        this.active(attempt); if (!committed) failure('stale');
      }
      this.adopt(committed, true); this.active(attempt); this.publish(); this.active(attempt); return 'authorized';
    }); } catch (error) { this.challenge = undefined; return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }

  request(input: string, options: TwitchAppRequest = {}): Promise<Response> {
    const cancellation = this.cancellation;
    const work = this.queue.then(() => {
      if (this.disposed || cancellation !== this.cancellation || options.signal?.aborted) failure('cancelled');
      if (!this.current() && !this.canRefresh()) failure('validation-failed');
      return this.execute('checking', async attempt => {
      let url: URL; try { url = new URL(input); } catch { return failure('invalid-response'); }
      const method = options.method ?? 'GET';
      if (!admittedTwitchAppApi(url, method) || !['https://gql.twitch.tv', 'https://api.twitch.tv'].includes(url.origin) ||
        url.origin === 'https://gql.twitch.tv' && (typeof options.body !== 'string' || options.body.length > 65536) ||
        url.origin === 'https://api.twitch.tv' && options.body !== undefined) failure('invalid-response');
      await this.restoreIn(attempt); this.active(attempt);
      for (let refreshed = false; ; refreshed = true) {
        if (!this.current()) failure('validation-failed'); await this.verifyRevision(); this.active(attempt);
        const used = this.stored!, grant = used.grant!, signal = options.signal ? AbortSignal.any([options.signal, attempt.abort.signal]) : attempt.abort.signal;
        if ((url.pathname === '/helix/channels/followed' || url.pathname === '/helix/streams/followed') &&
          url.searchParams.get('user_id') !== grant.userId) failure('validation-failed');
        if (signal.aborted) failure('cancelled');
        const response = await this.http(url.href, { method, body: options.body,
          headers: url.origin === 'https://gql.twitch.tv' ? { Authorization: 'OAuth ' + grant.accessToken, 'Client-ID': '', 'Content-Type': 'application/json' } :
            { Authorization: 'Bearer ' + grant.accessToken, 'Client-ID': this.policy().clientId } }, signal, 1048576);
        this.active(attempt); if (signal.aborted) failure('cancelled'); await this.verifyRevision(); if (!this.current()) failure('expired');
        // As Android's catalog does, a Helix 401 refreshes the pair once and
        // repeats the request; a second 401 is returned to the caller.
        if (response.status !== 401 || url.origin !== 'https://api.twitch.tv' || refreshed) { this.state = 'connected'; this.publish(); return response; }
        await this.restoreIn(attempt, used.revision); this.active(attempt);
      }
    }); });
    this.queue = work.then(() => {}, () => {}); return work;
  }
  async cancel(): Promise<void> {
    const operation = this.operation, challenge = this.challenge;
    if (operation?.adopted) { await operation.work?.catch(() => {}); return; }
    const generation = ++this.generation; ++this.cancellation; operation?.abort.abort(); this.challenge = undefined; clearTimeout(this.challengeTimer);
    const reservation = operation?.reservation ?? challenge?.revision, previous = operation?.previous ?? challenge?.previous;
    let restored: TwitchAppStoredAccount | undefined;
    if (reservation) restored = await this.write(reservation, previous?.grant ?? null).catch(() => undefined);
    if (operation && restored) operation.restored = restored;
    await operation?.work?.catch(() => {});
    const clean = operation ? await this.cleanup(operation) : true;
    if (this.generation !== generation) return;
    restored ??= operation?.restored;
    if (!this.forgetting && restored) {
      this.stored = restored;
      if ((operation?.previousCurrent ?? challenge?.previousCurrent) && restored.grant) { try { this.adopt(restored); } catch {} }
    }
    if (!this.forgetting) { this.state = !clean ? 'failed' : this.current() ? 'connected' : 'disconnected'; this.reason = !clean ? 'cleanup-unconfirmed' : this.current() ? undefined : 'cancelled'; this.publish(); }
  }
  forget(options: { localOnly?: boolean } = {}): Promise<'revoked' | 'unconfirmed' | 'no-grant-held'> {
    if (this.disposed) return Promise.resolve('unconfirmed');
    if (options.localOnly) {
      this.forgettingLocalOnly = true;
      if (this.operation) this.operation.localOnlyCleanup = true;
    }
    if (this.forgetting) return this.forgetting;
    const operation = this.operation; ++this.generation; ++this.cancellation; operation?.abort.abort(); this.challenge = undefined; clearTimeout(this.challengeTimer);
    this.invalidate('cancelled'); this.state = 'forgetting'; this.publish();
    this.forgetting = (async () => {
      let cleared: { previous?: TwitchAppStoredAccount; unknown: boolean };
      this.writes++;
      try { cleared = await this.store.clear(this.instanceId); }
      catch { this.reason = 'storage-failed'; this.state = 'failed'; this.publish(); return 'unconfirmed' as const; }
      finally { this.writes--; }
      await operation?.work?.catch(() => {});
      const token = cleared.previous?.grant?.accessToken, retiring = cleared.previous?.grant?.retiringAccessToken;
      const pending = operation ? await this.cleanup(operation) : true;
      const revoked = token && !(operation?.candidate === token && !operation.adopted) ? !this.forgettingLocalOnly && await this.revoke(token) : true;
      const retired = retiring ? !this.forgettingLocalOnly && (operation?.retiring?.token === retiring ? await operation.retiring.work : await this.revoke(retiring)) : true;
      this.stored = undefined; this.localRecordUncertain = false; this.state = 'disconnected';
      const confirmed = revoked && retired && pending && !cleared.unknown;
      this.reason = confirmed ? undefined : 'cleanup-unconfirmed'; this.publish();
      return !confirmed ? 'unconfirmed' as const : token || operation?.candidate ? 'revoked' as const : 'no-grant-held' as const;
    })().finally(() => { this.forgetting = undefined; this.forgettingLocalOnly = false; });
    return this.forgetting;
  }
  // Releases this controller's observers/requests, never the remembered account.
  async dispose(): Promise<void> {
    this.disposed = true; this.invalidate('cancelled'); await this.cancel(); clearTimeout(this.timer); clearTimeout(this.challengeTimer);
    this.unsubscribeStore(); this.listeners.clear(); this.invalidations.clear();
  }
}
