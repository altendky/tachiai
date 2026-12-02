import { randomBytes, randomUUID } from 'node:crypto';
import {
  AbemaAccountError, abemaEmailResult, abemaEmailUrl, abemaProfileResult, abemaProfileUrl, decodedAbemaGrant, validAbemaInstanceId,
  type AbemaAccountFailure, type AbemaAccountGrant,
} from './abema-account-policy.js';
import type { StoredAbemaAccount } from './abema-account-store.js';
import { ABEMA_MY_LIST_RESPONSE, abemaMyListRetryAt, abemaMyListUrl, parseAbemaMyList, type AbemaMyListEntry, type AbemaMyListPage } from './abema-my-list.js';

// ABEMA account connection by email sign-in (#882), ported from Android's
// AbemaAccountConnectionController and AbemaAccountSession. One entry per
// provider instance. The page sees only the finite UI state below; the
// account id and bearer stay in this process. Electron specifics (the sign-in
// window and requests over the route) are behind AbemaApprovalHost, so this
// state machine is tested with plain Node.

export type AbemaAccountStatus = 'MISSING' | 'UNVERIFIED' | 'CONNECTED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'TEMPORARY' | 'STORAGE_FAILED';
export type AbemaAccountProgress = 'IDLE' | 'READING' | 'PREPARING' | 'CHECKING' | 'WAITING_APPROVAL' | 'FORGETTING';
// My List's access, Android's CatalogAccess for the collection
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
}
export interface AbemaAccountStorage {
  read(instanceId: string): Promise<StoredAbemaAccount | null>;
  // canCommit runs just before the file is replaced; false saves nothing.
  replace(instanceId: string, grant: AbemaAccountGrant, acceptedAtMs: number, canCommit?: () => boolean): Promise<StoredAbemaAccount>;
  forget(instanceId: string): Promise<void>;
}
export interface AbemaAccountClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const SIGN_IN_MS = 600_000;
const CHECK_MS = 30_000;
const REQUEST_MS = 15_000;
// Android's collection request limit (AbemaMyListHttpTransport.kt).
const MY_LIST_MS = 30_000;
const MAXIMUM_TIMER_MS = 2 ** 31 - 1;
// The app keeps at most 16 provider instances; this bounds what the page can ask for.
const MAXIMUM_INSTANCES = 32;

interface Pending {
  nonce: string;
  deadline: number;
  timer?: unknown;
  window?: AbemaApprovalWindow;
  candidate?: AbemaAccountGrant;
  ended: boolean;
  // ABEMA's route when the sign-in began.
  route: string;
}
// My List for one validated account, on one route. A new validation, a
// changed record or route, expiry or Forget ends it (Android's collection
// lease); its first page proves access and is kept for the first browse.
interface MyList {
  record: StoredAbemaAccount;
  route: string;
  access: 'PENDING' | 'AVAILABLE' | 'AUTHORIZATION_REQUIRED' | 'NOT_VERIFIED';
  seed?: AbemaMyListPage;
  // The page's single-use continuation token and ABEMA's own value behind it.
  continuation?: { token: string; next: string };
  abort?: AbortController;
}
interface Entry {
  status: AbemaAccountStatus;
  progress: AbemaAccountProgress;
  busy: boolean;
  forgetting: boolean;
  record: StoredAbemaAccount | null;
  loaded: boolean;
  // The loaded record passed the profile and email checks in this run of the app.
  validated: boolean;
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
  // My List requests run one at a time, in order.
  lists: Promise<unknown>;
}

export class AbemaAccounts {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly store: AbemaAccountStorage, private readonly host: AbemaApprovalHost,
    private readonly changed: () => void, private readonly clock: AbemaAccountClock = {
      now: () => Date.now(), setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
    }) {}

  private publish() { try { this.changed(); } catch {} }
  private entry(instanceId: string): Entry {
    if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
    let entry = this.entries.get(instanceId);
    if (entry) { this.entries.delete(instanceId); this.entries.set(instanceId, entry); }
    // Idle entries are only a cache of the saved account: the least recently
    // used one makes room, and is read again when next asked for.
    if (!entry && this.entries.size >= MAXIMUM_INSTANCES) {
      const idle = [...this.entries].find(([, value]) => value.loaded && !value.busy && !value.forgetting && !value.flow && !value.pending && !value.abort);
      if (!idle) throw new AbemaAccountError('REFUSED');
      this.clock.clearTimeout(idle[1].expiry); idle[1].run++; this.dropList(idle[1]); this.entries.delete(idle[0]);
    }
    if (!entry) {
      entry = { status: 'MISSING', progress: 'READING', busy: true, forgetting: false, record: null, loaded: false, validated: false,
        run: 0, epoch: 0, flow: false, lists: Promise.resolve() };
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
      this.adopt(entry, record); entry.status = record ? 'UNVERIFIED' : 'MISSING';
    } catch { if (entry.run === run && entry.epoch === epoch) { entry.record = null; entry.status = 'STORAGE_FAILED'; } }
    finally { if (entry.run === run) { entry.loaded = true; entry.busy = false; entry.progress = 'IDLE'; this.publish(); } }
  }
  private adopt(entry: Entry, record: StoredAbemaAccount | null) {
    entry.record = record; entry.validated = false; this.dropList(entry);
    this.clock.clearTimeout(entry.expiry); entry.expiry = undefined;
  }
  // A connected account stops being usable at its expiry; the page is told.
  private watchExpiry(entry: Entry) {
    this.clock.clearTimeout(entry.expiry); entry.expiry = undefined;
    const record = entry.record;
    if (!record) return;
    const wait = record.expiresAtMs - this.clock.now();
    // A long wait is split, so the page is told at the actual expiry.
    if (wait > 0) entry.expiry = this.clock.setTimeout(() => { entry.expiry = undefined; if (record.expiresAtMs > this.clock.now()) this.watchExpiry(entry); else this.publish(); },
      Math.min(wait, MAXIMUM_TIMER_MS));
  }
  // Android's session.status(): a connected grant past its expiry needs reconnection.
  private settle(entry: Entry): AbemaAccountStatus {
    if (entry.status === 'CONNECTED' && (!entry.record || this.clock.now() >= entry.record.expiresAtMs)) {
      entry.validated = false; entry.status = 'RECONNECT_REQUIRED';
    }
    return entry.status;
  }

  status(instanceId: string): AbemaAccountView {
    const entry = this.entry(instanceId), status = this.settle(entry);
    return {
      status, progress: entry.progress, busy: entry.busy || entry.forgetting, connected: status === 'CONNECTED', saved: entry.record !== null,
      expired: entry.record !== null && this.clock.now() >= entry.record.expiresAtMs, canForget: !entry.forgetting, canCancel: entry.flow,
      myList: this.myListAccess(entry),
    };
  }

  // Android's session.failed(): a refused new connection keeps a validated,
  // unexpired account; otherwise the failure sets the status.
  private failed(entry: Entry, category: AbemaAccountFailure) {
    if (entry.validated && entry.record && this.clock.now() < entry.record.expiresAtMs && entry.status === 'CONNECTED') return;
    entry.status = category === 'EXPIRED' ? 'RECONNECT_REQUIRED' : category === 'STORAGE_FAILED' ? 'STORAGE_FAILED' :
      category === 'NOT_VERIFIED' || category === 'REFUSED' ? 'NOT_VERIFIED' : 'TEMPORARY';
  }
  private begin(entry: Entry, progress: AbemaAccountProgress): number | undefined {
    if (!entry.loaded || entry.busy || entry.forgetting || entry.pending) return undefined;
    entry.busy = true; entry.progress = progress;
    this.publish();
    return ++entry.run;
  }
  private finishRun(entry: Entry, run: number) {
    if (entry.run !== run) return;
    entry.busy = false; entry.progress = entry.pending ? 'WAITING_APPROVAL' : 'IDLE';
    if (!entry.pending) entry.flow = false;
    this.publish();
  }

  private async request(instanceId: string, entry: Entry, run: number, url: string, bearer: string, limit: number) {
    if (entry.run !== run) throw new AbemaAccountError('CANCELLED');
    const abort = entry.abort = new AbortController();
    const timer = this.clock.setTimeout(() => abort.abort(), Math.max(0, Math.min(REQUEST_MS, limit - this.clock.now())));
    try {
      const reply = await this.host.request(instanceId, url, bearer, abort.signal);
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
    const run = this.begin(entry, initial ? 'READING' : 'CHECKING');
    if (run === undefined) return false;
    const began = this.clock.now(), deadline = began + CHECK_MS, epoch = entry.epoch;
    const checkTime = () => { const now = this.clock.now(); if (now < began || now >= deadline) throw new AbemaAccountError('TIME_LIMIT_REACHED'); };
    entry.validated = false; this.dropList(entry);
    if (entry.status === 'CONNECTED') entry.status = 'UNVERIFIED';
    try {
      const record = await this.store.read(instanceId);
      if (entry.run !== run || entry.epoch !== epoch) throw new AbemaAccountError('CANCELLED');
      this.adopt(entry, record); entry.status = record ? 'UNVERIFIED' : 'MISSING';
      checkTime();
      if (!record) return true;
      const grantCurrent = () => {
        checkTime();
        if (this.clock.now() >= record.expiresAtMs) throw new AbemaAccountError('EXPIRED');
        if (entry.run !== run || entry.record !== record) throw new AbemaAccountError('CANCELLED');
      };
      let decoded: AbemaAccountGrant | undefined;
      try { decoded = decodedAbemaGrant(record.bearer, record.userId, this.clock.now()); } catch {}
      if (!decoded || decoded.expiresAtMs !== record.expiresAtMs) throw new AbemaAccountError('EXPIRED');
      if (entry.progress !== 'CHECKING') { entry.progress = 'CHECKING'; this.publish(); }
      grantCurrent();
      const profile = abemaProfileResult(...this.reply(await this.request(instanceId, entry, run, abemaProfileUrl(record.userId), record.bearer, deadline)));
      grantCurrent();
      if (profile.kind === 'inconclusive') throw new AbemaAccountError('TEMPORARY');
      if (profile.kind === 'rejected' || profile.id !== record.userId) throw new AbemaAccountError('REFUSED');
      const email = abemaEmailResult(...this.reply(await this.request(instanceId, entry, run, abemaEmailUrl(record.userId), record.bearer, deadline)));
      grantCurrent();
      if (email === 'INCONCLUSIVE') throw new AbemaAccountError('TEMPORARY');
      if (email !== 'REGISTERED') throw new AbemaAccountError('REFUSED');
      entry.validated = true; entry.status = 'CONNECTED'; this.watchExpiry(entry); this.proveMyList(instanceId, entry);
      return true;
    } catch (error) {
      if (entry.run === run) this.failed(entry, error instanceof AbemaAccountError ? error.category : 'TEMPORARY');
      return false;
    } finally { this.finishRun(entry, run); }
  }
  private reply(reply: AbemaApprovalReply): [number, string | undefined] {
    return [reply.status, reply.status === 200 ? reply.body : undefined];
  }

  // Opens ABEMA's account page in the sign-in window (Connect by email, or
  // Open account once connected). Sign in again first clears that window's
  // browser storage, so ABEMA asks for a sign-in.
  async connect(instanceId: string, fresh = false): Promise<boolean> {
    const entry = this.entry(instanceId);
    if (!entry.loaded) await entry.loading;
    const run = this.begin(entry, 'PREPARING');
    if (run === undefined) return false;
    entry.flow = true; this.publish();
    const now = this.clock.now();
    const pending: Pending = { nonce: randomBytes(16).toString('hex'), deadline: now + SIGN_IN_MS, ended: false, route: this.host.route() };
    const current = () => entry.run === run && entry.pending === pending && !pending.ended && this.clock.now() < pending.deadline &&
      this.host.route() === pending.route;
    try {
      entry.pending = pending;
      pending.timer = this.clock.setTimeout(() => this.expire(instanceId, entry, pending), Math.max(0, pending.deadline - this.clock.now()));
      const window = await this.host.open({
        instanceId,
        current,
        candidate: grant => { if (current()) pending.candidate = grant; },
        closed: () => { if (entry.pending === pending && !pending.ended) void this.returned(instanceId, entry, pending); },
        refused: () => {
          if (entry.pending !== pending || pending.ended) return;
          pending.window = undefined;
          const moved = this.host.route() !== pending.route;
          this.cancel(instanceId);
          // A replaced route cancels the sign-in, as a changed route owner does on Android.
          if (moved) { this.failed(entry, 'CANCELLED'); this.publish(); }
        },
      }, fresh);
      if (!window) throw new AbemaAccountError('TEMPORARY');
      if (!current()) { window.close(); throw new AbemaAccountError('CANCELLED'); }
      pending.window = window;
      return true;
    } catch (error) {
      if (entry.run === run) {
        this.end(entry, pending);
        this.failed(entry, error instanceof AbemaAccountError ? error.category : 'TEMPORARY');
      }
      return false;
    } finally { this.finishRun(entry, run); }
  }

  // Ends an attempt: its window closes (without counting as a return) and
  // any captured grant is dropped.
  private end(entry: Entry, pending: Pending) {
    if (pending.ended) return;
    pending.ended = true; pending.candidate = undefined;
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
    entry.busy = false;
    this.finishRun(entry, run);
  }

  // The window closed. With a captured grant, it is verified over the route
  // and saved (Android's finishEmailConnection); without one, the attempt ends.
  private async returned(instanceId: string, entry: Entry, pending: Pending) {
    const grant = pending.candidate;
    pending.window = undefined;
    if (!grant || this.clock.now() >= pending.deadline || entry.busy) {
      const run = ++entry.run;
      this.end(entry, pending);
      if (this.clock.now() >= pending.deadline) this.failed(entry, 'EXPIRED');
      else if (this.host.route() !== pending.route) this.failed(entry, 'CANCELLED');
      entry.busy = false; this.finishRun(entry, run);
      return;
    }
    pending.candidate = undefined;
    const run = ++entry.run, epoch = entry.epoch;
    entry.busy = true; entry.progress = 'CHECKING'; this.publish();
    try {
      const began = this.clock.now();
      if (decodedAbemaGrant(grant.bearer, grant.userId, began).expiresAtMs !== grant.expiresAtMs) throw new AbemaAccountError('REFUSED');
      const grantCurrent = () => {
        const now = this.clock.now();
        if (now >= pending.deadline) throw new AbemaAccountError('EXPIRED');
        if (now < began || now >= grant.expiresAtMs) throw new AbemaAccountError('EXPIRED');
        if (entry.run !== run || entry.pending !== pending || pending.ended || this.host.route() !== pending.route) throw new AbemaAccountError('CANCELLED');
      };
      grantCurrent();
      const profile = abemaProfileResult(...this.reply(await this.request(instanceId, entry, run, abemaProfileUrl(grant.userId), grant.bearer, pending.deadline)));
      grantCurrent();
      if (profile.kind !== 'identity' || profile.id !== grant.userId) throw new AbemaAccountError('REFUSED');
      const email = abemaEmailResult(...this.reply(await this.request(instanceId, entry, run, abemaEmailUrl(grant.userId), grant.bearer, pending.deadline)));
      grantCurrent();
      if (email !== 'REGISTERED') throw new AbemaAccountError('REFUSED');
      grantCurrent();
      // Cancel, Forget, expiry or a route change before the file is replaced saves nothing.
      const stored = await this.store.replace(instanceId, grant, this.clock.now(), () => {
        try { grantCurrent(); return entry.epoch === epoch; } catch { return false; }
      });
      // Saved: adopt it unless Forget has run since; a Cancel during the save
      // keeps it, unvalidated.
      if (entry.epoch === epoch) {
        this.adopt(entry, stored);
        if (entry.run === run) { entry.validated = true; entry.status = 'CONNECTED'; this.watchExpiry(entry); this.proveMyList(instanceId, entry); }
        else entry.status = 'UNVERIFIED';
      }
    } catch (error) {
      if (entry.run === run) this.failed(entry, error instanceof AbemaAccountError ? error.category : 'TEMPORARY');
    } finally {
      if (entry.run === run) { this.end(entry, pending); this.finishRun(entry, run); }
    }
  }

  // My List (#882), ported from Android's AbemaCollectionAccountBinding and
  // AbemaAccountCollectionsCatalog. Requests use the validated saved grant,
  // over ABEMA's route like the account checks, and only while that
  // validation, record and route are current.
  private dropList(entry: Entry) {
    const list = entry.list;
    if (!list) return;
    entry.list = undefined; list.seed = undefined; list.continuation = undefined;
    list.abort?.abort();
  }
  private listCurrent(entry: Entry, list: MyList): boolean {
    return entry.list === list && entry.validated && entry.status === 'CONNECTED' && entry.record === list.record &&
      this.clock.now() < list.record.expiresAtMs && this.host.route() === list.route;
  }
  // Android's access(): no saved account needs one (AUTHORIZATION_REQUIRED),
  // an expired one reconnection; a validated account's list is AVAILABLE only
  // once its first page has been read, and a refused page needs the account again.
  private myListAccess(entry: Entry): AbemaMyListAccess {
    const checking = !entry.loaded || entry.busy && (entry.progress === 'READING' || entry.progress === 'CHECKING');
    if (entry.record && this.clock.now() >= entry.record.expiresAtMs || entry.status === 'RECONNECT_REQUIRED') return 'RECONNECT_REQUIRED';
    if (!entry.record) return checking ? 'CHECKING' : entry.status === 'MISSING' ? 'AUTHORIZATION_REQUIRED' : 'NOT_VERIFIED';
    const list = entry.list;
    if (!list || !this.listCurrent(entry, list)) return checking ? 'CHECKING' : 'NOT_VERIFIED';
    return list.access === 'PENDING' ? 'CHECKING' : list.access;
  }
  private queueList<T>(entry: Entry, run: () => Promise<T>): Promise<T> {
    const result = entry.lists.then(run, run);
    entry.lists = result.catch(() => {});
    return result;
  }
  private async fetchMyList(instanceId: string, list: MyList, next?: string): Promise<{ status: number; page?: AbemaMyListPage; retryAtMs?: number }> {
    const abort = list.abort = new AbortController();
    const timer = this.clock.setTimeout(() => abort.abort(), MY_LIST_MS);
    try {
      const reply = await this.host.request(instanceId, abemaMyListUrl(next), list.record.bearer, abort.signal, ABEMA_MY_LIST_RESPONSE);
      if (abort.signal.aborted) throw new AbemaAccountError('CANCELLED');
      if (!Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599) throw new AbemaAccountError('REFUSED');
      if (reply.status === 200) return { status: 200, page: parseAbemaMyList(reply.body ?? '') };
      return reply.status === 429 ? { status: 429, retryAtMs: abemaMyListRetryAt(reply.retryAfter, this.clock.now()) } : { status: reply.status };
    } finally { this.clock.clearTimeout(timer); if (list.abort === abort) list.abort = undefined; }
  }
  // A newly validated account proves My List with its first page, which the
  // first browse then uses (Android's validate() and its seed).
  private proveMyList(instanceId: string, entry: Entry) {
    this.dropList(entry);
    const record = entry.record;
    if (!record) return;
    const list: MyList = { record, route: this.host.route(), access: 'PENDING' };
    entry.list = list;
    void this.queueList(entry, async () => {
      try {
        if (!this.listCurrent(entry, list)) return;
        const response = await this.fetchMyList(instanceId, list);
        if (!this.listCurrent(entry, list)) return;
        if (response.status === 200 && response.page) { list.access = 'AVAILABLE'; list.seed = response.page; }
        else list.access = response.status === 401 || response.status === 403 ? 'AUTHORIZATION_REQUIRED' : 'NOT_VERIFIED';
      } catch { if (list.access === 'PENDING') list.access = 'NOT_VERIFIED'; }
      finally { this.publish(); }
    });
  }
  private page(list: MyList, page: AbemaMyListPage): AbemaMyListResult {
    const token = page.next === undefined ? undefined : randomUUID();
    list.continuation = token === undefined || page.next === undefined ? undefined : { token, next: page.next };
    return { ok: true, entries: structuredClone(page.entries), cursor: token ?? null };
  }
  // One page of My List (Android's AbemaAccountCollectionsCatalog.browse).
  // `cursor` is null for the first page, or the previous page's token, which
  // works once. Browsing never changes ABEMA's list or the saved account.
  async myList(instanceId: string, cursor: string | null): Promise<AbemaMyListResult> {
    const entry = this.entry(instanceId);
    await entry.loading;
    const failure = (value: AbemaMyListFailure, retryAtMs: number | null = null): AbemaMyListResult => ({ ok: false, failure: value, retryAtMs });
    return this.queueList(entry, async (): Promise<AbemaMyListResult> => {
      const list = entry.list;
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
        if (response.status === 200 && response.page) return this.page(list, response.page);
        if (response.status === 401 || response.status === 403) {
          // Android's collectionRefused: the saved grant is kept, but My List needs the account again.
          list.access = 'AUTHORIZATION_REQUIRED'; list.seed = undefined; list.continuation = undefined; this.publish();
          return failure('ACCESS_REQUIRED');
        }
        return response.status === 429 ? failure('RATE_LIMITED', response.retryAtMs ?? null) : failure('TEMPORARY');
      } catch { return failure(this.listCurrent(entry, list) ? 'TEMPORARY' : 'ACCESS_REQUIRED'); }
    });
  }

  // Cancel: ends the sign-in, drops any captured grant and any check in
  // progress. The saved account and status are unchanged.
  cancel(instanceId: string): boolean {
    const entry = this.entry(instanceId);
    if (!entry.flow && !entry.pending) return false;
    const run = ++entry.run;
    entry.abort?.abort();
    if (entry.pending) this.end(entry, entry.pending);
    entry.busy = false; entry.flow = false;
    this.finishRun(entry, run);
    return true;
  }

  // Forget deletes this instance's saved grant only. The sign-in browser's
  // login, routes and streams are kept.
  async forget(instanceId: string): Promise<boolean> {
    const entry = this.entry(instanceId);
    if (entry.forgetting) return false;
    const run = ++entry.run;
    entry.epoch++;
    entry.abort?.abort();
    if (entry.pending) this.end(entry, entry.pending);
    entry.flow = false; entry.forgetting = true; entry.busy = false;
    this.adopt(entry, null); entry.status = 'MISSING'; entry.progress = 'FORGETTING'; entry.loaded = true;
    this.publish();
    try { await this.store.forget(instanceId); }
    catch { if (entry.run === run) entry.status = 'STORAGE_FAILED'; }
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
      this.clock.clearTimeout(entry.expiry);
      this.entries.delete(instanceId);
    }
    let removed = true;
    try { await this.store.forget(instanceId); } catch { removed = false; }
    try { await this.host.clear(instanceId); } catch { removed = false; }
    this.publish();
    return removed;
  }

  // App shutdown: every attempt ends and nothing more is saved.
  close(): void {
    for (const entry of this.entries.values()) {
      entry.run++; entry.abort?.abort(); this.dropList(entry);
      if (entry.pending) this.end(entry, entry.pending);
      this.clock.clearTimeout(entry.expiry);
    }
  }
}
