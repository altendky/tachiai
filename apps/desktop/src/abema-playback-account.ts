import { randomUUID } from 'node:crypto';
import {
  AbemaAccountError, abemaEmailCheck, abemaEmailResult, abemaEmailUrl, abemaProfileCheck, abemaProfileResult, abemaProfileUrl, requireVerified, validAbemaInstanceId,
  type AbemaAccountCore, type AbemaAccountFailure,
} from './abema-account-policy.js';
import type { StoredAbemaAccount } from './abema-account-store.js';
import type { AbemaApprovalReply, AbemaApprovalResponseRule } from './abema-account.js';
import type { TachiaiCore } from './core.js';
import { diagnosticFields, type DiagnosticEntries, type DiagnosticField, type DiagnosticTag } from '#shared/diagnostic-fields';
import type {
  AbemaAccountFailure as CoreAccountFailure, AbemaAccountReadiness, AbemaBootstrapSlotAccount, AbemaLivePlaylists, AbemaRequestOperation,
  AbemaSavedAccountRead, AbemaSlotAuthority, AbemaSlotMode,
} from '../../../build/core/node/tachiai_core_web.js';

// Desktop ABEMA playback with the saved account (#1856), ported from
// Android's AbemaAccountAccessOwner, its account step for a feed
// (CachedPrototypeAbemaSession) and its account monitor, as the iPhone's
// AbemaAccountAccess ports them. The user approved, on 2026-12-20, that the
// player may hold the account's user ID, the bearer's device ID and a media
// token for each feed, in memory and only for playback. Everything else stays
// here: the bearer is used only for ABEMA's own requests over ABEMA's route,
// made from this process, and the page holds an opaque lease instead. The
// rules are the shared core's. Nothing here logs a URL, header, ID or token.

// The account a feed plays with, as main hands it to the page.
export interface AbemaPlaybackIdentity { lease: string; userId: string; deviceId: string; mediaToken: string }
export type AbemaPlaybackAcquired = { kind: 'guest' } | { kind: 'failed'; failure: CoreAccountFailure } | ({ kind: 'account' } & AbemaPlaybackIdentity);
// A bearer request's answer for the page's failure table: ABEMA's HTTP status,
// or none when the request got no answer.
export type AbemaPlaybackReply = { ok: true; body: string } | { ok: false; status?: number };
// A broadcast slot read with the account: what the slot plays, a refusal by
// the core's slot rules (a slot that has not started names its start), the
// account's own failure, or a failed request.
export type AbemaPlaybackSlot =
  { ok: true; plan: { kind: 'linear' } | { kind: 'catchUp'; playlists: AbemaLivePlaylists; expiresAtMs: number } } |
  { ok: false; refusal: { kind: string; startMs?: number } } | { ok: false; failure: CoreAccountFailure } | { ok: false; status?: number };

// What main reads and asks of the saved accounts (abema-account.ts).
export interface AbemaPlaybackAccountsHost {
  // The instance's saved record; throws when it cannot be read.
  read(instanceId: string): Promise<StoredAbemaAccount | null>;
  // Whether `saved` is `held` or a renewal's same-account successor of it.
  follows(instanceId: string, held: StoredAbemaAccount, saved: StoredAbemaAccount): boolean;
  // Android's readiness: an expired saved grant is renewed first.
  readiness(instanceId: string, deadline: number, current: () => boolean, renewing: () => void): Promise<AbemaAccountReadiness>;
  // One GET over ABEMA's route with only the bearer.
  request(instanceId: string, url: string, bearer: string, signal: AbortSignal, response?: AbemaApprovalResponseRule): Promise<AbemaApprovalReply>;
}
export type AbemaPlaybackCore = AbemaAccountCore & Pick<TachiaiCore, 'abemaPlaybackAccountStart' | 'abemaViewerChecks' | 'abemaBearerDeviceId' |
  'abemaAccountWallUsable' | 'abemaAccountLimits' | 'abemaRequestLimits' | 'abemaResponseBytes' | 'revealAbemaBootstrapMediaToken' |
  'abemaSubscriptionProfile' | 'revealAbemaSubscriptionChaseIds' | 'abemaSlotAccountStart' | 'abemaAccountSlotPlan' | 'abemaSlotAuthoritySelect' |
  'abemaSlotAuthorityCheck' | 'abemaSlotAvailableUntil' | 'abemaIdentityValid' | 'playbackLimits'>;
export interface AbemaPlaybackClock {
  now(): number;
  elapsed(): number;
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

interface Lease {
  id: string;
  instanceId: string;
  // The saved account the feed plays with: its grant, then each renewal's
  // same-account successor of it as main's checks find it.
  record: StoredAbemaAccount;
  mediaToken: string;
  // A broadcast slot's authority from the account's subscription (#1813).
  slot?: { channelId: string; slotId: string; authority: AbemaSlotAuthority; account: AbemaBootstrapSlotAccount };
  ended: boolean;
  abort: AbortController;
  checking: boolean;
  // Tells the page the lease ended (main's check, Forget, another sign-in or expiry).
  ended$: (lease: string) => void;
}

const CORE_FAILURES: Record<AbemaAccountFailure, CoreAccountFailure> = {
  REFUSED: 'refused', NOT_VERIFIED: 'notVerified', TEMPORARY: 'temporary', TIME_LIMIT_REACHED: 'timeLimitReached', EXPIRED: 'expired',
  CANCELLED: 'cancelled', STORAGE_FAILED: 'storageFailed',
};
const failure = (error: unknown): CoreAccountFailure => error instanceof AbemaAccountError ? CORE_FAILURES[error.category] : 'temporary';
// Any answer type: the core reads the body strictly, as the page's guest reads it.
const anyBody = (limit: number): AbemaApprovalResponseRule => ({ limit, contentType: () => true });
// A lease handle is one of these per feed preparation; the page holds at most a few.
const MAXIMUM_LEASES = 16;

export class AbemaPlaybackAccounts {
  private readonly leases = new Map<string, Lease>();
  // The latest wall time each instance's account was found usable: a clock
  // set back before it refuses the account.
  private readonly last = new Map<string, number>();
  private readonly limits: ReturnType<AbemaPlaybackCore['abemaAccountLimits']>;
  private readonly requestMs: number;
  private timer?: unknown;
  private closed = false;
  constructor(private readonly host: AbemaPlaybackAccountsHost, private readonly core: AbemaPlaybackCore,
    private readonly diagnostic: (tag: DiagnosticTag, fields: DiagnosticField[]) => void = () => {},
    private readonly clock: AbemaPlaybackClock = { now: () => Date.now(), elapsed: () => performance.now(),
      setInterval: (run, ms) => setInterval(run, ms), clearInterval: handle => clearInterval(handle as NodeJS.Timeout) }) {
    this.limits = core.abemaAccountLimits(); this.requestMs = core.abemaRequestLimits().requestMs;
  }
  private log(entries: DiagnosticEntries) { try { this.diagnostic('abemaAccount', diagnosticFields(entries)); } catch {} }

  // Android's readiness before Watch, an Episodes page or a feed's retry:
  // an expired saved grant is renewed (or its renewal joined) first, and
  // `renewing` runs once while one runs or waits. Ready without a saved account.
  async readiness(instanceId: string, signal: AbortSignal, renewing: () => void): Promise<AbemaAccountReadiness> {
    if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
    let shown = false;
    const deadline = this.clock.now() + this.limits.renewalMs;
    const ready = this.host.readiness(instanceId, deadline, () => !signal.aborted && !this.closed && this.clock.now() < deadline,
      () => { if (!shown && !signal.aborted) { shown = true; renewing(); } });
    // A stop answers at once; a renewal in flight goes on for its other callers.
    if (signal.aborted) return 'temporaryFailure';
    return Promise.race([ready, new Promise<AbemaAccountReadiness>(resolve =>
      signal.addEventListener('abort', () => resolve('temporaryFailure'), { once: true }))]);
  }

  // The saved account as the core reads it: its times, and whether its bearer still gives them.
  private async saved(instanceId: string): Promise<{ read: AbemaSavedAccountRead; record?: StoredAbemaAccount }> {
    let record: StoredAbemaAccount | null;
    try { record = await this.host.read(instanceId); } catch { return { read: { kind: 'unreadable' } }; }
    if (!record) return { read: { kind: 'missing' } };
    let consistent = false;
    try { consistent = this.core.abemaBearerExpiryMs(record.bearer, record.userId, record.acceptedAtMs) === record.expiresAtMs; } catch {}
    return { read: { kind: 'saved', grant: { acceptedWallMs: record.acceptedAtMs, expiresWallMs: record.expiresAtMs }, consistent }, record };
  }
  private usable(instanceId: string, record: StoredAbemaAccount, now = this.clock.now()): boolean {
    return this.core.abemaAccountWallUsable(record.acceptedAtMs, record.expiresAtMs, this.last.get(instanceId) ?? 0, now);
  }

  // One bearer GET over ABEMA's route within `deadline` (wall clock).
  private async get(instanceId: string, url: string, bearer: string, signal: AbortSignal, deadline: number, phase: string,
    response?: AbemaApprovalResponseRule): Promise<AbemaApprovalReply> {
    const remaining = Math.min(this.requestMs, deadline - this.clock.now());
    if (remaining <= 0) throw new AbemaAccountError('TIME_LIMIT_REACHED');
    const abort = new AbortController(), stop = () => abort.abort(), timer = setTimeout(stop, remaining);
    signal.addEventListener('abort', stop, { once: true });
    try {
      const reply = await this.host.request(instanceId, url, bearer, abort.signal, response);
      this.log([['phase', phase], ['http', reply.status]]);
      return reply;
    } catch (error) {
      if (signal.aborted) throw new AbemaAccountError('CANCELLED');
      if (abort.signal.aborted) throw new AbemaAccountError('TIME_LIMIT_REACHED');
      if (error instanceof AbemaAccountError && error.category === 'REFUSED') throw error;
      throw new AbemaAccountError('TEMPORARY');
    } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
  }

  // The account a feed of the instance plays with (Android's
  // AbemaAccountAccessOwner.acquire): a guest without a saved account;
  // otherwise its profile and email registration are read over the route,
  // as the account section checks them, then its media token, and the page
  // gets the lease, the user ID, the bearer's device and the token. A failed
  // account fails the feed; it never plays as a guest in its place.
  async acquire(instanceId: string, language: string, timeZone: string, signal: AbortSignal,
    ended: (lease: string) => void): Promise<AbemaPlaybackAcquired> {
    if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
    const tokenUrl = this.core.abemaRequestUrl({ kind: 'mediaToken', language, timeZone });
    if (tokenUrl === null || tokenUrl === undefined) throw new AbemaAccountError('REFUSED');
    const { read, record } = await this.saved(instanceId);
    const start = this.core.abemaPlaybackAccountStart(read, this.clock.now(), this.last.get(instanceId) ?? 0);
    if (start.kind === 'guest') return { kind: 'guest' };
    if (start.kind === 'failed') { this.log([['phase', 'PLAYBACK_ACCOUNT'], ['outcome', 'FAILED'], ['failure', start.failure]]); return start; }
    if (!record) return { kind: 'failed', failure: 'storageFailed' };
    const deadline = this.clock.now() + this.limits.checkMs;
    try {
      const current = () => {
        if (signal.aborted || this.closed) throw new AbemaAccountError('CANCELLED');
        if (this.clock.now() >= deadline) throw new AbemaAccountError('TIME_LIMIT_REACHED');
        if (!this.usable(instanceId, record)) throw new AbemaAccountError('EXPIRED');
      };
      current();
      for (const check of this.core.abemaViewerChecks()) {
        const profile = check === 'profile';
        const url = profile ? abemaProfileUrl(this.core, record.userId) : abemaEmailUrl(this.core, record.userId);
        const reply = await this.get(instanceId, url, record.bearer, signal, deadline, profile ? 'PROFILE' : 'EMAIL');
        current();
        const body = reply.status === 200 ? reply.body : undefined;
        const step = profile ? abemaProfileCheck(this.core, abemaProfileResult(this.core, reply.status, body), record.userId) :
          abemaEmailCheck(this.core, abemaEmailResult(this.core, reply.status, body));
        requireVerified(this.core, step);
      }
      // Another sign-in or Forget meanwhile.
      const now = await this.host.read(instanceId).catch(() => null);
      if (!now || !this.host.follows(instanceId, record, now)) throw new AbemaAccountError('CANCELLED');
      current();
      let deviceId: string;
      try { deviceId = this.core.abemaBearerDeviceId(record.bearer, record.userId, record.expiresAtMs, this.clock.now()); }
      catch { throw new AbemaAccountError('REFUSED'); }
      this.last.set(instanceId, Math.max(this.last.get(instanceId) ?? 0, this.clock.now()));
      // The media token, as the page's guest asks for its own (Android's
      // bootstrap asks with the account's bearer).
      const reply = await this.get(instanceId, tokenUrl, record.bearer, signal, deadline, 'MEDIA_TOKEN', anyBody(this.bytes('mediaToken')));
      current();
      if (reply.status !== 200 || reply.body === undefined) return { kind: 'failed', failure: reply.status === 401 || reply.status === 403 ? 'refused' : 'temporary' };
      let mediaToken: string;
      try { mediaToken = this.core.revealAbemaBootstrapMediaToken(reply.body); } catch { throw new AbemaAccountError('REFUSED'); }
      if (this.leases.size >= MAXIMUM_LEASES) throw new AbemaAccountError('REFUSED');
      const lease: Lease = { id: randomUUID(), instanceId, record, mediaToken, ended: false, abort: new AbortController(), checking: false, ended$: ended };
      this.leases.set(lease.id, lease); this.arm();
      this.log([['phase', 'PLAYBACK_ACCOUNT'], ['outcome', 'ACCOUNT']]);
      return { kind: 'account', lease: lease.id, userId: record.userId, deviceId, mediaToken };
    } catch (error) {
      const category = failure(error);
      this.log([['phase', 'PLAYBACK_ACCOUNT'], ['outcome', 'FAILED'], ['failure', category]]);
      return { kind: 'failed', failure: category };
    }
  }

  private bytes(operation: AbemaRequestOperation): number {
    const limit = this.core.abemaResponseBytes(operation);
    if (limit === null || limit === undefined) throw new AbemaAccountError('REFUSED');
    return limit;
  }
  private lease(id: string): Lease {
    const lease = typeof id === 'string' ? this.leases.get(id) : undefined;
    if (!lease || lease.ended) throw new AbemaAccountError('CANCELLED');
    return lease;
  }
  // One of the lease's bearer reads: ABEMA's status and, for 200, its body.
  private async read(lease: Lease, url: string, operation: AbemaRequestOperation, phase: string): Promise<AbemaPlaybackReply> {
    try {
      const reply = await this.get(lease.instanceId, url, lease.record.bearer, lease.abort.signal, this.clock.now() + this.requestMs, phase,
        anyBody(this.bytes(operation)));
      if (lease.ended) return { ok: false };
      return reply.status === 200 && reply.body !== undefined ? { ok: true, body: reply.body } : { ok: false, status: reply.status };
    } catch { return { ok: false }; }
  }

  // An episode's program, read with the account's bearer (Android's
  // bootstrap reads it so); the page's guest rules read the answer.
  async program(id: string, episodeId: string): Promise<AbemaPlaybackReply> {
    const lease = this.lease(id);
    if (typeof episodeId !== 'string' || !this.core.abemaIdentityValid('episode', episodeId)) throw new AbemaAccountError('REFUSED');
    const url = this.core.abemaRequestUrl({ kind: 'program', episodeId });
    if (url === null || url === undefined) throw new AbemaAccountError('REFUSED');
    return this.read(lease, url, 'program', 'PROGRAM');
  }

  // A broadcast slot with the account (#1813): its profile is read again for
  // its subscriptions, which the core makes the slot's Premium and Chase
  // receipts, then the slot is read with them, as Android's bootstrap reads
  // it, and its source mode is selected. Android's picker plays a slot
  // continuously: on air, its channel. A refused or inconclusive profile
  // fails the feed as not verified; it never plays as a guest.
  async slot(id: string, channelId: string, slotId: string): Promise<AbemaPlaybackSlot> {
    const lease = this.lease(id);
    if (lease.slot || typeof channelId !== 'string' || typeof slotId !== 'string' || !this.core.abemaIdentityValid('slot', `${channelId}/${slotId}`))
      throw new AbemaAccountError('REFUSED');
    const record = lease.record, beganWall = this.clock.now(), beganElapsed = Math.floor(this.clock.elapsed());
    const readiness = beganElapsed + this.requestMs * 2;
    let profile = null, chaseIds: string[] = [];
    try {
      const reply = await this.get(lease.instanceId, abemaProfileUrl(this.core, record.userId), record.bearer, lease.abort.signal,
        beganWall + this.requestMs, 'SLOT_PROFILE');
      if (lease.ended) return { ok: false, failure: 'cancelled' };
      if (reply.status === 200 && reply.body !== undefined) {
        const now = this.clock.now();
        profile = this.core.abemaSubscriptionProfile(reply.body, record.userId, now) ?? null;
        chaseIds = this.core.revealAbemaSubscriptionChaseIds(reply.body, record.userId, now);
      }
    } catch (error) { return { ok: false, failure: failure(error) }; }
    const start = this.core.abemaSlotAccountStart(profile, chaseIds, { run: 1, beganWall, beganElapsed, readinessDeadline: readiness,
      playbackDeadline: Number.MAX_SAFE_INTEGER }, true, this.clock.now(), Math.floor(this.clock.elapsed()));
    if (start.kind === 'failed') return { ok: false, failure: start.failure };
    const url = this.core.abemaRequestUrl({ kind: 'slot', slotId });
    if (url === null || url === undefined) throw new AbemaAccountError('REFUSED');
    const answer = await this.read(lease, url, 'slot', 'SLOT');
    if (!answer.ok) return answer;
    let plan: ReturnType<AbemaPlaybackCore['abemaAccountSlotPlan']>;
    try { plan = this.core.abemaAccountSlotPlan(answer.body, channelId, slotId, true, start.account, this.clock.now()); }
    catch (error) {
      const kind = (error as { detail?: { kind?: unknown } } | null)?.detail?.kind;
      return { ok: false, refusal: { kind: typeof kind === 'string' ? kind : 'invalidResponse' } };
    }
    if (plan.kind === 'notStarted') return { ok: false, refusal: { kind: 'notStarted', startMs: plan.startMs } };
    // Continuous playback never selects Chase; the guest's rule refuses one
    // without a notice.
    if (plan.kind === 'chase') return { ok: false, refusal: { kind: 'chase' } };
    const mode: AbemaSlotMode = plan.kind === 'linear' ? 'linear' : 'ordinary';
    const selected = this.core.abemaSlotAuthoritySelect(start.authority, mode, true, this.clock.now(), Math.floor(this.clock.elapsed()));
    if (selected.refusal !== null && selected.refusal !== undefined) return { ok: false, failure: 'notVerified' };
    lease.slot = { channelId, slotId, authority: selected.authority, account: start.account };
    if (plan.kind === 'linear') return { ok: true, plan: { kind: 'linear' } };
    // A catch-up ends with its Premium.
    return { ok: true, plan: { kind: 'catchUp', playlists: plan.playlists,
      expiresAtMs: this.core.abemaSlotAvailableUntil(selected.authority, plan.expiresAtMs) } };
  }

  // Whether the lease still allows its feed: its account is still the saved
  // one (or a renewal's same-account successor), accepted no later than now
  // and not expired, and a slot's Premium still holds (Android's account
  // monitor and checkAuthorization). Forget, another sign-in or the expiry end it.
  private async held(lease: Lease): Promise<boolean> {
    let saved: StoredAbemaAccount | null;
    try { saved = await this.host.read(lease.instanceId); } catch { return false; }
    if (lease.ended || !saved || !this.host.follows(lease.instanceId, lease.record, saved)) return false;
    const now = this.clock.now();
    if (!this.usable(lease.instanceId, saved, now)) return false;
    lease.record = saved;
    this.last.set(lease.instanceId, Math.max(this.last.get(lease.instanceId) ?? 0, now));
    if (lease.slot) {
      const check = this.core.abemaSlotAuthorityCheck(lease.slot.authority, true, now, Math.floor(this.clock.elapsed()));
      lease.slot.authority = check.authority;
      if (check.refusal !== null && check.refusal !== undefined) return false;
    }
    return true;
  }
  // Main checks every lease at the core's authorization cadence (5 s).
  private arm() {
    if (this.timer !== undefined || this.closed) return;
    this.timer = this.clock.setInterval(() => { void this.checkAll(); }, this.core.playbackLimits().authorizationPollMs);
  }
  async checkAll(): Promise<void> {
    await Promise.all([...this.leases.values()].map(async lease => {
      if (lease.checking || lease.ended) return;
      lease.checking = true;
      // A check that cannot decide ends the lease.
      try { if (!await this.held(lease)) this.end(lease, true); } catch { this.end(lease, true); } finally { lease.checking = false; }
    }));
  }
  // Whether the lease is still held, for the page.
  current(id: string): boolean { const lease = typeof id === 'string' ? this.leases.get(id) : undefined; return !!lease && !lease.ended; }
  private end(lease: Lease, tell: boolean) {
    if (lease.ended) return;
    lease.ended = true; lease.abort.abort(); this.leases.delete(lease.id);
    lease.mediaToken = '';
    if (tell) { this.log([['phase', 'PLAYBACK_ACCOUNT'], ['outcome', 'ENDED']]); try { lease.ended$(lease.id); } catch {} }
    if (!this.leases.size && this.timer !== undefined) { this.clock.clearInterval(this.timer); this.timer = undefined; }
  }
  // The feed closed: its lease ends without a notice.
  release(id: string): boolean {
    const lease = typeof id === 'string' ? this.leases.get(id) : undefined;
    if (lease) this.end(lease, false);
    return !!lease;
  }
  // The page that held these leases went away.
  releaseAll(owner: (lease: string) => void): void { for (const lease of [...this.leases.values()]) if (lease.ended$ === owner) this.end(lease, false); }
  close(): void { this.closed = true; for (const lease of [...this.leases.values()]) this.end(lease, false); }
}
