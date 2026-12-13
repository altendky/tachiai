import type { PollResult } from './twitch-proof';
import { admittedTwitchApi, createClosedBrowserFetch } from './twitch-transport';
import { TwitchAppAccountStore, validTwitchAppInstance, type TwitchAppAccountStorage,
  type TwitchAppStoredDocument } from './twitch-app-account-store';
import { clearedTwitchAppDocument, twitchAppDocumentText, TwitchAppRecordUnreadable } from './twitch-app-grant';
import { withHandle, type TachiaiModel } from './app-model';
import { loadAppModel, loadedAppModel } from './app-model-loader';
import { diagnostic } from './diagnostics';
import type { TwitchCodeField, TwitchNumberField, TwitchOauthEndpoint, TwitchSignInFailure,
  TwitchAccountState, TwitchAuthFailure, TwitchForgetNotice, TwitchSignInProgress, TwitchSignInAction, TwitchSignInEvent,
  TwitchSignInMoment, TwitchSignInState, TwitchApiRequest, TwitchUpkeepAction, TwitchUpkeepAnswer, TwitchUpkeepEnd, TwitchUpkeepEvent,
  TwitchUpkeepMoment, TwitchUpkeepRecord, TwitchUpkeepState } from '../../../build/core/web/tachiai_core_web.js';

// Twitch's account rules come from the shared core (#991), as on Android
// (TwitchAccountCore.kt): the device challenge's lifetime and poll interval,
// the sign-in's steps, pauses and answers (twitch_sign_in_apply, #1372),
// what token and validation answers mean, the order of a saved pair's validation,
// refresh and revocation (twitch_upkeep_apply, #1605), and the authorization endpoints' request limits, URLs and form bodies, and the
// device challenge's codes and activation link. Tokens, refresh tokens and
// device codes enter it only to be checked or written into a request by its
// reveal functions; responses enter it only as metadata: numbers, status and
// error codes, scope names and whether identifiers and tokens match.
export type TwitchAccountCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'twitchAccountPolicy' | 'twitchContinueWatchingPolicy' | 'twitchUpkeepApply' | 'twitchAuthFailureReconnects' | 'twitchDeviceChallenge' |
  'twitchDevicePoll' | 'twitchSignInApply' | 'revealTwitchTokenAnswer' | 'twitchSessionOutcome' |
  'twitchValidationPlan' | 'twitchValidationAnswer' | 'twitchActivationLink' | 'twitchDeviceCodeValid' |
  'twitchDeviceForm' | 'twitchOauthUrl' | 'twitchSignInRevokes' | 'twitchForgetNotice' | 'revealTwitchDeviceTokenForm' | 'revealTwitchRefreshForm' | 'revealTwitchRevokeForm' |
  'revealTwitchValidateAuthorization' | 'twitchHelixUrlValid' | 'twitchApiRequestAdmitted' |
  'twitchAccessTokenValid' | 'twitchRequestLimits' | 'twitchOauthReadsBody' | 'twitchValidatedExpiry' |
  'revealTwitchHelixHeaders' | 'revealTwitchGqlHeaders'>;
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
  'cancelled' | 'storage-failed' | 'stale' | 'busy' | 'cleanup-unconfirmed' | 'missing';
export type TwitchAppAccountState = 'disconnected' | 'restoring' | 'requesting' | 'challenge' | 'polling' | 'checking' | 'connected' | 'forgetting' | 'failed';
export interface TwitchAppChallenge { userCode: string; verificationUri: string; expiresInSeconds: number; intervalSeconds: number }
export interface TwitchAppAccountObservation {
  state: TwitchAppAccountState; connected: boolean; hasSavedGrant: boolean; displayName?: string; reason?: TwitchAppAccountReason;
  // How the last Connect or Reconnect ended without a grant, as Android
  // classifies it (the shared core's TwitchSignInFailure, #1240).
  signInFailure?: TwitchSignInFailure;
  // The account section's model, as Android's controller keeps it (#1244):
  // the saved account's state and the authorization failure behind it, the
  // sign-in's progress (kept until the next Connect), and the last action's
  // notice. `read` once the saved account has been read.
  accountState: TwitchAccountState; accountFailure?: TwitchAuthFailure; progress?: TwitchSignInProgress;
  notice?: TwitchAppAccountNotice; read: boolean;
  localRecordUncertain?: true;
  challenge?: TwitchAppChallenge; providerExpiresAtMs?: number | null;
}
export type TwitchAppAccountNotice = { kind: 'signIn'; failure: TwitchSignInFailure } | { kind: 'forget'; notice: TwitchForgetNotice } |
  { kind: 'actionFailed' };
// `continueWatching` is a Continue watching request to GraphQL (#1501), as
// Android's sends it: with the account's client ID, and its token or the
// shared core's sentinel in its place.
export interface TwitchAppRequest { method?: 'GET' | 'POST'; body?: string; signal?: AbortSignal; continueWatching?: 'sentinel' | 'token' }
export interface TwitchAppAccountDependencies {
  store?: TwitchAppAccountStorage; fetch?: typeof fetch; now?: () => number; wallNow?: () => number;
  core?: TwitchAccountCore | Promise<TwitchAccountCore>; model?: TachiaiModel | Promise<TachiaiModel>;
}
// The saved record as this controller reads it from the shared model's
// document (#991): its state, and only a ready record's pair. `retiring` is
// an access token kept only for its revocation (decision Q4). Never logged,
// published or put in a URL.
interface SavedPair { userId: string; login: string | null; savedAtMs: number; providerExpiresAtMs: number | null; accessToken: string; refreshToken: string }
type SavedState = 'ready' | 'refreshing' | 'reconnect' | 'cleared' | 'other';
interface Saved { revision: string; document: string; state: SavedState; generation: string | null; grant?: SavedPair; retiring: string | null }
// A record held for this instance: a pair, or a marker that needs reconnecting.
const held = (value: Saved | undefined): value is Saved => !!value && ['ready', 'refreshing', 'reconnect'].includes(value.state);
// A validation's answer: the user, login and lifetime Twitch stated, measured
// from `started`.
interface Checked { userId: string; login: string | null; lifetimeMs: number | null; started: number }
// Where the core's upkeep is (#1605): its state, which holds no token, and
// what it asks for next.
interface Upkeep { state: TwitchUpkeepState; action: TwitchUpkeepAction }
// A shared refresh's end: where the upkeep goes on, and the record it left.
interface Refreshed { step: Upkeep; saved: Saved }
// The core's authorization failure each provider reason stands for.
const AUTH_FAILURES: Partial<Record<TwitchAppAccountReason, TwitchAuthFailure>> =
  { network: 'network', 'invalid-response': 'invalidResponse', 'validation-failed': 'rejected', expired: 'expired' };
interface AccountOutcome { state: 'temporaryFailure' | 'reconnectRequired'; failure: TwitchAuthFailure }
class AccountFailure extends Error {
  // `signIn`: the core's classification, where it is finer than `reason`.
  // `auth`: the authorization failure behind it, as Android's
  // TwitchCatalogAuthException carries it. `account`: how a check left the
  // saved account, `null` when its record alone says so.
  readonly auth?: TwitchAuthFailure;
  constructor(readonly reason: TwitchAppAccountReason, readonly signIn?: TwitchSignInFailure, readonly account?: AccountOutcome | null) {
    super('Twitch account ' + reason);
    this.auth = signIn?.kind === 'auth' ? signIn.failure : AUTH_FAILURES[reason];
  }
}
function failure(reason: TwitchAppAccountReason): never { throw new AccountFailure(reason); }
// A request that got no answer: no connection, a lost or late response, or
// its signal aborted it.
class RequestUnanswered extends AccountFailure {}
function unanswered(signal?: AbortSignal): never { throw new RequestUnanswered(signal?.aborted ? 'cancelled' : 'network'); }
// A sign-in the core ended (#1240), with the reason it fails the account with.
function signInFailed(ended: TwitchSignInFailure): never {
  throw new AccountFailure(ended.kind === 'denied' ? 'denied' : ended.kind === 'activationExpired' ? 'expired' :
    ended.kind === 'invalidCode' ? 'invalid-code' : ended.failure === 'network' ? 'network' :
    ended.failure === 'invalidResponse' ? 'invalid-response' : 'validation-failed', ended);
}
// How a failed validation or refresh leaves the saved account: the shared
// core's session outcome (#1491), as Android's TwitchCatalogSession reports
// it. Local failures leave it as it was.
function accountFailure(core: TwitchAccountCore, error: AccountFailure): AccountOutcome | undefined {
  if (error.account) return error.account;
  const failure = error.auth; if (!failure) return undefined;
  const outcome = core.twitchSessionOutcome({ kind: 'validationFailed', failure });
  return (outcome.state === 'temporaryFailure' || outcome.state === 'reconnectRequired') && outcome.failure ?
    { state: outcome.state, failure: outcome.failure } : undefined;
}
// A check or revocation the core ended without success (#1605), with the
// reason it fails the account with and how it leaves it.
function upkeepFailed(core: TwitchAccountCore, end: TwitchUpkeepEnd): never {
  // A marker: the record itself needs reconnecting.
  if (end.kind === 'noPair') throw new AccountFailure('expired', undefined, null);
  if (end.kind !== 'failed') return failure('stale');
  const { state, failure: auth } = core.twitchSessionOutcome(end.event);
  if (!auth || state !== 'temporaryFailure' && state !== 'reconnectRequired') return failure('storage-failed');
  throw new AccountFailure(end.event.kind === 'replacementFailed' || auth === 'expired' ? 'expired' : auth === 'network' ? 'network' :
    state === 'temporaryFailure' ? 'invalid-response' : 'validation-failed', undefined, { state, failure: auth });
}
// How a Connect or poll that failed ended, as Android classifies it (#1240):
// no answer is a network failure, an expiry the activation's, and a refused
// validation Twitch's rejection. Local failures (storage, a stale record,
// cancellation) are not the sign-in's.
function signInFailure(error: AccountFailure): TwitchSignInFailure | undefined {
  if (error.signIn) return error.signIn;
  switch (error.reason) {
    case 'network': return { kind: 'auth', failure: 'network' };
    case 'invalid-response': return { kind: 'auth', failure: 'invalidResponse' };
    case 'validation-failed': return { kind: 'auth', failure: 'rejected' };
    case 'expired': return { kind: 'activationExpired' };
    case 'invalid-code': return { kind: 'invalidCode' };
    case 'denied': return { kind: 'denied' };
    default: return undefined;
  }
}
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
// The core's check of an access token Twitch answers with (#1372).
const accessValid = (core: TwitchAccountCore, value: unknown): value is string => typeof value === 'string' && core.twitchAccessTokenValid(value);
// A request's limits: optionally the whole request, the response's start and each body read.
interface HttpTiming { budgetMs?: number; headersMs?: number; readMs?: number }
// Helix and GraphQL requests take Android's limits from the core (#1372).
// A fetch cannot tell connecting from waiting, so the response must begin
// within the connect and read timeouts together.
function apiTiming(core: TwitchAccountCore, request: TwitchApiRequest): HttpTiming {
  const limits = core.twitchRequestLimits(request);
  return { ...(limits.budgetMs === null ? {} : { budgetMs: limits.budgetMs }), headersMs: limits.connectTimeoutMs + limits.readTimeoutMs,
    readMs: limits.readTimeoutMs };
}
// Aborts `signal` when a limit passes. `read` restarts the per-read limit
// before each body read; `end` clears them all.
function requestLimits(timing: HttpTiming) {
  const expiry = new AbortController(), timers = new Set<ReturnType<typeof setTimeout>>();
  const after = (ms: number) => { const timer = setTimeout(() => expiry.abort(), ms); timers.add(timer); return timer; };
  let waiting = timing.headersMs === undefined ? undefined : after(timing.headersMs);
  if (timing.budgetMs !== undefined) after(timing.budgetMs);
  return { signal: expiry.signal,
    read() { if (timing.readMs === undefined) return; if (waiting !== undefined) { clearTimeout(waiting); timers.delete(waiting); } waiting = after(timing.readMs); },
    end() { for (const timer of timers) clearTimeout(timer); timers.clear(); } };
}
// The account's requests: authorization and GraphQL (the shared core's
// twitch_api_request_admitted, #1372), and exactly the Helix requests the
// core builds (twitch_helix_url_valid, Android's route guard). The core loads
// first; a request is refused if it cannot.
export async function admittedTwitchAppApi(url: URL, method: string): Promise<boolean> {
  try {
    const core = await loadTwitchAccountCore();
    return admittedTwitchApi(core, url, method) || method === 'GET' && core.twitchHelixUrlValid(url.href);
  } catch { return false; }
}

// One refresh per stored pair in this page. Web Locks extend the exclusion to
// other tabs and windows of this origin, so concurrent users share one
// single-use exchange instead of spending the refresh token twice.
const refreshes = new Map<string, Promise<Refreshed | 'changed'>>();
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
  // Whether no token Twitch may have issued to this attempt is left unrevoked;
  // only Forget reports it.
  revocationSettled?: boolean;
  previous?: Saved; previousCurrent?: boolean; restored?: Saved;
  retiring?: { token: string; work: Promise<boolean> };
  localOnlyCleanup?: boolean;
  // A Connect's device request or a poll: its failure is the sign-in's.
  signIn?: boolean;
}
export class TwitchAppAccount {
  private readonly store: TwitchAppAccountStorage;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly wall: () => number;
  private readonly coreSource: () => TwitchAccountCore | Promise<TwitchAccountCore>;
  private core?: TwitchAccountCore;
  private coreLoading?: Promise<TwitchAccountCore>;
  private readonly modelSource: () => TachiaiModel | Promise<TachiaiModel>;
  private model?: TachiaiModel;
  private modelLoading?: Promise<TachiaiModel>;
  private readonly listeners = new Set<() => void>();
  private readonly invalidations = new Set<() => void>();
  private readonly unsubscribeStore: () => void;
  private stored?: Saved;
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
  private progress?: TwitchSignInProgress;
  private notice?: TwitchAppAccountNotice;
  // A validation's failure that leaves the saved account temporarily
  // unavailable or needing reconnection (Android's session state).
  private accountFailure?: { state: 'temporaryFailure' | 'reconnectRequired'; failure: TwitchAuthFailure };
  private readOnce = false;
  private generation = 0;
  private operation?: Attempt;
  private writes = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private forgetting?: Promise<'revoked' | 'unconfirmed' | 'no-grant-held'>;
  private forgettingLocalOnly = false;
  private disposed = false;
  private cancellation = 0;
  private challengeTimer?: ReturnType<typeof setTimeout>;
  private challenge?: { userCode: string; verificationUri: string; deviceCode: string; revision: string; previous?: Saved; previousCurrent: boolean; upkeep: TwitchUpkeepState };
  // The sign-in, as the shared core's machine keeps it (#1372): its stage,
  // deadlines and poll interval. A Connect or Reconnect starts it afresh.
  private signIn?: TwitchSignInState;
  // The app's foreground, as Android's DeviceAuthorizationForeground: a
  // sign-in pauses while the app is away, and a request in flight when it
  // left is stopped and repeated on its return. `pauses` counts departures.
  private foreground = true;
  private pauses = 0;
  private pause = new AbortController();
  private readonly resumed = new Set<() => void>();

  constructor(readonly instanceId: string, dependencies: TwitchAppAccountDependencies = {}) {
    // The model checks the id; the app's entry loads it before any account.
    const given = dependencies.model, checking = given && !(given instanceof Promise) ? given : loadedAppModel();
    if (!validTwitchAppInstance(checking, instanceId)) throw new AccountFailure('storage-failed');
    this.store = dependencies.store ?? new TwitchAppAccountStore();
    this.fetcher = dependencies.fetch ?? createClosedBrowserFetch(admittedTwitchAppApi);
    this.now = dependencies.now ?? (() => Math.floor(performance.now())); this.wall = dependencies.wallNow ?? (() => Date.now());
    const core = dependencies.core; this.coreSource = core ? () => core : loadTwitchAccountCore;
    const model = dependencies.model; this.modelSource = model ? () => model : loadAppModel;
    this.unsubscribeStore = this.store.subscribe(instanceId, () => {
      if (!this.writes && !this.refreshWaits && this.stored?.grant) void this.verifyRevision().catch(() => this.invalidate('storage-failed'));
    });
  }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  onInvalidated(changed: () => void): () => void { this.invalidations.add(changed); return () => { this.invalidations.delete(changed); }; }
  private publish() { for (const changed of this.listeners) { try { changed(); } catch {} } }
  // Whether the app is in the foreground (app-lifecycle.ts); the page's
  // owner tells it, including when the page is hidden or restored.
  setForeground(foreground: boolean) {
    if (foreground === this.foreground) return;
    this.foreground = foreground;
    if (!foreground) { this.pauses++; this.pause.abort(); this.pause = new AbortController(); }
    else for (const resume of [...this.resumed]) resume();
  }
  private moment(): TwitchSignInMoment { return { nowMs: this.now(), foreground: this.foreground, pauses: this.pauses }; }
  // A sign-in request's signal: aborted when the app leaves the foreground,
  // and already aborted while it is away, as Android's transport refuses.
  private signInSignal(attempt: Attempt): { signal: AbortSignal; held: AbortSignal } {
    const held = this.foreground ? this.pause.signal : AbortSignal.abort();
    return { signal: AbortSignal.any([attempt.abort.signal, held]), held };
  }
  // Waits for the foreground, at most until `untilMs`, or for the attempt's end.
  private awaitForeground(untilMs: number | null, attempt: Attempt): Promise<void> {
    return new Promise(resolve => {
      if (this.foreground || attempt.abort.signal.aborted) { resolve(); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => { clearTimeout(timer); this.resumed.delete(done); attempt.abort.signal.removeEventListener('abort', done); resolve(); };
      this.resumed.add(done); attempt.abort.signal.addEventListener('abort', done, { once: true });
      if (untilMs !== null) timer = setTimeout(done, Math.max(1, Math.min(untilMs - this.now(), 0x7fffffff)));
    });
  }
  // One event of the sign-in: the core's next action, after publishing its
  // progress lines. Its end and success lines are the sign-in's outcome,
  // which the caller publishes once it has carried it out.
  private signInStep(core: TwitchAccountCore, event: TwitchSignInEvent): TwitchSignInAction {
    const applied = core.twitchSignInApply(this.signIn ?? null, [event]), outcome = applied.outcomes[0]!;
    this.signIn = applied.state;
    const shown = outcome.progress.filter(line => line.kind !== 'failed' && line.kind !== 'succeeded').at(-1);
    if (shown) { this.progress = shown; this.publish(); }
    return outcome.action;
  }
  // A sign-in the core ended (#1240): its progress and notice lines.
  private signInEnded(failure: TwitchSignInFailure) { this.progress = { kind: 'failed', failure }; this.notice = { kind: 'signIn', failure }; }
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
  // The saved account's state, as observe() gives it.
  accountState(): TwitchAccountState { return this.observe().accountState; }
  observe(): TwitchAppAccountObservation {
    const connected = this.current(), grant = this.stored?.grant, challenge = this.challenge, signIn = this.signIn;
    return { state: this.state, connected, hasSavedGrant: held(this.stored), ...(connected && grant?.login ? { displayName: grant.login } : {}),
      ...(this.localRecordUncertain ? { localRecordUncertain: true as const } : {}),
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.progress?.kind === 'failed' ? { signInFailure: this.progress.failure } : {}),
      accountState: this.reason === 'storage-failed' ? 'storageFailure' : connected ? 'connected' : !held(this.stored) ? 'missing' :
        // Another window's refresh still in progress decides nothing yet.
        this.accountFailure?.state ?? (this.stored?.state === 'ready' || this.stored?.state === 'refreshing' && this.refreshWaits ? 'unverified' : 'reconnectRequired'),
      ...(this.accountFailure && !connected ? { accountFailure: this.accountFailure.failure } : {}),
      ...(this.progress ? { progress: this.progress } : {}), ...(this.notice ? { notice: this.notice } : {}), read: this.readOnce,
      ...(connected && grant ? { providerExpiresAtMs: grant.providerExpiresAtMs } : {}),
      ...(challenge && signIn ? { challenge: { userCode: challenge.userCode, verificationUri: challenge.verificationUri,
        expiresInSeconds: Math.max(0, Math.ceil((signIn.deadlineMs - this.now()) / 1000)), intervalSeconds: signIn.intervalMs / 1000 } } : {}) };
  }
  private active(attempt: Attempt) {
    if (this.disposed || this.operation !== attempt || attempt.generation !== this.generation || attempt.abort.signal.aborted || this.forgetting) failure('cancelled');
  }
  // The saved record's view, read from its document by the loaded model.
  private saved(value: TwitchAppStoredDocument): Saved {
    const model = this.loadedModel();
    let record;
    try { record = model.twitchGrantFromStorageBytes(new TextEncoder().encode(value.document), this.instanceId); }
    catch { return failure('storage-failed'); }
    return withHandle(record, record => {
      const info = model.twitchGrantInfo(record), kind = info.clientMismatch ? undefined : info.state?.kind;
      const state: SavedState = kind === 'ready' || kind === 'refreshing' || kind === 'reconnect' || kind === 'cleared' ? kind : 'other';
      const access = state === 'ready' ? model.revealTwitchAccessToken(record) : null, refresh = state === 'ready' ? model.revealTwitchRefreshToken(record) : null;
      const grant = access != null && refresh != null && info.userId != null && info.savedAtMs != null ? { userId: info.userId, login: info.login,
        savedAtMs: info.savedAtMs, providerExpiresAtMs: info.providerExpiresAtMs, accessToken: access, refreshToken: refresh } : undefined;
      if (state === 'ready' && !grant) failure('storage-failed');
      return { revision: value.revision, document: value.document, state, generation: info.generation, ...(grant ? { grant } : {}),
        retiring: info.clientMismatch ? null : model.revealTwitchRetiringAccessToken(record) ?? null };
    });
  }
  // A model transition of a saved record, as the new document's text. The
  // model refuses what its rules do not allow; that is `refused`.
  private transition(from: Saved | undefined, change: (model: TachiaiModel, record: ReturnType<TachiaiModel['twitchGrantCleared']> | undefined) =>
    ReturnType<TachiaiModel['twitchGrantCleared']>, refused: TwitchAppAccountReason = 'storage-failed'): string {
    const model = this.loadedModel();
    let record;
    try { record = from && model.twitchGrantFromStorageBytes(new TextEncoder().encode(from.document), this.instanceId); }
    catch { return failure('storage-failed'); }
    try { return twitchAppDocumentText(change(model, record), model); }
    catch (error) { if (error instanceof AccountFailure) throw error; return failure(refused); }
    finally { record?.free(); }
  }
  private cleared(): string { return clearedTwitchAppDocument(this.loadedModel(), this.instanceId); }
  private async read(): Promise<Saved | undefined> {
    const value = await this.store.read(this.instanceId);
    this.readOnce = true;
    return value && this.saved(value);
  }
  private async write(revision: string | null, document: string): Promise<Saved | undefined> {
    this.writes++;
    let committed: TwitchAppStoredDocument | undefined;
    try { committed = await this.store.replace(this.instanceId, revision, document); }
    catch { return failure('storage-failed'); }
    finally { this.writes--; }
    return committed && this.saved(committed);
  }
  private async verifyRevision() {
    if (this.disposed) failure('cancelled');
    const expected = this.stored;
    if (!expected?.grant) return;
    const value = await this.read();
    // A refresh of this same pair has started elsewhere; its result notifies again.
    if (value?.state === 'refreshing' && value.generation === expected.generation) return;
    if (this.stored === expected && value?.revision !== expected.revision) {
      this.invalidate('stale'); this.operation?.abort.abort(); this.state = 'failed'; this.publish(); failure('stale');
    }
  }
  // The viewer's periodic authorization re-check (Android's
  // checkAuthorization, #1543): the saved grant is read again, as a store
  // notification reads it. A replaced record invalidates the account and an
  // unreadable one fails it, either retiring its feeds. A write or refresh of
  // this account under way is checked when it ends. Answers whether the
  // account is still current.
  async checkStored(): Promise<boolean> {
    if (!this.current()) return false;
    if (!this.writes && !this.refreshWaits) {
      try { await this.verifyRevision(); }
      catch (error) { if (!(error instanceof AccountFailure)) this.invalidate('storage-failed'); }
    }
    return this.current();
  }
  private moved(core: TwitchAccountCore, from: TwitchUpkeepState | null, event: TwitchUpkeepEvent): Upkeep {
    const applied = core.twitchUpkeepApply(from, [event]); return { state: applied.state, action: applied.actions[0]! };
  }
  // A cancelled or superseded operation stops driving the core itself.
  private upkeepMoment(): TwitchUpkeepMoment { return { nowMs: this.now(), nowWallMs: this.wall(), open: true, current: true }; }
  // A step on the saved record: any failure is a storage failure.
  private async recorded(work: () => Promise<TwitchUpkeepEvent>): Promise<TwitchUpkeepEvent> {
    try { return await work(); } catch { return { kind: 'storageFailed', clientMismatch: false }; }
  }
  // A write the core asked for, made only while `from` is still the record.
  private async replaced(from: Saved, document: string, written: (value: Saved) => void): Promise<TwitchUpkeepEvent> {
    const value = await this.write(from.revision, document); if (value) written(value);
    return { kind: value ? 'saved' : 'changed', at: this.upkeepMoment() };
  }
  private upkeepRecord(value: Saved | undefined): TwitchUpkeepRecord {
    return !held(value) ? { kind: 'missing' } : !value.grant ? { kind: 'marker' } :
      { kind: 'ready', savedAtWallMs: value.grant.savedAtMs, expiresAtWallMs: value.grant.providerExpiresAtMs };
  }
  // A request's answer, read for the core; one it cannot read is malformed,
  // and any other failure is no answer.
  private async answered(request: () => Promise<{ status: number; answer: TwitchUpkeepAnswer }>): Promise<TwitchUpkeepEvent> {
    try { const { status, answer } = await request(); return { kind: 'answer', at: this.upkeepMoment(), status, answer }; }
    catch (error) {
      if (error instanceof AccountFailure && error.reason === 'invalid-response')
        return { kind: 'answer', at: this.upkeepMoment(), status: 200, answer: { kind: 'failed', failure: 'invalidResponse' } };
      return { kind: 'unanswered', at: this.upkeepMoment(), late: false };
    }
  }
  // Decision Q4: Connect asks Twitch to revoke the access token the record
  // keeps for that, then drops it whether or not Twitch confirmed, in
  // the core's order. Goes on until the core asks for something else.
  private async retire(core: TwitchAccountCore, step: Upkeep, revoke: (token: string) => Promise<boolean>): Promise<Upkeep> {
    let token: string | null = null;
    for (;;) {
      let event: TwitchUpkeepEvent;
      switch (step.action.kind) {
        case 'readRetiring': event = await this.recorded(async () => { token = (await this.read())?.retiring ?? null; return { kind: 'retiring', held: token !== null }; }); break;
        case 'revoke': event = { kind: 'revoked', confirmed: await revoke(token!) }; break;
        case 'saveRetired': event = await this.recorded(async () => { await this.dropRetiring(token!); return { kind: 'saved', at: this.upkeepMoment() }; }); break;
        default: return step;
      }
      step = this.moved(core, step.state, event);
    }
  }
  // A record changed meanwhile keeps a token another transition put there.
  private async dropRetiring(token: string): Promise<void> {
    for (let tries = 0; tries < 3; tries++) {
      const value = await this.read();
      if (value?.retiring !== token) return;
      if (await this.write(value.revision, this.transition(value, (model, record) => model.twitchGrantRetiredToken(record!, token)))) return;
    }
    failure('storage-failed');
  }
  private adopt(value: Saved, fresh = false) {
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
  // `reads`: whether an answer's body is read; one that is not is returned
  // without a body, as Android's transport answers it.
  private async http(url: string, init: RequestInit, signal: AbortSignal | undefined, limit: number, timing: HttpTiming,
    reads?: (status: number) => boolean): Promise<Response> {
    const limits = requestLimits(timing), timeout = limits.signal, combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try { response = await this.fetcher(url, { ...init, mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: combined }); }
    catch { limits.end(); return unanswered(signal); }
    const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
    const abort = () => { void reader?.cancel().catch(() => {}); };
    timeout.addEventListener('abort', abort, { once: true });
    try {
      if (timeout.aborted) unanswered();
      if (reads && !reads(response.status)) return new Response(null, { status: response.status });
      if (reader) for (;;) {
        limits.read();
        const next = await reader.read(); if (next.done) break;
        size += next.value.length; if (size > limit) failure('invalid-response'); chunks.push(next.value);
      }
      if (timeout.aborted) unanswered();
      const bytes = new Uint8Array(size); let position = 0; for (const chunk of chunks) { bytes.set(chunk, position); position += chunk.length; }
      return new Response([204, 205, 304].includes(response.status) ? null : bytes, { status: response.status,
        headers: { 'Content-Type': response.headers.get('content-type')?.split(';')[0] === 'application/json' ? 'application/json' : 'application/octet-stream' } });
    } catch (error) { if (error instanceof AccountFailure) throw error; return unanswered(signal); }
    finally { limits.end(); timeout.removeEventListener('abort', abort); await reader?.cancel().catch(() => {}); }
  }
  // An answer's text; one that is not UTF-8 is malformed.
  private async text(response: Response): Promise<string> {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(await response.arrayBuffer()); }
    catch { return failure('invalid-response'); }
  }
  private parsed(text: string): Record<string, unknown> {
    try { return object(JSON.parse(text)); }
    catch (error) { if (error instanceof AccountFailure) throw error; return failure('invalid-response'); }
  }
  private async json(response: Response): Promise<Record<string, unknown>> { return this.parsed(await this.text(response)); }
  // The authorization endpoints take Android's request limits from the core:
  // a fetch cannot tell connecting from waiting, so the response must begin
  // within the connect and read timeouts together.
  // Each request's diagnostic line (#1206) names its endpoint and status only.
  // Only the answers the core names have a body read (twitch_oauth_reads_body,
  // #1491); the others reach the sign-in and validation by status alone.
  private async oauth(endpoint: TwitchOauthEndpoint, form?: string, authorization?: string, signal?: AbortSignal) {
    const core = await this.loadCore(), policy = core.twitchAccountPolicy();
    try {
      const response = await this.http(core.twitchOauthUrl(endpoint), { method: endpoint === 'validate' ? 'GET' : 'POST',
        headers: form !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : authorization ? { Authorization: authorization } : {},
        body: form }, signal, policy.responseLimitBytes,
        { budgetMs: policy.responseBudgetMs, headersMs: policy.connectTimeoutMs + policy.readTimeoutMs, readMs: policy.readTimeoutMs },
        status => core.twitchOauthReadsBody(endpoint, status));
      diagnostic('twitchAccount', [['phase', endpoint], ['http', response.status]]);
      return response;
    } catch (error) {
      diagnostic('twitchAccount', [['phase', endpoint], ['http', 0], ['failure', error instanceof AccountFailure ? error.reason : 'network']]);
      throw error;
    }
  }
  private loadCore(): Promise<TwitchAccountCore> {
    if (this.core) return Promise.resolve(this.core);
    return this.coreLoading ??= Promise.resolve().then(this.coreSource).then(core => { this.core = core; return core; },
      () => { this.coreLoading = undefined; return failure('network'); });
  }
  // The shared data model, which reads and changes the saved record.
  private loadModel(): Promise<TachiaiModel> {
    if (this.model) return Promise.resolve(this.model);
    return this.modelLoading ??= Promise.resolve().then(this.modelSource).then(model => { this.model = model; return model; },
      () => { this.modelLoading = undefined; return failure('storage-failed'); });
  }
  private loadedModel(): TachiaiModel { return this.model ?? failure('storage-failed'); }
  // The core, once an operation has loaded it.
  private loaded(): TwitchAccountCore { return this.core ?? failure('network'); }
  private async revoke(token: string): Promise<boolean> {
    try {
      const form = (await this.loadCore()).revealTwitchRevokeForm(token);
      return form != null && (await this.oauth('revoke', form)).status === 200;
    }
    catch { return false; }
  }
  // An operation that ends without keeping its grant puts back the record
  // it reserved. A Connect then asks Twitch to revoke the access token its
  // poll was issued unless the saved record holds it (the core's
  // twitch_sign_in_revokes, #1245), best effort: as on Android, the sign-in
  // ends with its own outcome whatever Twitch answers; a Forget that ended
  // it still reports an unconfirmed revocation. Answers whether the local
  // record was put back.
  private async cleanup(attempt: Attempt): Promise<boolean> {
    if (!attempt.cleanup) attempt.cleanup = (async () => {
      if (attempt.adopted) return true;
      const revision = attempt.committed ?? attempt.reservation;
      let restored = true;
      if (revision) {
        try { attempt.restored = await this.write(revision, attempt.previous?.document ?? this.cleared()) ?? attempt.restored; }
        catch { restored = false; }
      }
      const candidate = attempt.candidate;
      if (!candidate) attempt.revocationSettled = !attempt.tokenRequested || attempt.tokenParsed === true;
      else {
        // Never revoke a credential already owned by a newer durable revision.
        let saved: boolean | undefined;
        try { saved = (await this.read())?.grant?.accessToken === candidate; } catch {}
        // Local-only Forget makes no request; an unreadable record might hold it.
        attempt.revocationSettled = saved === true ||
          (saved !== undefined && !attempt.localOnlyCleanup && this.loaded().twitchSignInRevokes(true, saved) && await this.revoke(candidate));
      }
      return restored;
    })().catch(() => false);
    return attempt.cleanup;
  }
  private execute<T>(state: TwitchAppAccountState, work: (attempt: Attempt) => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new AccountFailure('cancelled'));
    if (this.operation || this.forgetting) return Promise.reject(new AccountFailure('busy'));
    const attempt: Attempt = { generation: ++this.generation, abort: new AbortController() };
    this.operation = attempt; this.state = state; this.reason = undefined; this.notice = undefined; this.publish();
    const task = Promise.resolve().then(() => Promise.all([this.loadCore(), this.loadModel()])).then(() => work(attempt)).then(value => {
      // A validation that ended without a failure clears the last one.
      if (!attempt.signIn) this.accountFailure = undefined;
      return value;
    }).catch(async error => {
      // A reserved record that could not be put back leaves the local record
      // uncertain: a storage failure, which Forget clears.
      const cleaned = await this.cleanup(attempt), reason = !cleaned ? 'storage-failed' : error instanceof AccountFailure ? error.reason : 'storage-failed';
      if (!cleaned) this.localRecordUncertain = true;
      diagnostic('twitchAccount', [['state', state], ['outcome', 'FAILED'], ['failure', reason]]);
      if (this.operation === attempt && attempt.generation === this.generation) {
        this.invalidate(reason); this.state = 'failed';
        const known = error instanceof AccountFailure ? error : undefined;
        if (attempt.signIn) {
          // A failed sign-in's lines (#1240); another failure is Android's
          // action notice, and the progress line stays where it stopped.
          const ended = cleaned && known ? signInFailure(known) : undefined;
          if (ended) { this.progress = { kind: 'failed', failure: ended }; this.notice = { kind: 'signIn', failure: ended }; }
          else if (cleaned && known?.reason !== 'cancelled') this.notice = { kind: 'actionFailed' };
        } else if (known?.account === null) this.accountFailure = undefined;
        else if (known && this.core) this.accountFailure = accountFailure(this.core, known) ?? this.accountFailure;
        this.publish();
      }
      throw new AccountFailure(reason);
    }).finally(() => { if (this.operation === attempt) this.operation = undefined; });
    attempt.work = task; return task;
  }
  // Twitch's answer about an access token, which must belong to `userId` when given.
  private async validation(accessToken: string, userId: string | null, signal: AbortSignal | undefined) {
    const core = this.loaded(), authorization = core.revealTwitchValidateAuthorization(accessToken) ?? failure('invalid-response');
    const response = await this.oauth('validate', undefined, authorization, signal);
    return { status: response.status, answer: core.twitchValidationAnswer(response.status, response.status === 200 ? await this.text(response) : null, userId) };
  }
  // Validates a sign-in's new token, requested at `requested`: any status but
  // 200 is Twitch's refusal, as on Android.
  private async checkToken(accessToken: string, requested: number, lifetimeMs: number | null, signal: AbortSignal, check: () => void): Promise<Checked> {
    const core = this.loaded();
    if (core.twitchValidationPlan(requested, lifetimeMs === null ? null : requested + lifetimeMs, this.wall(), false, false) !== 'validate') failure('expired');
    const started = this.wall(), { answer } = await this.validation(accessToken, null, signal); check();
    // A rejection, expiry or another client, user or scope needs reconnecting;
    // a malformed answer is not a rejection.
    if (answer.kind === 'failed') throw new AccountFailure(core.twitchAuthFailureReconnects(answer.failure) ? 'validation-failed' : 'invalid-response',
      { kind: 'auth', failure: answer.failure });
    const checked = { userId: answer.userId, login: answer.login, lifetimeMs: answer.lifetimeMs, started };
    this.acceptedExpiry(requested, lifetimeMs, checked, this.wall());
    return checked;
  }
  // The stated expiry a new pair is saved with, accepted at `savedAt`: the
  // earlier of the token's lifetime from its request and the validation's
  // from its start, or none when neither states one (2026-12-02; the core's
  // rule, #1552). Both started before acceptance, so the model's bound from
  // `savedAt` holds.
  private acceptedExpiry(requested: number, tokenLifetime: number | null, checked: Checked, savedAt: number): number | null {
    const expiry = this.loaded().twitchValidatedExpiry(tokenLifetime === null ? null : requested + tokenLifetime,
      checked.started, checked.lifetimeMs, savedAt, savedAt);
    if (expiry?.kind !== 'current') return failure('expired');
    return expiry.providerExpiresAtWallMs;
  }
  // Checks the saved account in the shared core's order (twitch_upkeep_apply,
  // #1605), as Android does. `unauthorized` names a stored revision whose
  // access token Twitch just answered 401; that pair is refreshed instead of
  // validated again.
  private async restoreIn(attempt: Attempt, unauthorized?: string, restarted = false): Promise<'connected' | 'disconnected'> {
    const core = this.loaded(), began = this.upkeepMoment();
    let previous: Saved | undefined;
    try { previous = await this.read(); }
    catch { this.active(attempt); this.localRecordUncertain = true; failure('storage-failed'); }
    this.active(attempt); this.localRecordUncertain = false;
    if (!held(previous)) { this.invalidate('stale'); this.stored = previous; this.reason = undefined; this.state = 'disconnected'; this.publish(); return 'disconnected'; }
    if (this.validated && this.stored?.revision !== previous.revision) this.invalidate('stale');
    this.stored = previous;
    // A refresh marker outlasting the refresh lock means its single-use result
    // was rejected or lost; only reconnecting can replace the pair. Another
    // user's refresh still in progress is awaited instead.
    if (previous.state === 'refreshing' && !restarted) {
      this.refreshWaits++;
      try { await exclusive(refreshLock(this.instanceId), async () => {}); } finally { this.refreshWaits--; }
      this.active(attempt); return this.restoreIn(attempt, undefined, true);
    }
    let saved = previous, login = previous.grant?.login ?? null, fresh = false;
    const reread = (): Promise<TwitchUpkeepEvent> => this.recorded(async () => {
      const now = await this.read();
      return { kind: 'record', at: this.upkeepMoment(), record: now?.revision === saved.revision ? this.upkeepRecord(now) : { kind: 'changed' } };
    });
    let step = this.moved(core, null, { kind: 'start', at: began,
      operation: { kind: 'check', unauthorized: unauthorized === previous.revision, allowRefresh: true, limit: 'refresh', revokeLeftover: true } });
    let event: TwitchUpkeepEvent | undefined = { kind: 'record', at: this.upkeepMoment(), record: this.upkeepRecord(previous) };
    for (;;) {
      if (event) step = this.moved(core, step.state, event);
      const action = step.action;
      switch (action.kind) {
        case 'validate':
          event = await this.answered(async () => {
            const { status, answer } = await this.validation(saved.grant!.accessToken, saved.grant!.userId, attempt.abort.signal);
            // A newer login is shown but not saved.
            if (answer.kind === 'accepted') login = answer.login ?? login;
            return { status, answer: answer.kind === 'accepted' ? { kind: 'accepted', lifetimeMs: answer.lifetimeMs } : answer };
          });
          break;
        case 'confirm': event = await reread(); break;
        // Each write below is made only while this revision is still the
        // record, which does here what Android's lock does.
        case 'readForExpiry': event = await reread(); break;
        case 'saveExpiry': {
          let document: string;
          try { document = this.transition(saved, (model, record) => model.twitchGrantTighten(record!, action.expiresAtWallMs, this.wall()), 'expired'); }
          catch { event = { kind: 'refused', at: this.upkeepMoment(), failure: 'expired' }; break; }
          event = await this.recorded(() => this.replaced(saved, document, value => { saved = value; }));
          break;
        }
        case 'readForRefresh': {
          const refreshed = await this.awaitRefresh(saved, step.state); this.active(attempt);
          // Another user changed the record first: check what it holds now.
          if (refreshed === 'changed') { if (restarted) failure('stale'); return this.restoreIn(attempt, undefined, true); }
          ({ step, saved } = refreshed); event = undefined;
          if (saved.grant) { login = saved.grant.login; fresh = true; }
          break;
        }
        case 'abandon': event = await this.recorded(() => this.replaced(saved, this.transition(saved, (model, record) => model.twitchGrantAbandon(record!)),
          value => { saved = value; this.stored = value; })); break;
        // The record needs reconnecting, as on Android; its access token
        // waits for Reconnect or Forget to revoke it.
        case 'saveReconnect': event = await this.recorded(() => this.replaced(saved, this.transition(saved, (model, record) =>
          model.twitchGrantReconnecting(record!, crypto.randomUUID())), value => { saved = value; this.stored = value; })); break;
        // A token an interrupted Reconnect left awaiting revocation
        // (decision Q4).
        case 'readRetiring': event = { kind: 'retiring', held: !!saved.retiring }; break;
        case 'revoke': {
          const token = saved.retiring!; attempt.retiring = { token, work: this.revoke(token).catch(() => false) };
          event = { kind: 'revoked', confirmed: await attempt.retiring.work }; break;
        }
        case 'saveRetired': event = await this.recorded(() => this.replaced(saved, this.transition(saved, (model, record) =>
          model.twitchGrantRetiredToken(record!, saved.retiring!)), value => { saved = value; })); break;
        // A check that saved nothing still needs the record it checked: a
        // Forget or another change meanwhile wins.
        case 'adopt':
          if (saved.revision === previous.revision) {
            const now = await this.read().catch(() => failure('storage-failed'));
            this.active(attempt); if (now?.revision !== previous.revision) failure('stale');
          }
          this.adopt({ ...saved, grant: { ...saved.grant!, login } }, fresh);
          event = { kind: 'adopted', at: this.upkeepMoment() };
          break;
        case 'ended':
          if (action.end.kind !== 'adopted') return upkeepFailed(core, action.end);
          this.publish(); this.active(attempt); return 'connected';
        default: return failure('stale');
      }
      this.active(attempt);
    }
  }
  // Goes on from the core's `readForRefresh` under the refresh lock. Every
  // caller for the same record shares one refresh and where it ended.
  private async awaitRefresh(expected: Saved, state: TwitchUpkeepState): Promise<Refreshed | 'changed'> {
    this.refreshWaits++;
    try {
      const key = this.instanceId + '/' + expected.revision;
      let shared = refreshes.get(key);
      if (!shared) {
        const started = exclusive(refreshLock(this.instanceId), () => this.refreshPair(expected, state));
        refreshes.set(key, shared = started);
        void started.catch(() => {}).finally(() => { if (refreshes.get(key) === started) refreshes.delete(key); });
      }
      return await shared;
    } finally { this.refreshWaits--; }
  }
  // Twitch's public-client refresh (client_id and refresh_token, no secret),
  // in the shared core's order (#1605): the refresh marker replaces the old
  // pair before its single-use token is sent, so a lost, rejected or unsaved
  // result needs reconnecting and the old token is never sent again. The
  // marker keeps only the old access token, for Reconnect or Forget to
  // revoke (decision Q4). Neither cancellation nor a closed controller aborts
  // a sent refresh: stopping it would lose the sign-in.
  private async refreshPair(expected: Saved, state: TwitchUpkeepState): Promise<Refreshed | 'changed'> {
    const core = this.loaded(), old = expected.grant!;
    let step: Upkeep = { state, action: { kind: 'readForRefresh' } }, saved = expected, pair: { accessToken: string; refreshToken: string; lifetimeMs: number | null } | undefined, checked: Checked | undefined;
    const keep = (value: Saved) => { saved = value; };
    const asked = (request: () => Promise<{ status: number; answer: TwitchUpkeepAnswer }>): Promise<TwitchUpkeepEvent> => {
      const now = this.now(), { beganMs, deadlineMs, tokenDeadlineMs } = step.state;
      return now < beganMs || [deadlineMs, tokenDeadlineMs].some(limit => limit !== null && now >= limit) ?
        Promise.resolve({ kind: 'unanswered', at: this.upkeepMoment(), late: true }) : this.answered(request);
    };
    while (step.state.locked) {
      const action: TwitchUpkeepAction = step.action;
      let event: TwitchUpkeepEvent, changed = false;
      switch (action.kind) {
        case 'readForRefresh':
          event = await this.recorded(async () => {
            const now = await this.read(); changed = now?.revision !== expected.revision;
            return { kind: 'record', at: this.upkeepMoment(), record: this.upkeepRecord(now) };
          });
          if (changed) return 'changed';
          break;
        case 'saveRefreshMarker':
          event = await this.recorded(() => this.replaced(saved, this.transition(saved, (model, record) => model.twitchGrantBeginRefresh(record!)), keep));
          if (event.kind === 'changed') return 'changed';
          break;
        case 'refresh':
          event = await asked(async () => {
            const response = await this.oauth('token', core.revealTwitchRefreshForm(old.refreshToken) ?? failure('invalid-response'));
            const answer = core.revealTwitchTokenAnswer(response.status, response.status === 200 ? await this.text(response) : null);
            if (answer.kind === 'failed') return { status: response.status, answer };
            pair = answer; return { status: response.status, answer: { kind: 'accepted', lifetimeMs: answer.lifetimeMs } };
          });
          break;
        case 'validateRefreshed':
          event = await asked(async () => {
            const { status, answer } = await this.validation(pair!.accessToken, old.userId, undefined);
            if (answer.kind === 'failed') return { status, answer };
            checked = { userId: answer.userId, login: answer.login, lifetimeMs: answer.lifetimeMs, started: step.state.startedMs };
            return { status, answer: { kind: 'accepted', lifetimeMs: answer.lifetimeMs } };
          });
          break;
        case 'saveRefreshed': {
          let document: string;
          try {
            document = this.transition(saved, (model, record) => withHandle(model.twitchTokenGrant(pair!.accessToken, pair!.refreshToken, pair!.lifetimeMs), token =>
              model.twitchGrantCompleteRefresh(record!, token, { userId: checked!.userId, login: checked!.login, expiresInMs: checked!.lifetimeMs },
                crypto.randomUUID(), action.savedAtWallMs, action.expiresAtWallMs)));
          } catch { event = { kind: 'refused', at: this.upkeepMoment(), failure: 'invalidResponse' }; break; }
          event = await this.recorded(() => this.replaced(saved, document, keep));
          break;
        }
        case 'abandon': event = await this.recorded(() => this.replaced(saved, this.transition(saved, (model, record) => model.twitchGrantAbandon(record!)), keep)); break;
        default: return failure('stale');
      }
      step = this.moved(core, step.state, event);
    }
    return { step, saved };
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
      let saved: Saved | undefined;
      try { saved = await this.read(); }
      catch { this.active(attempt); this.localRecordUncertain = true; failure('storage-failed'); }
      this.active(attempt); this.stored = saved; this.localRecordUncertain = false;
      this.reason = undefined; this.state = 'disconnected'; this.publish(); return 'disconnected' as const;
    }); } catch (error) { return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }
  connect(): Promise<'challenge' | 'connected' | 'failed' | 'cancelled'> { return this.beginConnect(false); }
  reconnect(): Promise<'challenge' | 'connected' | 'failed' | 'cancelled'> { return this.beginConnect(true); }
  private async beginConnect(replace: boolean): Promise<'challenge' | 'connected' | 'failed' | 'cancelled'> {
    if (this.challenge && this.signIn && this.now() < this.signIn.deadlineMs) return 'challenge';
    try { return await this.execute('requesting', async attempt => {
      let previous: Saved | undefined;
      try { previous = await this.read(); }
      catch (error) {
        // Connect replaces a record the model cannot read with a cleared one,
        // as on Android; nothing in it can be read to revoke.
        if (!(error instanceof TwitchAppRecordUnreadable)) throw error;
        this.active(attempt); this.writes++;
        try { await this.store.clear(this.instanceId); } finally { this.writes--; }
        this.active(attempt); previous = await this.read();
      }
      this.active(attempt); this.localRecordUncertain = false;
      if (held(previous) && !replace) { if (await this.restoreIn(attempt) !== 'connected') failure('stale'); return 'connected'; }
      // The new sign-in replaces an access token awaiting revocation with the
      // replaced pair's own; that one is attempted first (decision Q4).
      const core = this.loaded();
      const upkeep = await this.retire(core, this.moved(core, null, { kind: 'start', at: this.upkeepMoment(), operation: { kind: 'connect' } }),
        token => this.revoke(token));
      this.active(attempt);
      if (previous?.retiring) { previous = await this.read(); this.active(attempt); }
      attempt.previous = previous; attempt.previousCurrent = this.current();
      const reservation = await this.write(previous?.revision ?? null, previous?.document ?? this.cleared()); this.active(attempt);
      if (!reservation) failure('stale'); attempt.reservation = reservation.revision;
      ++this.cancellation; this.stored = reservation; this.invalidate('cancelled');
      attempt.signIn = true; this.signIn = undefined;
      let action = this.signInStep(core, { kind: 'start', at: this.moment() });
      while (action.kind === 'awaitForeground') {
        await this.awaitForeground(action.untilMs, attempt); this.active(attempt);
        action = this.signInStep(core, { kind: 'tick', at: this.moment() });
      }
      if (action.kind !== 'requestDeviceCode') return failure('invalid-response');
      // A request the app's departure stopped fails as Android's does: no answer.
      const { signal } = this.signInSignal(attempt);
      let response: Response;
      try { response = await this.oauth('device', core.twitchDeviceForm(), undefined, signal); }
      catch (error) { this.active(attempt); if (error instanceof RequestUnanswered) failure('network'); throw error; }
      let body: Record<string, unknown> | undefined;
      try { body = await this.json(response); } catch (error) { if (!(error instanceof AccountFailure) || error.reason !== 'invalid-response') throw error; }
      this.active(attempt);
      // A lifetime of 1 to 3,600 seconds, and a poll interval of 1 to 300
      // seconds or 5 when Twitch states none.
      const timing = body ? core.twitchDeviceChallenge(numberField(body, 'expires_in'), numberField(body, 'interval')) : undefined;
      // The core's user code, device code and verification URI checks, and the
      // activation link Android shows (parseDeviceChallenge, twitchActivationUri).
      const valid = body && typeof body.device_code === 'string' && core.twitchDeviceCodeValid(body.device_code) &&
        typeof body.user_code === 'string' && typeof body.verification_uri === 'string' ? body : undefined;
      const full = valid ? core.twitchActivationLink(valid.verification_uri as string, valid.user_code as string) : undefined;
      // Any status but 200 is Twitch's refusal, then an answer that does not
      // parse is invalid (the core's, as on Android).
      action = this.signInStep(core, { kind: 'deviceCode', at: this.moment(), status: response.status, timing: valid && full && timing ? timing : null });
      if (action.kind === 'ended') signInFailed(action.failure ?? { kind: 'auth', failure: 'invalidResponse' });
      if (action.kind !== 'showActivation' || !valid || !full) return failure('invalid-response');
      action = this.signInStep(core, { kind: 'tick', at: this.moment() });
      if (action.kind === 'ended') failure('expired');
      this.challenge = { userCode: valid.user_code as string, verificationUri: full, deviceCode: valid.device_code as string, revision: reservation.revision,
        previous, previousCurrent: attempt.previousCurrent, upkeep: upkeep.state };
      const challenge = this.challenge, deadline = this.signIn!.deadlineMs;
      // At the deadline a waiting challenge has expired; a granted token's
      // validation keeps its own acceptance deadline (the core's).
      clearTimeout(this.challengeTimer); this.challengeTimer = setTimeout(() => {
        if (this.challenge !== challenge || ['granted', 'accepting', 'validating'].includes(this.signIn?.stage ?? '')) return;
        void this.cancel().then(() => { if (!this.challenge && !this.current()) {
          this.state = 'disconnected'; this.reason = 'expired'; this.signInEnded({ kind: 'activationExpired' }); this.publish();
        } });
      }, Math.max(1, deadline - this.now()));
      this.state = 'challenge'; this.reason = undefined; this.publish(); return 'challenge';
    }); } catch (error) { return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }
  async poll(): Promise<PollResult | 'failed' | 'cancelled'> {
    // A challenge exists only once an operation has loaded the core.
    const challenge = this.challenge, core = this.core;
    if (!challenge || !core || this.operation || this.forgetting) return 'waiting';
    // The core says when the next poll is due, and pauses the sign-in while
    // the app is away (#1372).
    const next = this.signInStep(core, { kind: 'tick', at: this.moment() });
    if (next.kind === 'ended') {
      this.challenge = undefined; this.reason = 'expired'; this.signInEnded(next.failure ?? { kind: 'activationExpired' }); this.state = 'disconnected'; this.publish();
      return 'expired';
    }
    if (next.kind !== 'poll') return 'waiting';
    try { return await this.execute('polling', async attempt => {
      attempt.reservation = challenge.revision;
      attempt.previous = challenge.previous; attempt.previousCurrent = challenge.previousCurrent;
      attempt.tokenRequested = true; attempt.signIn = true;
      // A request that got no answer, or that the app's departure stopped:
      // the core waits for the next poll or ends the sign-in.
      const missed = (error: unknown, held: AbortSignal) => {
        if (!(error instanceof RequestUnanswered) || attempt.abort.signal.aborted) throw error;
        this.active(attempt);
        return held.aborted;
      };
      const started = this.wall(), polled = this.signInSignal(attempt);
      let response: Response, text: string | null, body: Record<string, unknown>;
      try {
        response = await this.oauth('token', core.revealTwitchDeviceTokenForm(challenge.deviceCode) ?? failure('invalid-response'), undefined, polled.signal);
        // Another status is an answer without fields: the core's refusal (#1491).
        text = core.twitchOauthReadsBody('token', response.status) ? await this.text(response) : null;
        body = text === null ? {} : this.parsed(text);
      } catch (error) {
        const action = this.signInStep(core, { kind: 'pollUnanswered', at: this.moment(), held: missed(error, polled.held) });
        if (action.kind === 'ended') signInFailed(action.failure ?? { kind: 'auth', failure: 'network' });
        this.state = 'challenge'; this.publish(); return 'waiting';
      }
      attempt.tokenParsed = true;
      if (response.status === 200 && accessValid(core, body.access_token)) attempt.candidate = body.access_token;
      this.active(attempt);
      const answer = core.twitchDevicePoll(response.status, codeField(body, 'error'), codeField(body, 'message'));
      let action = this.signInStep(core, { kind: 'pollAnswer', at: this.moment(), status: response.status,
        error: codeField(body, 'error'), message: codeField(body, 'message') });
      if (action.kind === 'wait') { this.state = 'challenge'; this.publish(); return answer === 'slowDown' ? 'slow-down' : 'pending'; }
      // The core's end of the sign-in for any other answer (#1240), as on
      // Android: declined, expired, a rejected device code, another status
      // or an unrecognized or conflicting answer. A grant answered after the
      // deadline is revoked as a failed attempt's.
      if (action.kind === 'ended') {
        const ended = action.failure ?? { kind: 'auth', failure: 'rejected' };
        if (answer === 'denied' || answer === 'expired') {
          const result = ended.kind === 'denied' ? 'denied' : 'expired';
          this.challenge = undefined; this.state = 'disconnected'; this.reason = result; this.signInEnded(ended); this.publish();
          return result;
        }
        signInFailed(ended);
      }
      if (action.kind !== 'readToken' || !attempt.candidate) return failure('invalid-response');
      // The core's failure, as Android's sign-in reports it.
      const token = core.revealTwitchTokenAnswer(response.status, text);
      if (token.kind === 'failed') signInFailed({ kind: 'auth', failure: token.failure });
      const ttl = token.lifetimeMs, access = token.accessToken, refresh = token.refreshToken;
      // Native accepts an unspecified token TTL only after exact validation
      // within 30 seconds; only Twitch's rejection then ends the grant. A
      // granted code is never polled again: a validation the app's departure
      // stopped is repeated with this token on its return.
      action = this.signInStep(core, { kind: 'token', at: this.moment(), lifetimeMs: ttl });
      let checked: Checked | undefined;
      while (action.kind !== 'approved') {
        if (action.kind === 'ended') signInFailed(action.failure ?? { kind: 'activationExpired' });
        if (action.kind === 'awaitForeground') {
          await this.awaitForeground(action.untilMs, attempt); this.active(attempt);
          action = this.signInStep(core, { kind: 'tick', at: this.moment() }); continue;
        }
        if (action.kind !== 'validate') return failure('invalid-response');
        const validated = this.signInSignal(attempt);
        try {
          checked = await this.checkToken(access, started, ttl, validated.signal, () => this.active(attempt));
        } catch (error) {
          action = this.signInStep(core, { kind: 'validationUnanswered', at: this.moment(), held: missed(error, validated.held) }); continue;
        }
        this.active(attempt);
        action = this.signInStep(core, { kind: 'validation', at: this.moment(), lifetimeMs: checked.lifetimeMs });
      }
      if (!checked) return failure('invalid-response');
      const acceptance = this.signIn!.acceptanceDeadlineMs;
      const old = challenge.previous?.grant;
      if (old?.accessToken === access && old.userId !== checked.userId) failure('validation-failed');
      // The previous record's marker, keeping its access token for
      // revocation (decision Q4), completed with the new pair.
      const savedAt = this.wall(), expires = this.acceptedExpiry(started, ttl, checked, savedAt);
      const document = this.transition(challenge.previous, (model, record) => withHandle(model.twitchTokenGrant(access, refresh, ttl), token => {
        const base = held(challenge.previous) && record ? model.twitchGrantReconnecting(record, crypto.randomUUID()) :
          model.twitchGrantConnecting(this.instanceId, crypto.randomUUID());
        return withHandle(base, base => model.twitchGrantCompleteConnection(base, token,
          { userId: checked.userId, login: checked.login, expiresInMs: checked.lifetimeMs }, savedAt, expires));
      }), 'invalid-response');
      let committed = await this.write(challenge.revision, document);
      if (committed) attempt.committed = committed.revision;
      this.active(attempt); if (this.now() >= acceptance) failure('expired'); if (!committed) failure('stale');
      attempt.adopted = true; this.stored = committed; this.challenge = undefined; clearTimeout(this.challengeTimer);
      // Reconnect revokes the replaced access token; the local copy goes
      // whether or not Twitch confirms (decision Q4).
      const ended = await this.retire(core, this.moved(core, challenge.upkeep, { kind: 'saved', at: this.upkeepMoment() }), token => {
        attempt.retiring = { token, work: this.revoke(token) }; return attempt.retiring.work;
      });
      this.active(attempt);
      if (ended.action.kind === 'ended' && ended.action.end.kind !== 'replaced') upkeepFailed(core, ended.action.end);
      if (committed.retiring) {
        const now = await this.read(); this.active(attempt);
        if (!now?.grant || now.generation !== committed.generation) return failure('stale'); committed = now;
      }
      this.adopt(committed, true); this.accountFailure = undefined; this.progress = { kind: 'succeeded' };
      this.active(attempt); this.publish(); this.active(attempt); return 'authorized';
    }); } catch (error) { this.challenge = undefined; return error instanceof AccountFailure && error.reason === 'cancelled' ? 'cancelled' : 'failed'; }
  }

  request(input: string, options: TwitchAppRequest = {}): Promise<Response> {
    const cancellation = this.cancellation;
    const work = this.queue.then(() => {
      if (this.disposed || cancellation !== this.cancellation || options.signal?.aborted) failure('cancelled');
      // As Android's preparation reads the saved login: none is missing, an
      // unreadable record is unavailable, and a saved pair needs reconnecting.
      if (!this.current() && !this.canRefresh()) failure(this.localRecordUncertain ? 'storage-failed' : held(this.stored) ? 'validation-failed' : 'missing');
      return this.execute('checking', async attempt => {
      let url: URL; try { url = new URL(input); } catch { return failure('invalid-response'); }
      const method = options.method ?? 'GET';
      if (!await admittedTwitchAppApi(url, method) || !['https://gql.twitch.tv', 'https://api.twitch.tv'].includes(url.origin) ||
        url.origin === 'https://gql.twitch.tv' && (typeof options.body !== 'string' || options.body.length > 65536) ||
        url.origin === 'https://api.twitch.tv' && options.body !== undefined || options.continueWatching && url.origin !== 'https://gql.twitch.tv') failure('invalid-response');
      await this.restoreIn(attempt); this.active(attempt);
      for (let refreshed = false; ; refreshed = true) {
        if (!this.current()) failure('validation-failed'); await this.verifyRevision(); this.active(attempt);
        const used = this.stored!, grant = used.grant!, signal = options.signal ? AbortSignal.any([options.signal, attempt.abort.signal]) : attempt.abort.signal;
        if ((url.pathname === '/helix/channels/followed' || url.pathname === '/helix/streams/followed') &&
          url.searchParams.get('user_id') !== grant.userId) failure('validation-failed');
        if (signal.aborted) failure('cancelled');
        // The core's headers (#1552): GraphQL's playback access or Continue
        // watching, with the account's token or the proof's sentinel, or Helix.
        const core = this.loaded(), gql = url.origin === 'https://gql.twitch.tv';
        const headers = (gql ? core.revealTwitchGqlHeaders(options.continueWatching ? 'continueWatching' : 'playbackAccess',
          options.continueWatching === 'sentinel' ? core.twitchContinueWatchingPolicy().sentinelToken : grant.accessToken) :
          core.revealTwitchHelixHeaders(grant.accessToken)) ?? failure('invalid-response');
        const response = await this.http(url.href, { method, body: options.body,
          headers: Object.fromEntries(headers.map(header => [header.name, header.value])) }, signal, 1048576,
          apiTiming(core, gql ? 'gql' : 'helix'));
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
    // Android's Cancel leaves the status and says so on the progress line.
    if (operation || challenge) this.progress = { kind: 'cancelled' };
    const generation = ++this.generation; ++this.cancellation; operation?.abort.abort(); this.challenge = undefined; clearTimeout(this.challengeTimer);
    const reservation = operation?.reservation ?? challenge?.revision, previous = operation?.previous ?? challenge?.previous;
    let restored: Saved | undefined;
    if (reservation) restored = await Promise.resolve().then(() => this.write(reservation, previous?.document ?? this.cleared())).catch(() => undefined);
    if (operation && restored) operation.restored = restored;
    await operation?.work?.catch(() => {});
    const clean = operation ? await this.cleanup(operation) : true;
    if (this.generation !== generation) return;
    restored ??= operation?.restored;
    if (!this.forgetting && restored) {
      this.stored = restored;
      if ((operation?.previousCurrent ?? challenge?.previousCurrent) && restored.grant) { try { this.adopt(restored); } catch {} }
    }
    if (!clean) this.localRecordUncertain = true;
    if (!this.forgetting) { this.state = !clean ? 'failed' : this.current() ? 'connected' : 'disconnected'; this.reason = !clean ? 'storage-failed' : this.current() ? undefined : 'cancelled'; this.publish(); }
  }
  forget(options: { localOnly?: boolean } = {}): Promise<'revoked' | 'unconfirmed' | 'no-grant-held'> {
    if (this.disposed) return Promise.resolve('unconfirmed');
    if (options.localOnly) {
      this.forgettingLocalOnly = true;
      if (this.operation) this.operation.localOnlyCleanup = true;
    }
    if (this.forgetting) return this.forgetting;
    const operation = this.operation; ++this.generation; ++this.cancellation; operation?.abort.abort(); this.challenge = undefined; clearTimeout(this.challengeTimer);
    this.invalidate('cancelled'); this.state = 'forgetting'; this.notice = undefined; this.publish();
    this.forgetting = (async () => {
      let cleared: { previous?: TwitchAppStoredDocument; unknown: boolean }, previous: Saved | undefined;
      this.writes++;
      try {
        await Promise.all([this.loadModel(), this.loadCore()]); cleared = await this.store.clear(this.instanceId);
        try { previous = cleared.previous && this.saved(cleared.previous); } catch { cleared = { unknown: true }; }
      }
      catch {
        this.reason = 'storage-failed'; this.state = 'failed'; this.notice = { kind: 'forget', notice: 'notCleared' }; this.publish(); return 'unconfirmed' as const;
      }
      finally { this.writes--; }
      await operation?.work?.catch(() => {});
      const token = previous?.grant?.accessToken, retiring = previous?.retiring;
      const pending = operation ? await this.cleanup(operation) && operation.revocationSettled !== false : true;
      // Forget revokes both of the replaced record's tokens (decision Q4),
      // which the cleared record does not keep. An ended attempt's cleanup
      // has asked for its own token already.
      const core = this.loaded(), tokens = [token, retiring].filter(value => value != null);
      let step = this.moved(core, null, { kind: 'start', at: this.upkeepMoment(), operation: { kind: 'forget', keepsToken: false } });
      step = this.moved(core, step.state, { kind: 'saved', at: this.upkeepMoment() });
      while (step.action.kind === 'readRetiring') {
        step = this.moved(core, step.state, { kind: 'retiring', held: tokens.length > 0 });
        if (step.action.kind !== 'revoke') break;
        const next = tokens.shift()!;
        const confirmed = operation?.candidate === next && !operation.adopted ? true : !this.forgettingLocalOnly &&
          await (operation?.retiring?.token === next ? operation.retiring.work : this.revoke(next));
        step = this.moved(core, step.state, { kind: 'revoked', confirmed });
      }
      const revoked = step.action.kind === 'ended' && step.action.end.kind === 'replaced' && step.action.end.revocationConfirmed;
      this.stored = undefined; this.localRecordUncertain = false; this.state = 'disconnected';
      const confirmed = revoked && pending && !cleared.unknown;
      this.reason = confirmed ? undefined : 'cleanup-unconfirmed'; this.accountFailure = undefined;
      // The core's notice, as Android's Forget shows it.
      this.notice = { kind: 'forget', notice: this.loaded().twitchForgetNotice(true, confirmed) }; this.publish();
      return !confirmed ? 'unconfirmed' as const : token || retiring || operation?.candidate ? 'revoked' as const : 'no-grant-held' as const;
    })().finally(() => { this.forgetting = undefined; this.forgettingLocalOnly = false; });
    return this.forgetting;
  }
  // Releases this controller's observers/requests, never the remembered account.
  async dispose(): Promise<void> {
    this.disposed = true; this.invalidate('cancelled'); await this.cancel(); clearTimeout(this.timer); clearTimeout(this.challengeTimer);
    this.unsubscribeStore(); this.listeners.clear(); this.invalidations.clear();
  }
}
