import { randomBytes, randomUUID } from 'node:crypto';
import {
  AbemaAccountError, type AbemaAccountCore, abemaEmailCheck, abemaEmailResult, abemaEmailUrl, abemaProfileCheck, abemaProfileResult, abemaProfileUrl,
  decodedAbemaGrant, requireVerified, validAbemaInstanceId,
  type AbemaAccountFailure, type AbemaAccountGrant,
} from './abema-account-policy.js';
import type { StoredAbemaAccount } from './abema-account-store.js';
import { AbemaRenewalLedger, renewalPlanPending, type AbemaRenewalLedgerStorage } from './abema-renewal-ledger.js';
import type { TachiaiCore } from './core.js';
import { diagnosticFields, type DiagnosticEntries, type DiagnosticField, type DiagnosticTag } from '#shared/diagnostic-fields';
import type {
  AbemaGrantGeneration, AbemaRenewalPolicy, AbemaRenewalAdmissionAnswer, AbemaRenewalAdmissionConfig, AbemaRenewalAdmissionEvent,
  AbemaRenewalAdmissionState, AbemaRenewalOutcome, AbemaRenewalResult as CoreRenewalResult, AbemaRenewalTimerResult, AbemaAccountStatus as CoreAccountStatus,
  AbemaAccountFailure as CoreAccountFailure, AbemaAccountGrantTimes, AbemaAccountSessionEvent, AbemaAccountSessionState,
  AbemaReadinessStatus, AbemaAccountAction, AbemaAccountActivity, AbemaAccountReadiness,
  AbemaAccountProgress as CoreAccountProgress, AbemaCollectionState, AbemaRenewalCandidateStep, CatalogAccess,
} from '../../../build/core/node/tachiai_core_web.js';
import { abemaCollectionUrl, abemaMyListResponse, abemaMyListRetryAt, parseAbemaCollection, type AbemaCollectionKind, type AbemaMyListCore, type AbemaMyListEntry,
  type AbemaMyListPage } from './abema-my-list.js';

// ABEMA account connection by email sign-in (#882), ported from Android's
// AbemaAccountConnectionController and AbemaAccountSession. One entry per
// provider instance. The page sees only the finite UI state below; the
// account id and bearer stay in this process. Electron specifics (the sign-in
// window and requests over the route) are behind AbemaApprovalHost, so this
// state machine is tested with plain Node.

// PAUSED: the app's page is hidden, as Android's account pauses in the background (#1245).
export type AbemaAccountStatus = 'MISSING' | 'UNVERIFIED' | 'PAUSED' | 'CONNECTED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'TEMPORARY' | 'STORAGE_FAILED';
// RENEWING: a check found the saved grant expired and waits for its renewal
// (Android's readiness observing a renewal in flight or waiting to retry).
export type AbemaAccountProgress = 'IDLE' | 'READING' | 'PREPARING' | 'CHECKING' | 'RENEWING' | 'WAITING_APPROVAL' | 'FORGETTING';
// Android's AbemaAutomaticRenewalResult, plus the readiness answers READY (no
// renewal is due) and FAILURE (the saved record cannot be renewed).
export type AbemaRenewalResult = 'SUCCESS' | 'INTERACTION_REQUIRED' | 'CANCELLED' | 'TEMPORARY_FAILURE' | 'STORAGE_FAILURE';
type AbemaReadiness = AbemaRenewalResult | 'READY' | 'FAILURE';
// My List's or History's access, Android's CatalogAccess for the collection
// (AbemaCollectionAccountBinding.kt). CHECKING is the first page's proof in
// progress, while Android's capabilities are still loading.
export type AbemaMyListAccess = 'AVAILABLE' | 'AUTHORIZATION_REQUIRED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'CHECKING';
// Android's CatalogFailure, as AbemaAccountCollectionsCatalog.browse returns it.
export type AbemaMyListFailure = 'ACCESS_REQUIRED' | 'INVALID_INPUT' | 'RATE_LIMITED' | 'TEMPORARY';
export type AbemaMyListResult = { ok: true; entries: AbemaMyListEntry[]; cursor: string | null } |
  { ok: false; failure: AbemaMyListFailure; retryAtMs: number | null };
export interface AbemaAccountView {
  status: AbemaAccountStatus;
  progress: AbemaAccountProgress;
  busy: boolean;
  connected: boolean;
  saved: boolean;
  // The saved grant has passed its expiry; without renewal it needs Sign in again.
  expired: boolean;
  canForget: boolean;
  // A sign-in is in progress, from Connect until it ends.
  canCancel: boolean;
  myList: AbemaMyListAccess;
  history: AbemaMyListAccess;
  // Finish connection is offered (Android's canContinue, #1249).
  canContinue: boolean;
  // How many times the accounts have returned to the foreground (#1249):
  // the shown account section decides on each whether to check again.
  returns: number;
}

// One sign-in attempt, as the window sees it.
export interface AbemaApprovalAttempt {
  readonly instanceId: string;
  // Whether this attempt may still capture: not ended and before its deadline.
  current(): boolean;
  // ABEMA's own email request from a trusted page, decoded; undefined when
  // that request was not a usable grant. The latest one replaces earlier ones.
  candidate(grant: AbemaAccountGrant | undefined): void;
  // The user closed the window or chose Return to Tachiai.
  closed(): void;
  // The window ended the sign-in itself (route, region, TLS or renderer
  // failure); like Android's cancelled result, nothing is verified.
  refused(): void;
}
export interface AbemaApprovalWindow { close(): void }
// One automatic renewal, as the hidden browser sees it.
export interface AbemaRenewalAttempt {
  readonly instanceId: string;
  // Whether this renewal may still capture: not ended, before its deadline,
  // the same saved grant and route, and no sign-in or Forget since it began.
  current(): boolean;
}
// A 429 carries its Retry-After header, for My List.
export interface AbemaApprovalReply { status: number; body?: string; retryAfter?: string }
// What a 200 must be: at most `limit` bytes of a content type `contentType` accepts.
export interface AbemaApprovalResponseRule { limit: number; contentType: (value: string | undefined) => boolean }
export interface AbemaApprovalHost {
  // Opens the sign-in window at once, which then loads ABEMA's account page
  // over the route. `fresh` (Sign in again) first clears its cookies, storage
  // and cache.
  open(attempt: AbemaApprovalAttempt, fresh: boolean): Promise<AbemaApprovalWindow | undefined>;
  // One GET over the route with only the bearer. A 200 carries its checked
  // body; `response` defaults to the account responses' rule (Android's
  // AbemaAccountTransport: 64 KiB, accountJsonContentType).
  request(instanceId: string, url: string, bearer: string, signal: AbortSignal, response?: AbemaApprovalResponseRule): Promise<AbemaApprovalReply>;
  // Which route ABEMA's traffic uses now. A sign-in that began on another
  // route is not verified or saved (Android ends it when its route owner changes).
  route(): string;
  // Clears a deleted instance's sign-in browser profile.
  clear(instanceId: string): Promise<void>;
  // Android's AbemaRenewalBrowserService: ABEMA's account page in a hidden,
  // unattached browser with the instance's remembered sign-in profile, over
  // ABEMA's route, never reset and with nothing entered. It resolves with the
  // first grant ABEMA's own email request carries, once the browser has
  // closed, or undefined when the page fails, refuses or is aborted.
  renew(attempt: AbemaRenewalAttempt, signal: AbortSignal): Promise<AbemaAccountGrant | undefined>;
  // Whether ABEMA's traffic has a route yet: not while the page has not
  // reported its routes or ABEMA instances ask for different ones.
  routeAssigned(): boolean;
}
export interface AbemaAccountStorage {
  read(instanceId: string): Promise<StoredAbemaAccount | null>;
  // canCommit runs just before the file is replaced; false saves nothing.
  replace(instanceId: string, grant: AbemaAccountGrant, acceptedAtMs: number, canCommit?: () => boolean): Promise<StoredAbemaAccount>;
  // Puts back the record the instance's latest replacement replaced, while
  // the file still holds that replacement; the record restored (null: none).
  rollback(instanceId: string, replaced: StoredAbemaAccount): Promise<StoredAbemaAccount | null>;
  forget(instanceId: string): Promise<void>;
}
export interface AbemaAccountClock {
  now(): number;
  // A monotonic clock for the renewal readiness memo (milliseconds, never
  // negative); without one, `now` stands in.
  elapsed?(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// Automatic renewal (#969), ported from Android: AbemaAutomaticRenewal.kt,
// AbemaRenewalJobLedger.kt, AbemaRenewalJobRun.kt, AbemaRenewalTimer.kt,
// AbemaRenewalRetryLoop.kt, AbemaRenewalReadinessCoordinator.kt and
// AbemaAccountRenewalOperation.kt. Its rules come from the shared core
// (#991), as on Android (AbemaRenewalCore.kt): when renewal is due, how a
// plan's attempts are counted and retried, which results the readiness
// retry loop and the timer try again, and what a result means for the plan.
// Only public scheduling metadata enters it, never a grant.
export type AbemaRenewalCore = Pick<TachiaiCore, 'abemaJoinedRenewalOutcome' | 'abemaRenewalConsume' | 'abemaRenewalDefer' | 'abemaRenewalDueWallMs' |
  'abemaRenewalLeadReached' | 'abemaRenewalLedgerLimits' | 'abemaRenewalPolicy' | 'abemaRenewalReconcile' | 'abemaRenewalRecovered' | 'abemaRenewalRetryReason' |
  'abemaRenewalSettle' | 'abemaRenewalTimerRetries' | 'abemaRenewalTimerWaitMs' | 'abemaRenewalVerdict' | 'abemaRenewalReadinessStatus' | 'abemaRenewalRetired' |
  'abemaRenewalTimerResult' | 'abemaReadinessScreen' | AbemaSessionCoreFunction>;
// The core's account session (Android's AbemaAccountSession) and the
// renewal admission (its AbemaRenewalReadinessCoordinator and retry loop).
type AbemaSessionCoreFunction = 'abemaAccountSessionStart' | 'abemaAccountSessionStep' | 'abemaAccountLimits' | 'abemaAccountExpiryWaitMs' |
  'abemaAccountWallUsable' | 'abemaRenewalAdmissionConfig' | 'abemaRenewalAdmissionApply' | 'abemaAccountForegroundAction' | 'abemaAccountInForeground' |
  'abemaAccountActionStart' | 'abemaAccountActionEnd' |
  'abemaSignInReturn' | 'abemaSignInOffersFinish' | AbemaCollectionCoreFunction;
// My List's and History's access and answers, and the renewal candidate's
// outcome table: the core's (#1494), as Android applies them.
type AbemaCollectionCoreFunction = 'abemaCatalogAccess' | 'abemaCollectionResponse' | 'abemaCollectionFirstPageAccess' |
  'abemaRenewalCandidateVerdict';
// The core (renewal's rules and My List's page), and where renewal plans are
// kept between runs of the app.
// `diagnostic` writes the account's steps to the diagnostics file
// (diagnostic-log.ts): each request's step and HTTP status, each failure's
// category and each renewal's result, never the account, its email or grant.
export interface AbemaRenewalDependencies { core: AbemaRenewalCore & AbemaMyListCore & AbemaAccountCore; ledger: AbemaRenewalLedgerStorage;
  diagnostic?: (tag: DiagnosticTag, fields: DiagnosticField[]) => void }
// The core's status and failure names ('reconnectRequired') as the page's ('RECONNECT_REQUIRED').
const statusOf = (status: CoreAccountStatus) => status.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AbemaAccountStatus;
const coreFailure = (failure: AbemaAccountFailure) =>
  failure.toLowerCase().replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()) as CoreAccountFailure;
// The page's progress ('WAITING_APPROVAL') as the core's ('waitingApproval'), and back.
const coreProgress = (progress: AbemaAccountProgress) =>
  progress.toLowerCase().replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()) as CoreAccountProgress;
const progressOf = (progress: CoreAccountProgress) => progress.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AbemaAccountProgress;
// A list's access as the core's ('authorizationRequired') and back ('AUTHORIZATION_REQUIRED').
type ListAccess = Exclude<AbemaMyListAccess, 'CHECKING'>;
const coreAccess = (access: ListAccess) => access.toLowerCase().replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()) as CatalogAccess;
const accessOf = (access: CatalogAccess) => access.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as ListAccess;

const coreResults: Record<AbemaRenewalResult, CoreRenewalResult> = {
  SUCCESS: 'success', INTERACTION_REQUIRED: 'interactionRequired', CANCELLED: 'cancelled', TEMPORARY_FAILURE: 'temporaryFailure', STORAGE_FAILURE: 'storageFailure',
};
const renewalResults = Object.fromEntries(Object.entries(coreResults).map(([page, core]) => [core, page])) as Record<CoreRenewalResult, AbemaRenewalResult>;
// A saved grant's public scheduling metadata.
const generationOf = (record: StoredAbemaAccount): AbemaGrantGeneration =>
  ({ generation: record.generation, acceptedWallMs: record.acceptedAtMs, expiresWallMs: record.expiresAtMs });
const sameGeneration = (a: AbemaGrantGeneration, b: AbemaGrantGeneration) =>
  a.generation === b.generation && a.acceptedWallMs === b.acceptedWallMs && a.expiresWallMs === b.expiresWallMs;
// The same saved grant: Android's renewal scope compares these fields, not object identity.
const sameRecord = (a: StoredAbemaAccount | null | undefined, b: StoredAbemaAccount | null | undefined) => !!a && !!b &&
  a.userId === b.userId && a.bearer === b.bearer && a.expiresAtMs === b.expiresAtMs && a.acceptedAtMs === b.acceptedAtMs && a.generation === b.generation;
// An account scope a renewal renews: one saved grant on one route, until Forget.
interface RenewalScope { record: StoredAbemaAccount; route: string; epoch: number }
const sameScope = (a: RenewalScope, b: RenewalScope) => sameRecord(a.record, b.record) && a.route === b.route && a.epoch === b.epoch;
// A readiness answer as the core's readiness status: a renewal's result as
// Android's coordinator publishes it (the core's rule: a cancellation is a
// temporary failure).
function readinessOf(core: AbemaRenewalCore, result: AbemaReadiness): AbemaReadinessStatus {
  return result === 'READY' ? 'ready' : result === 'FAILURE' ? 'failure' : core.abemaRenewalReadinessStatus(coreResults[result]);
}
// A remembered or refused readiness status as a readiness answer.
const readinessResults: Partial<Record<AbemaReadinessStatus, AbemaReadiness>> = {
  ready: 'READY', interactionRequired: 'INTERACTION_REQUIRED', temporaryFailure: 'TEMPORARY_FAILURE', storageFailure: 'STORAGE_FAILURE',
  cleanupUnconfirmed: 'TEMPORARY_FAILURE',
};
// A timer attempt's result as Android's AbemaRenewalTimerRun ends it (the core's rule).
function timerResult(core: AbemaRenewalCore, result: AbemaReadiness, current: boolean): AbemaRenewalTimerResult {
  return core.abemaRenewalTimerResult(readinessOf(core, result), current);
}
// A saved grant's public times, for the core's session.
const timesOf = (record: StoredAbemaAccount): AbemaAccountGrantTimes => ({ acceptedWallMs: record.acceptedAtMs, expiresWallMs: record.expiresAtMs });
// This bounds what the page can ask for. It is a cache bound, not the data
// model's limit on provider instances (modelLimits().maxProviderInstances,
// 16): entries busy or keeping a saved account are never evicted, and those of
// removed instances stay until evicted, so it leaves room for twice as many.
const MAXIMUM_INSTANCES = 32;
// How many of an instance's renewals a playing feed's account may follow.
const RENEWALS_KEPT = 16;

interface Pending {
  nonce: string;
  deadline: number;
  timer?: unknown;
  window?: AbemaApprovalWindow;
  candidate?: AbemaAccountGrant;
  // The window returned with the grant, which is verified in the foreground.
  returned?: boolean;
  // The grant being verified, kept for Finish connection if leaving the
  // foreground interrupts its verification.
  verifying?: AbemaAccountGrant;
  ended: boolean;
  // Its grant was saved: it does not end unsaved.
  stored?: boolean;
  // ABEMA's route when the sign-in began.
  route: string;
}
// My List or History for one validated account, on one route. A new
// validation, a changed record or route, expiry or Forget ends it (Android's
// collection lease); its first page proves access and is kept for the first
// browse.
interface MyList {
  kind: AbemaCollectionKind;
  record: StoredAbemaAccount;
  route: string;
  access: 'PENDING' | ListAccess;
  seed?: AbemaMyListPage;
  // The page's single-use continuation token and ABEMA's own value behind it.
  continuation?: { token: string; next: string };
  abort?: AbortController;
}
// The renewal in flight for one saved grant on one route; every caller joins it.
interface Renewal {
  // Its number in the readiness memo.
  work: number;
  record: StoredAbemaAccount;
  route: string;
  epoch: number;
  abort: AbortController;
  ended: boolean;
  expired: boolean;
  // A request over the route failed in transport: evidence that ABEMA was
  // temporarily unavailable, which lets a plan retry after expiry.
  transport: boolean;
  promise: Promise<AbemaRenewalResult>;
}
// What a renewal request is answered with: a result (`observed`: existing
// work's remembered or refused result), a wait for the retry loop's backoff
// or another renewal, or a renewal to join or launch.
type Admission = { kind: 'result'; result: AbemaReadiness; observed?: true } | { kind: 'wait' } |
  { kind: 'join'; renewal: Renewal } | { kind: 'launch'; relaunch: boolean; work: number };
// The pre-expiry timer's window for one grant generation (Android's AbemaRenewalTimer slot).
interface TimerSlot { generation: AbemaGrantGeneration; fired: boolean; retries: number; handle?: unknown }
interface Entry {
  id: string;
  // The core's session (Android's AbemaAccountSession): the status, whether
  // the loaded record passed the profile and email checks in this run of the
  // app, and the latest wall time a grant was accepted or found usable at (an
  // earlier clock means it was rolled back, and the grant is not used).
  session: AbemaAccountSessionState;
  progress: AbemaAccountProgress;
  busy: boolean;
  forgetting: boolean;
  record: StoredAbemaAccount | null;
  loaded: boolean;
  // Every action and Cancel takes a new run; work from an older run is dropped.
  run: number;
  // Forget takes a new epoch; a save that finishes after it is not adopted.
  epoch: number;
  flow: boolean;
  // The first read of the saved account, which actions wait for.
  loading?: Promise<void>;
  pending?: Pending;
  abort?: AbortController;
  expiry?: unknown;
  list?: MyList;
  history?: MyList;
  // My List and History requests run one at a time, in order.
  lists: Promise<unknown>;
  renewal?: Renewal;
  timer?: TimerSlot;
  // The timer's attempt is running.
  timing: boolean;
  // The renewal job's next run, and whether it is running.
  job?: unknown;
  jobRunning: boolean;
  // The grants renewals replaced in this run of the app, each with its
  // same-account successor: a feed playing with one keeps playing with the
  // next (#1856), as Android's account lease follows a renewal.
  renewed: { from: StoredAbemaAccount; to: StoredAbemaAccount }[];
}

export class AbemaAccounts {
  private readonly entries = new Map<string, Entry>();
  private readonly core: AbemaRenewalCore & AbemaMyListCore & AbemaAccountCore;
  private readonly myListResponse: ReturnType<typeof abemaMyListResponse>;
  private readonly policy: AbemaRenewalPolicy;
  private readonly admissionConfig: AbemaRenewalAdmissionConfig;
  // The core's renewal admission (#1553; Android's
  // AbemaRenewalReadinessCoordinator and AbemaRenewalRetryLoop): one renewal
  // at a time per sign-in profile, each result remembered for a cooldown,
  // and each instance's foreground retries. Desktop's sign-in profiles are
  // per instance, so the instance is the profile's key, and no route is
  // passed: renewals over one route take turns only on Android (#1483),
  // whose main process holds one route engine per conflict identity. The
  // core knows each renewal by a number and each scope by an opaque id; the
  // renewals and scopes are kept here under them, for as long as it names
  // them.
  private admission: AbemaRenewalAdmissionState | null = null;
  private readonly renewals = new Map<number, Renewal>();
  private readonly scopes: { scope: RenewalScope; id: string }[] = [];
  private nextScope = 0;
  // The core's time limits (Android's): a sign-in, a renewal, a check, one
  // account request and one My List read, and how often a caller waiting for
  // the renewal retry loop's backoff looks again.
  private readonly limits: ReturnType<AbemaRenewalCore['abemaAccountLimits']>;
  private readonly ledger: AbemaRenewalLedger;
  private readonly diagnostic: (tag: DiagnosticTag, fields: DiagnosticField[]) => void;
  // A failed renewal ledger stops automatic renewal for this run of the app,
  // as Android disables its renewal jobs and timer; checks still renew.
  private automatic = true;
  // Whether the accounts are in the foreground (Android's, #1245, #1249):
  // the app's page is shown and no sign-in window covers it.
  private foreground = true;
  private pageShown = true;
  private returns = 0;
  private closing = false;
  constructor(private readonly store: AbemaAccountStorage, private readonly host: AbemaApprovalHost,
    private readonly changed: () => void, renewal: AbemaRenewalDependencies, private readonly clock: AbemaAccountClock = {
      now: () => Date.now(), elapsed: () => performance.now(), setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
    }) {
    this.core = renewal.core; this.policy = renewal.core.abemaRenewalPolicy(); this.admissionConfig = renewal.core.abemaRenewalAdmissionConfig();
    this.limits = renewal.core.abemaAccountLimits();
    this.myListResponse = abemaMyListResponse(renewal.core);
    this.ledger = new AbemaRenewalLedger(renewal.ledger, renewal.core);
    this.diagnostic = renewal.diagnostic ?? (() => {});
  }
  private log(entries: DiagnosticEntries) { try { this.diagnostic('abemaAccount', diagnosticFields(entries)); } catch {} }

  private publish() { try { this.changed(); } catch {} }
  private entry(instanceId: string): Entry {
    if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
    let entry = this.entries.get(instanceId);
    if (entry) { this.entries.delete(instanceId); this.entries.set(instanceId, entry); }
    // Idle entries without a saved account are only a cache: the least
    // recently used one makes room, and is read again when next asked for.
    // One with a saved account keeps its renewal plan.
    if (!entry && this.entries.size >= MAXIMUM_INSTANCES) {
      const idle = [...this.entries].find(([, value]) => value.loaded && !value.busy && !value.forgetting && !value.flow && !value.pending && !value.abort &&
        !value.renewal && !value.record);
      if (!idle) throw new AbemaAccountError('REFUSED');
      this.clock.clearTimeout(idle[1].expiry); this.dropSchedules(idle[1]); idle[1].run++; this.dropList(idle[1]); this.entries.delete(idle[0]);
    }
    if (!entry) {
      entry = { id: instanceId, session: this.core.abemaAccountSessionStart(), progress: 'READING', busy: true, forgetting: false, record: null, loaded: false,
        run: 0, epoch: 0, flow: false, lists: Promise.resolve(), timing: false, jobRunning: false, renewed: [] };
      this.entries.set(instanceId, entry);
      entry.loading = this.load(instanceId, entry);
    }
    return entry;
  }
  private async load(instanceId: string, entry: Entry) {
    const run = entry.run, epoch = entry.epoch;
    try {
      const record = await this.store.read(instanceId);
      if (entry.run !== run || entry.epoch !== epoch) return;
      this.adopt(entry, record); this.step(entry, { kind: 'unvalidated', saved: !!record, foreground: this.foreground });
    } catch { if (entry.run === run && entry.epoch === epoch) { entry.record = null; this.step(entry, { kind: 'storageFailed' }); } }
    finally { if (entry.run === run) { entry.loaded = true; entry.busy = false; entry.progress = 'IDLE'; this.publish(); } }
  }
  // A new record: its validation is the caller's next session event.
  private adopt(entry: Entry, record: StoredAbemaAccount | null) {
    entry.record = record; this.dropList(entry);
    this.clock.clearTimeout(entry.expiry); entry.expiry = undefined;
    if (this.entries.get(entry.id) === entry) this.schedule(entry);
  }
  // A connected account stops being usable at its expiry; the page is told.
  private watchExpiry(entry: Entry) {
    this.clock.clearTimeout(entry.expiry); entry.expiry = undefined;
    const record = entry.record;
    if (!record) return;
    // A long wait is split, so the page is told at the actual expiry even
    // after the computer slept (the core's rule and limit, as Android's).
    const wait = this.core.abemaAccountExpiryWaitMs(record.expiresAtMs, this.clock.now(), this.limits.expiryRecheckMs);
    if (wait !== undefined && wait !== null) entry.expiry = this.clock.setTimeout(() => {
      entry.expiry = undefined; if (record.expiresAtMs > this.clock.now()) this.watchExpiry(entry); else this.publish();
    }, wait);
  }
  // Applies one event to the entry's session (the core's rules); whether
  // the event's grant is usable, accepted or kept.
  private step(entry: Entry, event: AbemaAccountSessionEvent): boolean {
    const step = this.core.abemaAccountSessionStep(entry.session, event);
    entry.session = step.state;
    return step.usable;
  }
  private connected(entry: Entry) { return entry.session.status === 'connected'; }
  // Whether the saved grant may be used now: from its acceptance, not before
  // the latest time it was found usable (a rolled-back clock), until expiry.
  private wallUsable(entry: Entry, record: StoredAbemaAccount, now = this.clock.now()): boolean {
    return this.core.abemaAccountWallUsable(record.acceptedAtMs, record.expiresAtMs, entry.session.lastWallMs, now);
  }
  // A usable grant at this moment, which raises the latest usable time.
  private markUsable(entry: Entry, record: StoredAbemaAccount): boolean {
    const now = this.clock.now();
    return this.wallUsable(entry, record, now) && this.step(entry, { kind: 'used', grant: timesOf(record), nowWallMs: now, admitted: true });
  }
  // Android's session.status(): a connected grant past its expiry, or seen
  // with a rolled-back clock, needs reconnection.
  private settle(entry: Entry): AbemaAccountStatus {
    if (this.connected(entry)) {
      const record = entry.record;
      this.step(entry, { kind: 'observed', grant: record ? timesOf(record) : null, nowWallMs: this.clock.now(), revisionUsable: true });
    }
    return statusOf(entry.session.status);
  }

  status(instanceId: string): AbemaAccountView {
    const entry = this.entry(instanceId), status = this.settle(entry);
    return {
      status, progress: entry.progress, busy: entry.busy || entry.forgetting, connected: status === 'CONNECTED', saved: entry.record !== null,
      expired: entry.record !== null && this.clock.now() >= entry.record.expiresAtMs, canForget: !entry.forgetting, canCancel: entry.flow,
      myList: this.collectionAccess(entry, 'myList'), history: this.collectionAccess(entry, 'history'), canContinue: this.offersFinish(entry), returns: this.returns,
    };
  }

  // Android's session.failed(): a refused new connection keeps a validated,
  // unexpired account; otherwise the failure sets the status.
  private failed(entry: Entry, category: AbemaAccountFailure) {
    this.log([['state', entry.progress], ['outcome', 'FAILED'], ['failure', category]]);
    const record = entry.record;
    this.step(entry, { kind: 'failed', failure: coreFailure(category), grant: record ? timesOf(record) : null, nowWallMs: this.clock.now(),
      admitted: this.connected(entry) });
  }
  // What the entry is doing, for the core's start rule (Android's
  // runAction). Desktop has no device link, and its automatic renewal runs
  // in the hidden browser beside the section rather than through it.
  private activity(entry: Entry): AbemaAccountActivity {
    return { closed: this.closing, foreground: this.foreground, busy: entry.busy, forgetting: entry.forgetting, deviceLink: false,
      signIn: !!entry.pending, signInRenewal: false, renewal: false };
  }
  // Starts an action by the core's rule: nothing starts in the background,
  // while another action or Forget runs; reading and checking also wait for
  // a sign-in; a new sign-in replaces the waiting one, whose window closes
  // and whose grant is dropped.
  private begin(entry: Entry, progress: AbemaAccountProgress, action: AbemaAccountAction): number | undefined {
    const start = this.core.abemaAccountActionStart(this.activity(entry), action);
    if (start.kind === 'refused') return undefined;
    if (start.replacement.endWaiting && entry.pending) this.end(entry, entry.pending);
    entry.busy = true; entry.progress = progress;
    this.publish();
    return ++entry.run;
  }
  // An action ends (the core's rule): still busy, it shows idle; a sign-in
  // already handed to ABEMA's window keeps what it showed.
  private finishRun(entry: Entry, run: number) {
    if (entry.run !== run) return;
    entry.progress = progressOf(this.core.abemaAccountActionEnd(entry.busy, coreProgress(entry.progress)));
    entry.busy = false;
    if (!entry.pending) entry.flow = false;
    this.publish();
  }
  // An attempt ends outside its action (Cancel, its deadline, or its window
  // closing without a grant): idle, as Android publishes it.
  private idle(entry: Entry, run: number) {
    if (entry.run !== run) return;
    entry.busy = false; entry.progress = 'IDLE';
    if (!entry.pending) entry.flow = false;
    this.publish();
  }

  private async request(instanceId: string, entry: Entry, run: number, url: string, bearer: string, limit: number, phase: 'PROFILE' | 'EMAIL') {
    if (entry.run !== run) throw new AbemaAccountError('CANCELLED');
    const abort = entry.abort = new AbortController();
    const timer = this.clock.setTimeout(() => abort.abort(), Math.max(0, Math.min(this.limits.requestMs, limit - this.clock.now())));
    try {
      const reply = await this.host.request(instanceId, url, bearer, abort.signal);
      this.log([['phase', phase], ['http', reply.status]]);
      if (entry.run !== run) throw new AbemaAccountError('CANCELLED');
      if (abort.signal.aborted) throw new AbemaAccountError('TIME_LIMIT_REACHED');
      return reply;
    } catch (error) {
      if (error instanceof AbemaAccountError) throw error;
      throw new AbemaAccountError(entry.run !== run ? 'CANCELLED' : abort.signal.aborted ? 'TIME_LIMIT_REACHED' : 'TEMPORARY');
    } finally { this.clock.clearTimeout(timer); if (entry.abort === abort) entry.abort = undefined; }
  }

  // Validates the saved account (Android's validateSaved): the profile must
  // name the same user and the email must be registered. `initial` is the
  // check made when the account section opens (Reading…); otherwise Checking….
  async check(instanceId: string, initial = false): Promise<boolean> {
    const entry = this.entry(instanceId);
    // Once the saved account is read, the action is admitted (or refused) and
    // its progress published before this returns to the page, as Android's
    // runAction publishes it synchronously.
    if (!entry.loaded) await entry.loading;
    const run = this.begin(entry, initial ? 'READING' : 'CHECKING', initial ? 'load' : 'check');
    if (run === undefined) return false;
    const epoch = entry.epoch;
    try {
      // Android's readiness before the account section opens: an expired
      // saved grant is renewed first (Renewing the remembered ABEMA
      // account…), joining any renewal in flight; whatever its result, the
      // check then runs. Check connection does not renew, as on Android: an
      // expired grant needs reconnection (#1245).
      const record = entry.record;
      if (initial && record && this.clock.now() >= record.expiresAtMs) {
        await this.ready(entry, 0, this.clock.now() + this.limits.renewalMs, () => entry.run === run && entry.epoch === epoch, () => {
          if (entry.run === run && entry.progress !== 'RENEWING') { entry.progress = 'RENEWING'; this.publish(); }
        });
        if (entry.run !== run || entry.epoch !== epoch) throw new AbemaAccountError('CANCELLED');
        if (entry.progress === 'RENEWING') { entry.progress = initial ? 'READING' : 'CHECKING'; this.publish(); }
      }
    } catch (error) {
      if (entry.run === run) this.failed(entry, error instanceof AbemaAccountError ? error.category : 'TEMPORARY');
      this.finishRun(entry, run);
      return false;
    }
    const began = this.clock.now(), deadline = began + this.limits.checkMs;
    const checkTime = () => { const now = this.clock.now(); if (now < began || now >= deadline) throw new AbemaAccountError('TIME_LIMIT_REACHED'); };
    this.dropList(entry);
    // The account is unverified until checked: the saved account's base
    // status shows at once, as Android's.
    this.step(entry, { kind: 'unvalidated', saved: !!entry.record, foreground: this.foreground });
    try {
      const record = await this.store.read(instanceId);
      if (entry.run !== run || entry.epoch !== epoch) throw new AbemaAccountError('CANCELLED');
      this.adopt(entry, record); this.step(entry, { kind: 'unvalidated', saved: !!record, foreground: this.foreground });
      checkTime();
      if (!record) return true;
      // Not usable as the check begins, the account needs reconnection. Once
      // it is under way, an expired grant does too; a clock set back since
      // ends the check as cancelled, the account kept to be checked again
      // (Android's).
      const grantCurrent = (begun = true) => {
        checkTime();
        if (begun && this.clock.now() >= record.expiresAtMs) throw new AbemaAccountError('EXPIRED');
        if (!this.markUsable(entry, record)) throw new AbemaAccountError(begun ? 'CANCELLED' : 'EXPIRED');
        if (entry.run !== run || entry.record !== record) throw new AbemaAccountError('CANCELLED');
      };
      let decoded: AbemaAccountGrant | undefined;
      try { decoded = decodedAbemaGrant(this.core, record.bearer, record.userId, this.clock.now()); } catch {}
      if (!decoded || decoded.expiresAtMs !== record.expiresAtMs) throw new AbemaAccountError('EXPIRED');
      if (entry.progress !== 'CHECKING') { entry.progress = 'CHECKING'; this.publish(); }
      grantCurrent(false);
      const profile = abemaProfileResult(this.core, ...this.reply(await this.request(instanceId, entry, run, abemaProfileUrl(this.core, record.userId), record.bearer, deadline, 'PROFILE')));
      grantCurrent();
      requireVerified(this.core, abemaProfileCheck(this.core, profile, record.userId));
      const email = abemaEmailResult(this.core, ...this.reply(await this.request(instanceId, entry, run, abemaEmailUrl(this.core, record.userId), record.bearer, deadline, 'EMAIL')));
      grantCurrent();
      requireVerified(this.core, abemaEmailCheck(this.core, email));
      this.step(entry, { kind: 'validated' }); this.watchExpiry(entry); this.proveMyList(instanceId, entry);
      return true;
    } catch (error) {
      if (entry.run === run) this.failed(entry, error instanceof AbemaAccountError ? error.category : 'TEMPORARY');
      return false;
    } finally { this.finishRun(entry, run); }
  }
  private reply(reply: AbemaApprovalReply): [number, string | undefined] {
    return [reply.status, reply.status === 200 ? reply.body : undefined];
  }

  // Android's foreground readiness (AndroidAbemaRenewalReadiness.reserve)
  // and its retry loop. Within `leadMs` of natural expiry the saved grant is
  // renewed, joining any renewal in flight; before it the answer is READY at
  // once, even while an early renewal runs. The core's retry loop relaunches
  // a temporary failure, or a cancellation the caller did not ask for, after
  // 2, 5 and 15 seconds, within 90 seconds of the failure and while at least
  // 20 seconds of the caller's deadline remain. `renewing` runs once a
  // renewal is in flight or waiting.
  private async ready(entry: Entry, leadMs: number, deadline: number, current: () => boolean, renewing: () => void): Promise<AbemaReadiness> {
    for (;;) {
      if (!current()) return 'CANCELLED';
      const admission = this.admit(entry, leadMs, deadline, true);
      if (admission.kind === 'result') return admission.result;
      renewing();
      if (admission.kind === 'wait') { await new Promise<void>(resolve => { this.clock.setTimeout(resolve, this.limits.renewalPollMs); }); continue; }
      const renewal = admission.kind === 'join' ? admission.renewal : this.launch(entry, deadline, admission.work, admission.relaunch ? 'relaunch' : 'ordinary');
      const result = await renewal.promise;
      if (result === 'SUCCESS' || !current()) return result;
      // A failure the loop does not retry is final.
      if (!this.admission?.retries.find(retry => retry.instance === entry.id)?.state.reason) return result;
    }
  }

  // Android's renewal admission, the core's (#1553): its coordinator, retry
  // loop and owned admission in one state. One renewal per saved grant and
  // route, which every caller joins; a changed grant or route supersedes it,
  // and one renewal at a time holds the instance's sign-in profile. A recent
  // result for the same grant is replayed instead of starting again (a
  // temporary failure for 10 seconds, unless the retry loop relaunches it;
  // others for a minute). The facts are decided in Android's order: nothing
  // saved answers READY, a saved grant whose token no longer decodes to its
  // saved expiry FAILURE, one before its renewal lead READY; then the retry
  // loop (with `retry`), then the memo. A sign-in in progress holds the
  // browser, so no renewal starts. A `probe` launches nothing: it answers
  // whether a renewal would start. Desktop has no tentative publication to
  // observe, and no poisoned instance: its hidden browser has closed when it
  // answers.
  private admit(entry: Entry, leadMs: number, deadline: number, retry: boolean, probe = false): Admission {
    const record = entry.record, route = this.host.route(), now = this.clock.now();
    const existing = entry.renewal;
    if (existing && !existing.ended && !(sameRecord(existing.record, record) && existing.route === route && existing.epoch === entry.epoch))
      this.endRenewal(entry);
    const present = !!record && !entry.forgetting && entry.loaded;
    // A previously accepted record whose token still decodes to its saved expiry.
    let consistent = false;
    if (present) {
      try { consistent = now >= record.acceptedAtMs && decodedAbemaGrant(this.core, record.bearer, record.userId, record.acceptedAtMs).expiresAtMs === record.expiresAtMs; } catch {}
    }
    const elapsed = this.elapsed(), original = elapsed + Math.max(0, Math.min(deadline - now, Number.MAX_SAFE_INTEGER - elapsed));
    const answer = this.admissionApply({ kind: 'reserve', instance: entry.id, profile: entry.id, route: null,
      scope: record ? this.scopeId({ record, route, epoch: entry.epoch }) : '',
      facts: { poisoned: false, ownerCurrent: true, recordCurrent: true, recordPresent: present, recordConsistent: consistent,
        leadReached: present && this.core.abemaRenewalLeadReached(record.expiresAtMs, now, leadMs), snapshotMatches: true },
      claimed: [], target: [], foreground: leadMs === 0, retry, probe, nowMs: elapsed, deadlineMs: original });
    switch (answer.kind) {
      case 'launch': {
        const work = answer.work, relaunch = !!answer.relaunch;
        if (probe) return { kind: 'launch', relaunch, work };
        // Refused before it is claimed, no renewal failed.
        if (entry.pending) { this.admissionApply({ kind: 'cancelUnclaimed', work }); return { kind: 'result', result: 'TEMPORARY_FAILURE' }; }
        const claimed = this.admissionApply({ kind: 'claim', work, nowMs: this.elapsed() });
        if (claimed.kind !== 'holds' || !claimed.value) {
          this.admissionApply({ kind: 'finish', work, result: 'failure', cleanupConfirmed: true, nowMs: this.elapsed() });
          return { kind: 'result', result: 'FAILURE' };
        }
        return { kind: 'launch', relaunch, work };
      }
      // The scope's renewal in flight is joined; otherwise the caller waits.
      case 'wait': {
        const renewal = answer.join === null || answer.join === undefined ? undefined : this.renewals.get(answer.join);
        return renewal && !renewal.ended ? { kind: 'join', renewal } : { kind: 'wait' };
      }
      // A remembered or refused result of existing work.
      case 'observed': return answer.status === 'wait' ? { kind: 'wait' } : { kind: 'result', result: readinessResults[answer.status] ?? 'FAILURE', observed: true };
      case 'ready': return { kind: 'result', result: 'READY' };
      case 'noWork': return { kind: 'result', result: readinessResults[answer.status] ?? 'FAILURE' };
      default: return { kind: 'result', result: 'FAILURE' };
    }
  }
  // The opaque id the core knows a scope by, while its works or retries name it.
  private scopeId(scope: RenewalScope): string {
    const known = this.scopes.find(found => sameScope(found.scope, scope));
    if (known) return known.id;
    const id = String(++this.nextScope);
    this.scopes.push({ scope, id });
    return id;
  }
  // Applies one event to the core's renewal admission, forgetting the
  // renewals and scopes it no longer names.
  private admissionApply(event: AbemaRenewalAdmissionEvent): AbemaRenewalAdmissionAnswer {
    const applied = this.core.abemaRenewalAdmissionApply(this.admissionConfig, this.admission, [event]);
    this.admission = applied.state;
    const kept = new Set(applied.state.works.map(found => found.work));
    for (const work of [...this.renewals.keys()]) if (!kept.has(work)) this.renewals.delete(work);
    const named = new Set([...applied.state.works.map(found => found.scope), ...applied.state.retries.map(found => found.scope)]);
    for (let index = this.scopes.length - 1; index >= 0; index--) if (!named.has(this.scopes[index].id)) this.scopes.splice(index, 1);
    return applied.answers[0];
  }
  private elapsed(): number { return Math.max(0, Math.floor(this.clock.elapsed?.() ?? this.clock.now())); }
  // Starts the renewal. A relaunch continues the retry loop; an ordinary
  // readiness launch starts a fresh loop for its own result; a job's launch
  // leaves it. As on Android, every result is the loop's receipt before the
  // memo publishes it, and one its owner cancelled is then retired.
  private launch(entry: Entry, deadline: number, work: number, loop?: 'relaunch' | 'ordinary'): Renewal {
    const record = entry.record!, route = this.host.route(), now = this.clock.now(), scope = { record, route, epoch: entry.epoch };
    const renewal: Renewal = { work, record, route, epoch: entry.epoch, abort: new AbortController(), ended: false, expired: false, transport: false,
      promise: Promise.resolve('CANCELLED') };
    entry.renewal = renewal;
    if (this.admission?.works.some(found => found.work === work)) this.renewals.set(work, renewal);
    if (loop) this.admissionApply({ kind: 'started', instance: entry.id, scope: this.scopeId(scope), relaunch: loop === 'relaunch' });
    renewal.promise = this.runRenewal(entry, renewal, Math.min(now + this.limits.renewalMs, deadline)).then(result => {
      renewal.ended = true; this.log([['phase', 'RENEWAL'], ['outcome', result]]);
      if (entry.renewal === renewal) entry.renewal = undefined;
      const ownerCancelled = renewal.abort.signal.aborted && !renewal.expired, success = result === 'SUCCESS', nowMs = this.elapsed();
      // The hidden browser has closed when it answers, so cleanup is confirmed.
      const outcome: AbemaRenewalOutcome = { result: coreResults[result], cleanupConfirmed: true };
      this.admissionApply({ kind: 'completed', instance: entry.id, scope: this.scopeId(scope), nowMs, success,
        reason: success ? null : this.core.abemaRenewalRetryReason(outcome, ownerCancelled, false, false) });
      // The memo remembers its result (a cancellation as a temporary
      // failure); one its owner cancelled did not fail and is retired.
      this.admissionApply({ kind: 'finish', work, result: readinessOf(this.core, result), cleanupConfirmed: outcome.cleanupConfirmed, nowMs });
      if (this.core.abemaRenewalRetired(outcome.result, outcome.cleanupConfirmed, ownerCancelled)) this.admissionApply({ kind: 'retireCancelled', work });
      this.publish();
      return result;
    });
    return renewal;
  }
  // Cancels the renewal in flight, if any; it adopts nothing afterwards.
  private endRenewal(entry: Entry) {
    const renewal = entry.renewal;
    if (!renewal) return;
    entry.renewal = undefined;
    renewal.abort.abort();
  }

  // The operation: the hidden browser's candidate must decode, name an
  // identity the profile confirms with a registered email over ABEMA's route,
  // belong to the saved account (a different registered account needs the
  // user to choose it) and expire later; then it replaces the saved grant
  // atomically, unless the grant, route or epoch changed first.
  private async runRenewal(entry: Entry, renewal: Renewal, deadline: number): Promise<AbemaRenewalResult> {
    const { record, route, abort, epoch } = renewal, instanceId = entry.id;
    const current = () => !renewal.ended && !abort.signal.aborted && entry.renewal === renewal && entry.epoch === epoch && !entry.forgetting &&
      !entry.pending && sameRecord(entry.record, record) && this.host.route() === route && this.clock.now() < deadline;
    const timer = this.clock.setTimeout(() => { renewal.expired = true; abort.abort(); }, Math.max(0, deadline - this.clock.now()));
    const stopped = (): AbemaRenewalResult => renewal.expired || this.clock.now() >= deadline ? 'TEMPORARY_FAILURE' : 'CANCELLED';
    // The core's outcome for each candidate step (Android's renewal operation).
    const verdict = (step: AbemaRenewalCandidateStep): AbemaRenewalResult | undefined => {
      const result = this.core.abemaRenewalCandidateVerdict(step);
      return result === null || result === undefined ? undefined : renewalResults[result];
    };
    try {
      // The host may answer at once; the operation's state is set before it runs.
      await Promise.resolve();
      if (!current()) return stopped();
      let grant: AbemaAccountGrant | undefined;
      try { grant = await this.host.renew({ instanceId, current }, abort.signal); } catch { grant = undefined; }
      if (!current()) return stopped();
      if (!grant) return verdict({ kind: 'delivered', present: false }) ?? 'TEMPORARY_FAILURE';
      const decoded = verdict({ kind: 'decoded', consistent:
        decodedAbemaGrant(this.core, grant.bearer, grant.userId, this.clock.now()).expiresAtMs === grant.expiresAtMs });
      if (decoded) return decoded;
      const candidate = grant;
      const eligible = () => current() && this.clock.now() < candidate.expiresAtMs;
      const ask = async (url: string) => {
        if (!eligible()) throw new AbemaAccountError('CANCELLED');
        const reply = await this.renewalRequest(instanceId, url, candidate.bearer, abort.signal, deadline, () => { renewal.transport = true; });
        if (!eligible()) throw new AbemaAccountError('CANCELLED');
        return this.reply(reply);
      };
      const profile = abemaProfileResult(this.core, ...await ask(abemaProfileUrl(this.core, candidate.userId)));
      const refusedProfile = verdict({ kind: 'profile', check: abemaProfileCheck(this.core, profile, candidate.userId) });
      if (refusedProfile) return refusedProfile;
      const email = abemaEmailResult(this.core, ...await ask(abemaEmailUrl(this.core, candidate.userId)));
      const refusedEmail = verdict({ kind: 'email', check: abemaEmailCheck(this.core, email) });
      if (refusedEmail) return refusedEmail;
      const sameUser = candidate.userId === record.userId, stillEligible = eligible();
      const adoption = verdict({ kind: 'adoption', sameUser, eligible: stillEligible,
        extends: sameUser && stillEligible && candidate.expiresAtMs > record.expiresAtMs });
      if (adoption) return adoption;
      const stored = await this.store.replace(instanceId, candidate, this.clock.now(), eligible);
      if (entry.epoch === epoch && sameRecord(entry.record, record)) this.adoptRenewed(entry, stored);
      return 'SUCCESS';
    } catch (error) {
      // A storage failure stands; otherwise one no longer current stopped.
      const result = verdict({ kind: 'failed', failure: coreFailure(error instanceof AbemaAccountError ? error.category : 'TEMPORARY') }) ?? 'TEMPORARY_FAILURE';
      return result === 'STORAGE_FAILURE' || current() ? result : stopped();
    } finally { this.clock.clearTimeout(timer); }
  }
  // One account request for a renewal: its own 15-second limit within the
  // renewal's. `transportFailed` runs when the request fails before ABEMA answers.
  private async renewalRequest(instanceId: string, url: string, bearer: string, signal: AbortSignal, deadline: number,
    transportFailed: () => void): Promise<AbemaApprovalReply> {
    const abort = new AbortController(), stop = () => abort.abort();
    if (signal.aborted) throw new AbemaAccountError('CANCELLED');
    signal.addEventListener('abort', stop, { once: true });
    const timer = this.clock.setTimeout(stop, Math.max(0, Math.min(this.limits.requestMs, deadline - this.clock.now())));
    try {
      const reply = await this.host.request(instanceId, url, bearer, abort.signal);
      this.log([['phase', 'RENEWAL_CHECK'], ['http', reply.status]]);
      if (abort.signal.aborted) throw new AbemaAccountError('CANCELLED');
      return reply;
    } catch (error) {
      if (error instanceof AbemaAccountError && error.category !== 'CANCELLED') throw error;
      if (!abort.signal.aborted && !(error instanceof AbemaAccountError)) transportFailed();
      throw new AbemaAccountError(abort.signal.aborted ? 'CANCELLED' : 'TEMPORARY');
    } finally { this.clock.clearTimeout(timer); signal.removeEventListener('abort', stop); }
  }
  // The direct same-account successor, whose profile and email the renewal
  // verified over the current route: the account stays connected and My
  // List's and History's access follows the new expiry (Android keeps the leases).
  private adoptRenewed(entry: Entry, stored: StoredAbemaAccount) {
    const previous = entry.record, lists = [entry.list, entry.history], route = this.host.route();
    entry.record = stored;
    if (previous) entry.renewed = [...entry.renewed, { from: previous, to: stored }].slice(-RENEWALS_KEPT);
    // Usable now, it is connected; otherwise it needs reconnection.
    if (this.step(entry, { kind: 'used', grant: timesOf(stored), nowWallMs: this.clock.now(), admitted: true })) this.step(entry, { kind: 'validated' });
    if (lists.every(list => list && sameRecord(list.record, previous) && list.route === route)) for (const list of lists) list!.record = stored;
    // A check in progress proves the collections itself once it has validated.
    else if (!entry.busy) this.proveMyList(entry.id, entry);
    this.watchExpiry(entry); this.schedule(entry);
    this.publish();
  }

  // A saved grant's automatic renewal, as Android's pre-expiry timer and
  // renewal job, both in this process while the app runs.
  private schedule(entry: Entry) {
    this.reconcileTimer(entry);
    void this.reconcileJob(entry);
  }
  private dropSchedules(entry: Entry) {
    if (entry.timer) { this.clock.clearTimeout(entry.timer.handle); entry.timer = undefined; }
    this.clock.clearTimeout(entry.job); entry.job = undefined;
  }
  // The renewal ledger failed: automatic renewal stops for this run of the app.
  private disable() {
    this.automatic = false;
    for (const entry of this.entries.values()) this.dropSchedules(entry);
  }
  // An attempt waits without being spent while ABEMA's sign-in holds the
  // browser, Forget runs or ABEMA's traffic has no route yet.
  private held(entry: Entry) { return !entry.loaded || !!entry.pending || entry.forgetting || !this.host.routeAssigned(); }

  // Android's AbemaRenewalTimer: each grant generation gets one attempt
  // through the readiness path at its plan's first due time, tried again 30
  // seconds and 2 minutes after one that ended without a result. A held
  // attempt looks again after 30 seconds.
  private reconcileTimer(entry: Entry) {
    const record = entry.record, slot = entry.timer;
    const generation = this.automatic && record && record.expiresAtMs > record.acceptedAtMs ? generationOf(record) : undefined;
    if (slot && generation && sameGeneration(slot.generation, generation)) return;
    if (slot) { this.clock.clearTimeout(slot.handle); entry.timer = undefined; }
    if (!generation) return;
    const next: TimerSlot = { generation, fired: false, retries: 0 };
    entry.timer = next;
    this.armTimer(entry, next);
  }
  // A waiting timer looks at the clock again at least every 5 minutes.
  private armTimer(entry: Entry, slot: TimerSlot, wait?: number) {
    this.clock.clearTimeout(slot.handle);
    const remaining = wait ?? this.core.abemaRenewalDueWallMs(slot.generation) - this.clock.now();
    const delay = this.core.abemaRenewalTimerWaitMs(remaining, this.policy.timer.maximumWaitMs) ?? 0;
    slot.handle = this.clock.setTimeout(() => { slot.handle = undefined; this.timerDue(entry, slot); }, delay);
  }
  private timerDue(entry: Entry, slot: TimerSlot) {
    if (entry.timer !== slot || slot.fired || !this.automatic || this.entries.get(entry.id) !== entry) return;
    const now = this.clock.now();
    if (now < this.core.abemaRenewalDueWallMs(slot.generation)) { this.armTimer(entry, slot); return; }
    // An earlier window's attempt still running holds it too.
    if (entry.timing || this.held(entry)) { this.armTimer(entry, slot, this.policy.timer.manualRecheckMs); return; }
    slot.fired = true; entry.timing = true;
    const generation = slot.generation;
    const current = () => this.automatic && this.entries.get(entry.id) === entry && !!entry.timer && sameGeneration(entry.timer.generation, generation);
    void this.ready(entry, this.policy.leadMs, now + this.limits.renewalMs, current, () => {}).then(result => {
      entry.timing = false;
      // Only the same window retries; a replaced one has its own schedule.
      if (entry.timer !== slot || slot.retries >= this.policy.timer.retryMs.length ||
        !this.core.abemaRenewalTimerRetries(timerResult(this.core, result, current()))) return;
      slot.fired = false;
      this.armTimer(entry, slot, this.policy.timer.retryMs[slot.retries++]);
    }, () => { entry.timing = false; });
  }

  // Android's renewal job (AbemaRenewalJobRun) and its ledger: the saved
  // grant's plan runs at its due time, joining a renewal in flight or
  // starting one without the readiness retries, and the core settles what its
  // result means. An early attempt that did not renew moves to the next early
  // time, then natural expiry; at or after expiry a retry-safe failure is
  // tried again 2 and then 10 minutes later, up to three attempts. The plan
  // is kept across runs of the app. A held job looks again after 30 seconds
  // without spending an attempt.
  private async reconcileJob(entry: Entry) {
    const record = entry.record;
    try { await this.ledger.reconcile(entry.id, record && record.expiresAtMs > record.acceptedAtMs ? generationOf(record) : null); }
    catch { this.disable(); return; }
    this.armJob(entry);
  }
  private armJob(entry: Entry) {
    this.clock.clearTimeout(entry.job); entry.job = undefined;
    if (!this.automatic || entry.jobRunning || this.entries.get(entry.id) !== entry) return;
    const plan = this.ledger.plan(entry.id);
    if (plan && renewalPlanPending(plan)) this.waitJob(entry, plan.dueWallMs - this.clock.now());
  }
  private waitJob(entry: Entry, remaining: number) {
    const delay = this.core.abemaRenewalTimerWaitMs(remaining, this.policy.timer.maximumWaitMs) ?? 0;
    entry.job = this.clock.setTimeout(() => { entry.job = undefined; void this.runJob(entry); }, delay);
  }
  private async runJob(entry: Entry) {
    if (!this.automatic || entry.jobRunning || this.entries.get(entry.id) !== entry) return;
    const plan = this.ledger.plan(entry.id), record = entry.record, now = this.clock.now();
    if (!plan || !renewalPlanPending(plan)) return;
    if (now < plan.dueWallMs) { this.armJob(entry); return; }
    if (this.held(entry)) { this.waitJob(entry, this.policy.timer.manualRecheckMs); return; }
    // A changed or removed grant gets its own plan.
    if (!record || !sameGeneration(generationOf(record), plan.generation)) { void this.reconcileJob(entry); return; }
    entry.jobRunning = true;
    const epoch = entry.epoch, route = this.host.route(), deadline = now + this.limits.renewalMs;
    const current = () => this.automatic && this.entries.get(entry.id) === entry && entry.epoch === epoch && sameRecord(entry.record, record) &&
      this.host.route() === route;
    try {
      const admission = this.admit(entry, this.policy.leadMs, deadline, false, true);
      if (admission.kind === 'result') {
        // Not due after all (or nothing saved); a refusal, or another
        // renewal's remembered result, defers the plan (Android's job).
        if (admission.result !== 'READY' || admission.observed)
          await this.ledger.defer(entry.id, !admission.observed && admission.result === 'STORAGE_FAILURE' ? 'deferredStorage' : 'deferredFailure');
        return;
      }
      // An observer never cancels foreign work. Only a renewal in flight for
      // this exact scope is joined and counts as this job's attempt; other
      // work holding the sign-in profile defers the plan (Android's job).
      let joined: Renewal | undefined;
      if (admission.kind !== 'launch') {
        const scope = this.scopeId({ record, route, epoch });
        const evidence = this.admissionApply({ kind: 'scopeEvidence', instance: entry.id, scope });
        joined = admission.kind === 'join' && evidence.kind === 'evidence' && evidence.evidence.completion === 'pending' ? admission.renewal : undefined;
        if (!joined) { await this.ledger.defer(entry.id, 'deferredFailure'); return; }
      }
      // The attempt is recorded before it starts.
      const attempt = await this.ledger.consume(entry.id, plan.generation, this.clock.now());
      if (!attempt) return;
      const started: Admission | undefined = joined ? { kind: 'join', renewal: joined } :
        current() && !this.held(entry) ? this.admit(entry, this.policy.leadMs, deadline, false) : undefined;
      let outcome: AbemaRenewalOutcome = { result: 'cancelled', cleanupConfirmed: true }, transport = false, observed = true;
      if (started?.kind === 'launch') {
        const renewal = this.launch(entry, deadline, started.work), result = await renewal.promise;
        outcome = { result: coreResults[result], cleanupConfirmed: true }; transport = renewal.transport;
      } else if (started?.kind === 'join') {
        // Another caller's renewal (Android's job runs on its own network and
        // is not answered by its replay) counts as this attempt; the result
        // it published is adopted, an unconfirmed cleanup included.
        const renewal = started.renewal;
        await renewal.promise;
        const published = this.admissionApply({ kind: 'evidence', instance: entry.id, matching: [renewal.work] });
        const adopted = this.core.abemaJoinedRenewalOutcome(published.kind === 'evidence' ? published.evidence.completion : null);
        if (adopted) { outcome = adopted.outcome; transport = adopted.diagnostic && renewal.transport; }
      } else observed = false;
      // Anything else that changed while the attempt was recorded stops it.
      const verdict = this.core.abemaRenewalVerdict(outcome, observed && current(), transport);
      await this.ledger.settle(entry.id, attempt, verdict.disposition, this.clock.now(), verdict.retrySafe);
    } catch { this.disable(); }
    finally {
      entry.jobRunning = false;
      this.armJob(entry);
    }
  }


  // At startup, every saved account's renewal plan, as Android reconciles its
  // timer and jobs with the saved grants. A plan whose instance has no saved
  // account is removed.
  async start(instanceIds: readonly string[]): Promise<void> {
    const saved = instanceIds.filter(validAbemaInstanceId).slice(0, MAXIMUM_INSTANCES);
    for (const instanceId of saved) {
      try { await this.entry(instanceId).loading; } catch {}
    }
    try {
      for (const instanceId of await this.ledger.instances())
        if (!saved.includes(instanceId) && !this.entries.get(instanceId)?.record) await this.ledger.reconcile(instanceId, null);
    } catch { this.disable(); }
  }

  // Opens ABEMA's account page in the sign-in window (Connect by email, or
  // Open account once connected). Sign in again first clears that window's
  // browser storage, so ABEMA asks for a sign-in.
  async connect(instanceId: string, fresh = false): Promise<boolean> {
    const entry = this.entry(instanceId);
    if (!entry.loaded) await entry.loading;
    const run = this.begin(entry, 'PREPARING', 'signIn');
    if (run === undefined) return false;
    // A sign-in holds the browser: an automatic renewal in flight ends.
    this.endRenewal(entry);
    entry.flow = true; this.publish();
    const now = this.clock.now();
    const pending: Pending = { nonce: randomBytes(16).toString('hex'), deadline: now + this.limits.signInMs, ended: false, route: this.host.route() };
    const current = () => entry.run === run && entry.pending === pending && !pending.ended && this.clock.now() < pending.deadline &&
      this.host.route() === pending.route;
    try {
      entry.pending = pending;
      pending.timer = this.clock.setTimeout(() => this.expire(instanceId, entry, pending), Math.max(0, pending.deadline - this.clock.now()));
      const window = await this.host.open({
        instanceId,
        current,
        candidate: grant => { if (current()) pending.candidate = grant; },
        closed: () => { if (entry.pending === pending && !pending.ended) this.returned(instanceId, entry, pending); },
        refused: () => {
          if (entry.pending !== pending || pending.ended) return;
          pending.window = undefined;
          const moved = this.host.route() !== pending.route;
          this.stop(entry);
          // A replaced route cancels the sign-in, as a changed route owner does on Android.
          if (moved) { this.failed(entry, 'CANCELLED'); this.publish(); }
          this.applyForeground();
        },
      }, fresh);
      if (!window) throw new AbemaAccountError('TEMPORARY');
      if (!current()) { window.close(); throw new AbemaAccountError('CANCELLED'); }
      // Handed to ABEMA's window: the action stops being busy and shows
      // Waiting for approval; the window covers the app, so the accounts go to
      // the background, as Android's sign-in browser takes the app there (#1249).
      pending.window = window;
      entry.busy = false; entry.progress = 'WAITING_APPROVAL'; this.publish();
      this.applyForeground();
      return true;
    } catch (error) {
      if (entry.run === run) {
        this.end(entry, pending);
        this.failed(entry, error instanceof AbemaAccountError ? error.category : 'TEMPORARY');
      }
      return false;
    } finally { this.finishRun(entry, run); this.applyForeground(); }
  }

  // Ends an attempt: its window closes (without counting as a return) and
  // any captured grant is dropped. One that saved nothing is noted with the
  // core's event=ENDED_UNSAVED, as on the iPhone and Android (#1937).
  private end(entry: Entry, pending: Pending) {
    if (pending.ended) return;
    pending.ended = true; pending.candidate = undefined;
    if (!pending.stored) { try { this.diagnostic('abemaAccount', this.core.abemaSignInEndedUnsavedFields()); } catch {} }
    this.clock.clearTimeout(pending.timer);
    if (entry.pending === pending) entry.pending = undefined;
    try { pending.window?.close(); } catch {}
  }
  private expire(instanceId: string, entry: Entry, pending: Pending) {
    if (entry.pending !== pending || pending.ended) return;
    const run = ++entry.run;
    entry.abort?.abort();
    this.end(entry, pending);
    this.failed(entry, 'EXPIRED');
    this.idle(entry, run);
    this.applyForeground();
  }

  // The window closed (the core's abema_sign_in_return, #1249). With a
  // captured grant, it is verified over the route and saved in the
  // foreground (Android's finishEmailConnection); without one, the attempt
  // ends at once with the status unchanged. Either way the accounts come
  // back to the foreground unless the page is hidden.
  private returned(instanceId: string, entry: Entry, pending: Pending) {
    pending.window = undefined;
    const usable = !!pending.candidate && this.clock.now() < pending.deadline && !entry.busy;
    if (this.core.abemaSignInReturn(usable, false) !== 'verify') {
      const run = ++entry.run;
      this.end(entry, pending);
      if (this.clock.now() >= pending.deadline) this.failed(entry, 'EXPIRED');
      else if (this.host.route() !== pending.route) this.failed(entry, 'CANCELLED');
      this.idle(entry, run);
    } else pending.returned = true;
    this.applyForeground();
  }
  private async verify(instanceId: string, entry: Entry, pending: Pending) {
    const grant = pending.candidate;
    if (!grant || this.clock.now() >= pending.deadline) {
      const run = ++entry.run;
      this.end(entry, pending);
      if (this.clock.now() >= pending.deadline) this.failed(entry, 'EXPIRED');
      this.idle(entry, run);
      return;
    }
    // Refused (another action or Forget runs, or the background), the grant
    // waits for Finish connection.
    if (this.core.abemaAccountActionStart(this.activity(entry), 'finishSignIn').kind === 'refused') return;
    pending.candidate = undefined; pending.returned = false; pending.verifying = grant;
    const run = ++entry.run, epoch = entry.epoch;
    entry.busy = true; entry.progress = 'CHECKING'; this.publish();
    try {
      const began = this.clock.now();
      if (decodedAbemaGrant(this.core, grant.bearer, grant.userId, began).expiresAtMs !== grant.expiresAtMs) throw new AbemaAccountError('REFUSED');
      const grantCurrent = () => {
        const now = this.clock.now();
        if (now >= pending.deadline) throw new AbemaAccountError('EXPIRED');
        if (now < began || now >= grant.expiresAtMs) throw new AbemaAccountError('EXPIRED');
        if (entry.run !== run || entry.pending !== pending || pending.ended || this.host.route() !== pending.route) throw new AbemaAccountError('CANCELLED');
      };
      grantCurrent();
      // A new sign-in refuses an inconclusive answer too (Android's).
      const profile = abemaProfileResult(this.core, ...this.reply(await this.request(instanceId, entry, run, abemaProfileUrl(this.core, grant.userId), grant.bearer, pending.deadline, 'PROFILE')));
      grantCurrent();
      requireVerified(this.core, abemaProfileCheck(this.core, profile, grant.userId), false);
      const email = abemaEmailResult(this.core, ...this.reply(await this.request(instanceId, entry, run, abemaEmailUrl(this.core, grant.userId), grant.bearer, pending.deadline, 'EMAIL')));
      grantCurrent();
      requireVerified(this.core, abemaEmailCheck(this.core, email), false);
      grantCurrent();
      // A clock set back before the latest time the saved account was found
      // usable saves nothing (Android's replacement).
      const saving = this.clock.now();
      if (!this.core.abemaAccountWallUsable(saving, grant.expiresAtMs, entry.session.lastWallMs, saving)) throw new AbemaAccountError('STORAGE_FAILED');
      const prior = entry.record, priorValidated = entry.session.validated;
      // Cancel, Forget, expiry or a route change before the file is replaced saves nothing.
      const stored = await this.store.replace(instanceId, grant, saving, () => {
        try { grantCurrent(); return entry.epoch === epoch; } catch { return false; }
      });
      // Saved: Forget since then keeps nothing (its deletion follows).
      if (entry.epoch !== epoch) return;
      // The core accepts it only for this verification, in the foreground and
      // usable now (Android's acceptReplacement); it is then connected.
      const now = this.clock.now();
      const admitted = entry.run === run && this.foreground && entry.pending === pending && !pending.ended && this.host.route() === pending.route;
      if (this.step(entry, { kind: 'replaced', grant: timesOf(stored), nowWallMs: now, admitted })) {
        pending.stored = true;
        this.adopt(entry, stored); this.watchExpiry(entry); this.proveMyList(instanceId, entry);
        return;
      }
      // Refused (Cancel or the background interrupted it, or the clock was
      // set back): the earlier account is put back, connected again if it
      // was validated and nothing else changed meanwhile.
      const restored = await this.store.rollback(instanceId, stored);
      if (prior && restored && sameRecord(restored, prior) && entry.run === run && this.foreground && entry.epoch === epoch && entry.record === prior) {
        const at = this.clock.now();
        let consistent = false;
        try { consistent = decodedAbemaGrant(this.core, prior.bearer, prior.userId, at).expiresAtMs === prior.expiresAtMs; } catch {}
        this.step(entry, { kind: 'adopted', grant: timesOf(prior), nowWallMs: at, validated: priorValidated, admitted: consistent });
      }
      throw new AbemaAccountError('STORAGE_FAILED');
    } catch (error) {
      if (entry.run === run) this.failed(entry, error instanceof AbemaAccountError ? error.category : 'TEMPORARY');
    } finally {
      if (entry.run === run) { this.end(entry, pending); this.finishRun(entry, run); }
    }
  }

  // My List (#882) and History (#946), ported from Android's
  // AbemaCollectionAccountBinding and AbemaAccountCollectionsCatalog: each
  // collection has its own binding. Requests use the validated saved grant,
  // over ABEMA's route like the account checks, and only while that
  // validation, record and route are current.
  private collectionOf(entry: Entry, kind: AbemaCollectionKind) { return kind === 'history' ? entry.history : entry.list; }
  private dropList(entry: Entry) {
    for (const list of [entry.list, entry.history]) {
      if (!list) continue;
      list.seed = undefined; list.continuation = undefined; list.abort?.abort();
    }
    entry.list = entry.history = undefined;
  }
  private listCurrent(entry: Entry, list: MyList): boolean {
    return this.collectionOf(entry, list.kind) === list && entry.session.validated && this.connected(entry) && entry.record === list.record &&
      this.wallUsable(entry, list.record) && this.host.route() === list.route;
  }
  // Android's access(), the core's rule (#1494): no saved account needs one
  // (AUTHORIZATION_REQUIRED), an expired one reconnection; a validated
  // account's list is AVAILABLE only once its first page has been read, and a
  // refused page needs the account again.
  private collectionAccess(entry: Entry, kind: AbemaCollectionKind): AbemaMyListAccess {
    const checking = !entry.loaded || entry.busy && (entry.progress === 'READING' || entry.progress === 'CHECKING');
    const record = entry.record, list = record ? this.collectionOf(entry, kind) : undefined;
    const state: AbemaCollectionState = !list || !this.listCurrent(entry, list) ? { kind: 'absent' } :
      list.access === 'PENDING' ? { kind: 'pending' } : { kind: 'proven', access: coreAccess(list.access) };
    const access = this.core.abemaCatalogAccess(checking, !!record, !!record && this.clock.now() >= record.expiresAtMs, entry.session.status, state);
    return access === null || access === undefined ? 'CHECKING' : accessOf(access);
  }
  private queueList<T>(entry: Entry, run: () => Promise<T>): Promise<T> {
    const result = entry.lists.then(run, run);
    entry.lists = result.catch(() => {});
    return result;
  }
  private async fetchMyList(instanceId: string, list: MyList, next?: string): Promise<{ status: number; page?: AbemaMyListPage; retryAtMs?: number }> {
    const abort = list.abort = new AbortController();
    const timer = this.clock.setTimeout(() => abort.abort(), this.limits.myListMs);
    try {
      const reply = await this.host.request(instanceId, abemaCollectionUrl(this.core, list.kind, next), list.record.bearer, abort.signal, this.myListResponse);
      if (abort.signal.aborted) throw new AbemaAccountError('CANCELLED');
      if (!Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599) throw new AbemaAccountError('REFUSED');
      if (reply.status === 200) return { status: 200, page: parseAbemaCollection(this.core, list.kind, reply.body ?? '') };
      return reply.status === 429 ? { status: 429, retryAtMs: abemaMyListRetryAt(this.core, reply.retryAfter, this.clock.now()) } : { status: reply.status };
    } finally { this.clock.clearTimeout(timer); if (list.abort === abort) list.abort = undefined; }
  }
  // A newly validated account proves My List and History, each with its first
  // page, which the first browse then uses (Android's validate() and its seed).
  private proveMyList(instanceId: string, entry: Entry) {
    this.dropList(entry);
    const record = entry.record;
    if (!record) return;
    for (const kind of ['myList', 'history'] as const) this.prove(instanceId, entry, kind, record);
  }
  private prove(instanceId: string, entry: Entry, kind: AbemaCollectionKind, record: StoredAbemaAccount) {
    const list: MyList = { kind, record, route: this.host.route(), access: 'PENDING' };
    if (kind === 'history') entry.history = list; else entry.list = list;
    void this.queueList(entry, async () => {
      try {
        if (!this.listCurrent(entry, list)) return;
        const response = await this.fetchMyList(instanceId, list);
        if (!this.listCurrent(entry, list)) return;
        // The core's proof rule: a page proves the list, a refusal needs the
        // account again, anything else is not verified (#1553).
        const access = accessOf(this.core.abemaCollectionFirstPageAccess(response.status, response.page !== undefined));
        list.access = access;
        if (access === 'AVAILABLE') list.seed = response.page;
      } catch { if (list.access === 'PENDING') list.access = 'NOT_VERIFIED'; }
      finally { this.publish(); }
    });
  }
  private page(list: MyList, page: AbemaMyListPage): AbemaMyListResult {
    const token = page.next === undefined ? undefined : randomUUID();
    list.continuation = token === undefined || page.next === undefined ? undefined : { token, next: page.next };
    return { ok: true, entries: structuredClone(page.entries), cursor: token ?? null };
  }
  // One page of My List or History (Android's
  // AbemaAccountCollectionsCatalog.browse). `cursor` is null for the first
  // page, or the previous page's token, which works once. Browsing never
  // changes ABEMA's lists or the saved account.
  myList(instanceId: string, cursor: string | null): Promise<AbemaMyListResult> { return this.collection(instanceId, 'myList', cursor); }
  history(instanceId: string, cursor: string | null): Promise<AbemaMyListResult> { return this.collection(instanceId, 'history', cursor); }
  private async collection(instanceId: string, kind: AbemaCollectionKind, cursor: string | null): Promise<AbemaMyListResult> {
    const entry = this.entry(instanceId);
    await entry.loading;
    const failure = (value: AbemaMyListFailure, retryAtMs: number | null = null): AbemaMyListResult => ({ ok: false, failure: value, retryAtMs });
    return this.queueList(entry, async (): Promise<AbemaMyListResult> => {
      const list = this.collectionOf(entry, kind);
      if (!list || list.access !== 'AVAILABLE' || !this.listCurrent(entry, list)) return failure('ACCESS_REQUIRED');
      let next: string | undefined;
      if (cursor === null) {
        list.continuation = undefined;
        const seed = list.seed;
        list.seed = undefined;
        if (seed) return this.page(list, seed);
      } else {
        const saved = list.continuation;
        list.continuation = undefined;
        if (!saved || saved.token !== cursor) return failure('INVALID_INPUT');
        next = saved.next;
      }
      try {
        const response = await this.fetchMyList(instanceId, list, next);
        if (!this.listCurrent(entry, list)) return failure('ACCESS_REQUIRED');
        const answer = this.core.abemaCollectionResponse(response.status);
        if (answer === 'page' && response.page) return this.page(list, response.page);
        if (answer === 'accessRequired') {
          // Android's collectionRefused: the saved grant is kept, but the list needs the account again.
          list.access = 'AUTHORIZATION_REQUIRED'; list.seed = undefined; list.continuation = undefined; this.publish();
          return failure('ACCESS_REQUIRED');
        }
        return answer === 'rateLimited' ? failure('RATE_LIMITED', response.retryAtMs ?? null) : failure('TEMPORARY');
      } catch { return failure(this.listCurrent(entry, list) ? 'TEMPORARY' : 'ACCESS_REQUIRED'); }
    });
  }

  // The app's page was hidden (including a minimized window) or shown again
  // (#1245, #1249).
  setForeground(value: boolean): void {
    this.pageShown = value;
    this.applyForeground();
  }
  // The accounts leave or return to the foreground (the core's
  // abema_account_in_foreground): the page is hidden or a sign-in window
  // covers it, as Android's account section leaves and returns to the
  // foreground. Either way no account stays validated: My List's access ends
  // and each status becomes the core's base status, Paused in the
  // background. Leaving ends a check in progress; a sign-in, its
  // verification and Forget continue, and a sign-in's progress shows idle,
  // as Android publishes it. On returning, a sign-in whose window returned
  // with a grant verifies it, and the page decides whether to check again
  // (abema_account_foreground_action). Automatic renewal is not affected;
  // Android runs it in the background too.
  private applyForeground(): void {
    if (this.closing) return;
    const covered = [...this.entries.values()].some(entry => !!entry.pending?.window && !entry.pending.ended);
    const value = this.core.abemaAccountInForeground(this.pageShown, covered);
    if (this.foreground === value) return;
    this.foreground = value;
    if (value) this.returns++;
    for (const entry of this.entries.values()) {
      if (!entry.loaded) continue;
      if (!value && entry.busy && !entry.pending) { entry.run++; entry.abort?.abort(); entry.busy = false; }
      // A verification ends too, as Android's revokes it; its grant waits
      // for Finish connection.
      const pending = entry.pending;
      if (!value && entry.busy && pending?.verifying) {
        entry.run++; entry.abort?.abort(); entry.busy = false;
        pending.candidate = pending.verifying; pending.verifying = undefined; pending.returned = false;
      }
      if (!entry.busy && !entry.forgetting) entry.progress = 'IDLE';
      this.dropList(entry);
      this.step(entry, { kind: 'unvalidated', saved: !!entry.record, foreground: value });
    }
    if (value) for (const [instanceId, entry] of this.entries) {
      const pending = entry.pending;
      if (pending && this.core.abemaAccountForegroundAction(!!pending.returned, true, entry.forgetting) === 'finishSignIn')
        void this.verify(instanceId, entry, pending);
    }
    this.publish();
  }

  // Finish connection (#1249; Android's finishEmailConnection from its
  // dialog): offered by the core's rule for a captured grant not being
  // verified, which it then verifies.
  private offersFinish(entry: Entry): boolean {
    const pending = entry.pending;
    return !!pending && !pending.ended && this.core.abemaSignInOffersFinish(!!pending.candidate, entry.busy || entry.forgetting,
      this.foreground, this.clock.now() < pending.deadline);
  }
  finish(instanceId: string): boolean {
    const entry = this.entry(instanceId), pending = entry.pending;
    if (!pending || !this.offersFinish(entry)) return false;
    void this.verify(instanceId, entry, pending);
    return true;
  }

  // Cancel: ends the sign-in, drops any captured grant and any check in
  // progress. The saved account and status are unchanged.
  cancel(instanceId: string): boolean {
    const entry = this.entry(instanceId);
    if (!entry.flow && !entry.pending) return false;
    this.stop(entry);
    this.applyForeground();
    return true;
  }
  private stop(entry: Entry) {
    const run = ++entry.run;
    entry.abort?.abort();
    if (entry.pending) this.end(entry, entry.pending);
    entry.flow = false;
    this.idle(entry, run);
  }

  // Playback with the saved account (#1856, abema-playback-account.ts).
  // The saved record, as storage has it; throws when it cannot be read.
  async saved(instanceId: string): Promise<StoredAbemaAccount | null> {
    if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
    return this.store.read(instanceId);
  }
  // Whether `saved` is the grant a feed holds, or a successor this run's
  // renewals verified for the same account (Android's lease follows a
  // renewal); another sign-in or Forget is neither.
  follows(instanceId: string, held: StoredAbemaAccount, saved: StoredAbemaAccount): boolean {
    if (sameRecord(held, saved)) return true;
    const entry = this.entries.get(instanceId);
    let current: StoredAbemaAccount | undefined = held;
    for (const step of entry?.renewed ?? []) if (current && sameRecord(step.from, current)) current = step.to;
    return !!current && current !== held && sameRecord(current, saved);
  }
  // Android's readiness before Watch, an Episodes page or a feed's retry
  // (AbemaAccountReadiness): an expired saved grant is renewed first, joining
  // any renewal in flight, with the readiness retry loop; ready without a
  // saved account or before expiry. The answer is what the screen shows (the
  // core's).
  async readiness(instanceId: string, deadline: number, current: () => boolean, renewing: () => void): Promise<AbemaAccountReadiness> {
    const entry = this.entry(instanceId);
    if (!entry.loaded) await entry.loading;
    const result = await this.ready(entry, 0, deadline, current, renewing);
    return this.core.abemaReadinessScreen(readinessOf(this.core, result));
  }

  // Forget deletes this instance's saved grant only. The sign-in browser's
  // login, routes and streams are kept.
  async forget(instanceId: string): Promise<boolean> {
    const entry = this.entry(instanceId);
    if (entry.forgetting) return false;
    const run = ++entry.run;
    entry.epoch++; entry.renewed = [];
    entry.abort?.abort();
    if (entry.pending) this.end(entry, entry.pending);
    entry.flow = false; entry.forgetting = true; entry.busy = false;
    this.endRenewal(entry);
    this.adopt(entry, null); this.step(entry, { kind: 'forgotten' }); entry.progress = 'FORGETTING'; entry.loaded = true;
    this.publish();
    this.applyForeground();
    try { await this.store.forget(instanceId); }
    catch { if (entry.run === run) this.step(entry, { kind: 'storageFailed' }); }
    finally {
      entry.forgetting = false;
      if (entry.run === run) entry.progress = 'IDLE';
      this.publish();
    }
    return true;
  }

  // The provider instance was deleted: any sign-in ends, its saved grant is
  // deleted and its sign-in browser profile cleared. A save still in flight
  // is not committed or adopted.
  async remove(instanceId: string): Promise<boolean> {
    if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
    const entry = this.entries.get(instanceId);
    if (entry) {
      entry.run++; entry.epoch++; entry.abort?.abort(); this.dropList(entry);
      if (entry.pending) this.end(entry, entry.pending);
      this.clock.clearTimeout(entry.expiry); this.endRenewal(entry); this.dropSchedules(entry);
      this.entries.delete(instanceId);
      this.applyForeground();
    }
    void this.ledger.reconcile(instanceId, null).catch(() => this.disable());
    let removed = true;
    try { await this.store.forget(instanceId); } catch { removed = false; }
    try { await this.host.clear(instanceId); } catch { removed = false; }
    this.publish();
    return removed;
  }

  // App shutdown: every attempt ends and nothing more is saved.
  close(): void {
    this.closing = true;
    for (const entry of this.entries.values()) {
      entry.run++; entry.abort?.abort(); this.dropList(entry);
      if (entry.pending) this.end(entry, entry.pending);
      this.clock.clearTimeout(entry.expiry); this.endRenewal(entry); this.dropSchedules(entry);
    }
  }
}
