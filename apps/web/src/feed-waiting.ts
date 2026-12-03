import { MAX_SCHEDULED_START_MS, type ClockFormat, type FeedFailure } from './feed-failure';

// Waiting for live shows (#587), ported from Android's FeedWaitingState.kt and
// FeedWaitingMessage.kt with the same timings and text.

// A channel can go live at any time; an occurrence (an exact scheduled
// broadcast) cannot start before its start time.
export type FeedWaitingKind = 'channel' | 'occurrence';

// notOpen: the provider isn't opening a channel for viewing (#632).
export interface FeedWaitingSignal { readonly kind: FeedWaitingKind; readonly startEpochMs?: number; readonly notOpen?: boolean }

const validStart = (value: number | undefined) => value === undefined || Number.isSafeInteger(value) && value >= 1 && value <= MAX_SCHEDULED_START_MS;

// Only a provider's own "not live yet" or "live show ended" signals lead to
// waiting. An occurrence (slot or replay) that ended keeps its ended state.
export function feedWaitingSignal(failure: FeedFailure, channel: boolean): FeedWaitingSignal | undefined {
  switch (failure.reason) {
    case 'not-live-yet': return { kind: channel ? 'channel' : 'occurrence',
      ...(validStart(failure.scheduledStartMs) && failure.scheduledStartMs !== undefined ? { startEpochMs: failure.scheduledStartMs } : {}) };
    case 'channel-not-airing': return { kind: 'channel' };
    case 'channel-not-open': return { kind: 'channel', notOpen: true };
    case 'broadcast-ended': return channel ? { kind: 'channel' } : undefined;
    default: return undefined;
  }
}

const retryableStatus = (status: number | undefined) => status === 408 || status === 429 || status !== undefined && status >= 500 && status <= 599;

// Whether a failure observed during a waiting check is a passing problem that
// waiting may ride out. Account, login, route, policy, licensing and cleanup
// refusals need the user and leave waiting at once.
export function transientWhileWaiting(failure: FeedFailure): boolean {
  if (failure.httpStatus === 401 || failure.httpStatus === 403) return false;
  switch (failure.reason) {
    case 'network-failed': case 'preparation-timeout': case 'catalog-unavailable': case 'catalog-rate-limited':
    case 'media-not-found': case 'live-position-failed': case 'live-window-expired': case 'preparation-failed': return true;
    case 'http-rejected': return retryableStatus(failure.httpStatus);
    default: return false;
  }
}

export const feedRateLimited = (failure: FeedFailure) => failure.reason === 'catalog-rate-limited' || failure.httpStatus === 429;

export type FeedWaitingTransientResult = 'waiting' | 'gave-up' | 'not-waiting';

export class FeedWaitingCheck {
  constructor(readonly dueMs: number) {}
}

// Presentation policy only (#587): when to check again, what is known about
// the start, and when to give up after repeated passing failures. The caller
// proves slot, lifecycle and playback ownership before each check. Elapsed
// time schedules checks; wall time only places a known start.
export class FeedWaitingState {
  static readonly CHECK_MS = 60_000;
  static readonly FAST_CHECK_MS = 15_000;
  static readonly START_WINDOW_MS = 120_000;
  static readonly TRANSIENT_BASE_MS = 30_000;
  static readonly TRANSIENT_LIMIT = 5;
  static readonly MAX_BACKOFF_MS = 900_000;

  active = false;
  kind: FeedWaitingKind = 'channel';
  startEpochMs?: number;
  // Whether the latest signal was a channel the provider isn't opening (#632).
  notOpen = false;
  lastCheckedEpochMs?: number;
  // A waiting channel's start from its schedule (#560), not a provider signal:
  // it only times checks like a signalled start, and leaves the pane's first line alone.
  programStartEpochMs?: number;
  // A fresh waiting period may look up a schedule once; later checks don't.
  startLookupNeeded = false;
  // An account failure during waiting sends the next check through the
  // provider's account readiness once (#587, decision 14).
  accountRecheck = false;
  private dueMs?: number;
  private issued?: FeedWaitingCheck;
  private rateLimitStreak = 0;
  private transientStreak = 0;
  // Consecutive failed checks of any passing kind; the give-up count.
  private failedChecks = 0;

  // jitter(bound) returns a whole number in [0, bound].
  constructor(private readonly jitter: (bound: number) => number = bound => Math.floor(Math.random() * (bound + 1))) {}

  private schedule(nowElapsedMs: number, nowEpochMs: number): void {
    const { CHECK_MS, FAST_CHECK_MS, START_WINDOW_MS, TRANSIENT_BASE_MS } = FeedWaitingState;
    const start = this.startEpochMs ?? (this.kind === 'channel' ? this.programStartEpochMs : undefined);
    let interval: number;
    if (start === undefined) interval = CHECK_MS;
    // Approved: no checks before an occurrence's start.
    else if (this.kind === 'occurrence' && nowEpochMs < start) interval = start - nowEpochMs;
    else if (nowEpochMs >= start - START_WINDOW_MS && nowEpochMs <= start + START_WINDOW_MS) interval = FAST_CHECK_MS;
    else if (nowEpochMs < start - START_WINDOW_MS) interval = Math.min(CHECK_MS, start - START_WINDOW_MS - nowEpochMs);
    else if (this.kind === 'occurrence') interval = FAST_CHECK_MS;
    else interval = CHECK_MS;
    if (this.rateLimitStreak > 0) interval = Math.max(interval, this.backoff(CHECK_MS, this.rateLimitStreak));
    if (this.transientStreak > 0) interval = Math.max(interval, this.backoff(TRANSIENT_BASE_MS, this.transientStreak));
    // Jitter only adds, so an occurrence is never checked before its start.
    const bound = Math.floor(interval / 10);
    const spread = Math.min(bound, Math.max(0, Math.floor(this.jitter(bound))));
    this.dueMs = nowElapsedMs + interval + spread;
  }

  private backoff(base: number, streak: number): number {
    return Math.min(base * 2 ** Math.min(10, Math.max(0, streak - 1)), FeedWaitingState.MAX_BACKOFF_MS);
  }

  // A provider said the show isn't live: enter waiting, or stay in it.
  // lookedUp: the check that produced this signal already asked for a
  // schedule, so later checks in this waiting period don't.
  waiting(signal: FeedWaitingSignal, lookedUp: boolean, nowElapsedMs: number, nowEpochMs: number): void {
    if (nowElapsedMs < 0) return;
    this.startLookupNeeded = this.active ? this.startLookupNeeded && !lookedUp : !lookedUp;
    this.active = true; this.kind = signal.kind; this.notOpen = signal.notOpen === true;
    if (signal.startEpochMs !== undefined && validStart(signal.startEpochMs)) this.startEpochMs = signal.startEpochMs;
    this.issued = undefined; this.transientStreak = 0; this.rateLimitStreak = 0; this.failedChecks = 0; this.accountRecheck = false;
    this.lastCheckedEpochMs = nowEpochMs;
    this.schedule(nowElapsedMs, nowEpochMs);
  }

  // The single decision for any feed failure (#587): whether the feed waits.
  // transientAccount: the provider's account check failed temporarily.
  failed(failure: FeedFailure, channel: boolean, lookedUp: boolean, nowElapsedMs: number, nowEpochMs: number,
    transientAccount = false): boolean {
    const signal = feedWaitingSignal(failure, channel);
    if (signal) {
      // A live show that ended didn't ask for the next show's schedule.
      this.waiting(signal, lookedUp && failure.reason !== 'broadcast-ended', nowElapsedMs, nowEpochMs);
      return true;
    }
    if (!this.active) return false;
    if (transientAccount && failure.reason === 'abema-account-unavailable')
      return this.transientFailure(false, nowElapsedMs, nowEpochMs) === 'waiting';
    if (failure.reason === 'abema-account-unavailable' && failure.httpStatus === undefined && !this.accountRecheck) {
      this.accountRecheck = true; this.lastCheckedEpochMs = nowEpochMs; this.recheck(nowElapsedMs); return true;
    }
    if (transientWhileWaiting(failure)) return this.transientFailure(feedRateLimited(failure), nowElapsedMs, nowEpochMs) === 'waiting';
    this.cancel(); return false;
  }

  // A waiting check failed for a passing reason. 'gave-up' after the limit:
  // the caller then shows the failure as it would without waiting.
  transientFailure(rateLimited: boolean, nowElapsedMs: number, nowEpochMs: number): FeedWaitingTransientResult {
    if (!this.active) return 'not-waiting';
    this.issued = undefined;
    this.lastCheckedEpochMs = nowEpochMs;
    if (rateLimited) this.rateLimitStreak++; else { this.transientStreak++; this.rateLimitStreak = 0; }
    if (++this.failedChecks >= FeedWaitingState.TRANSIENT_LIMIT) { this.cancel(); return 'gave-up'; }
    this.schedule(nowElapsedMs, nowEpochMs);
    return 'waiting';
  }

  programStart(epochMs: number | undefined): void {
    if (this.active) this.programStartEpochMs = epochMs !== undefined && validStart(epochMs) ? epochMs : undefined;
  }

  takeDue(nowElapsedMs: number): FeedWaitingCheck | undefined {
    const due = this.dueMs;
    if (due === undefined || !this.active || this.issued || nowElapsedMs < due) return undefined;
    const check = new FeedWaitingCheck(due);
    this.issued = check; this.dueMs = undefined;
    return check;
  }

  current(check: FeedWaitingCheck): boolean { return this.active && this.issued === check; }

  // A check was taken but could not run; try again shortly instead of losing the cadence.
  deferred(check: FeedWaitingCheck, nowElapsedMs: number): void {
    if (this.issued !== check) return;
    this.issued = undefined; this.dueMs = nowElapsedMs + FeedWaitingState.FAST_CHECK_MS;
  }

  // Check again at once without resetting backoff.
  recheck(nowElapsedMs: number): void {
    if (!this.active) return;
    this.issued = undefined; this.dueMs = nowElapsedMs;
  }

  // "Check now": the next ticker pass checks, and the cadence restarts.
  checkNow(nowElapsedMs: number): boolean {
    if (!this.active || this.issued) return false;
    this.dueMs = nowElapsedMs; this.transientStreak = 0; this.rateLimitStreak = 0; this.failedChecks = 0;
    return true;
  }

  // The show is live and the feed prepared.
  started(): void { this.cancel(); }

  cancel(): void {
    this.active = false; this.startEpochMs = undefined; this.programStartEpochMs = undefined; this.lastCheckedEpochMs = undefined;
    this.startLookupNeeded = false; this.dueMs = undefined; this.issued = undefined; this.rateLimitStreak = 0;
    this.transientStreak = 0; this.failedChecks = 0; this.accountRecheck = false; this.kind = 'channel'; this.notOpen = false;
  }
}

// A program from a waiting channel's schedule (#560): the one scheduled now,
// or the next one. Display only; it is not a promise the channel is live.
export interface FeedWaitingProgram { readonly title: string; readonly startEpochMs: number; readonly endEpochMs: number; readonly now: boolean }

export interface FeedWaitingMessageOptions extends ClockFormat { program?: FeedWaitingProgram; notOpen?: boolean }

// A waiting feed's pane text (#587): one brief line, a waiting channel's
// scheduled program when known (#560), then when it was last checked. Times
// use the device's zone and locale.
export function feedWaitingMessage(kind: FeedWaitingKind, startEpochMs: number | undefined, lastCheckedEpochMs: number | undefined,
  nowEpochMs: number, options: FeedWaitingMessageOptions = {}): string {
  const { timeZone, locale } = options;
  const clock = (epochMs: number) => new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone }).format(epochMs);
  const day = (epochMs: number) => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(epochMs);
  const sameDay = (epochMs: number) => day(epochMs) === day(nowEpochMs);
  const weekday = (epochMs: number) => new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone }).format(epochMs);
  // Another local day names the weekday, e.g. "Sat 9:30 PM".
  const moment = (epochMs: number, preposition: string) =>
    sameDay(epochMs) ? `${preposition} ${clock(epochMs)}` : `${weekday(epochMs)} ${clock(epochMs)}`;
  const line = startEpochMs === undefined ? kind !== 'channel' ? 'Waiting for this broadcast to start.' :
    // The provider isn't opening the channel for viewing (#632).
    options.notOpen ? 'This channel isn\'t open for viewing right now. Waiting for it to open.' : 'Waiting for this channel to go live.' :
    startEpochMs > nowEpochMs ? `Not live yet. Starts ${moment(startEpochMs, 'at')} (in ${waitingRemaining(startEpochMs - nowEpochMs)}).` :
      `Not live yet. Should have started ${moment(startEpochMs, 'at')}.`;
  const program = kind === 'channel' ? options.program : undefined;
  const scheduled = !program ? undefined : program.now ?
    `Scheduled now: ${program.title} (until ${sameDay(program.endEpochMs) ? '' : weekday(program.endEpochMs) + ' '}${clock(program.endEpochMs)}).` :
    program.startEpochMs > nowEpochMs ?
      `Next: ${program.title} ${moment(program.startEpochMs, 'at')} (in ${waitingRemaining(program.startEpochMs - nowEpochMs)}).` : undefined;
  return [line, scheduled, lastCheckedEpochMs === undefined ? undefined : `Last checked ${clock(lastCheckedEpochMs)}`]
    .filter(value => value !== undefined).join('\n');
}

// Seconds under a minute, minutes under an hour, hours and minutes under a
// day, then whole hours. Rounded up, so it never reads "in 0 s" early.
export function waitingRemaining(remainingMs: number): string {
  const seconds = Math.floor((remainingMs + 999) / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor((seconds + 59) / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (hours < 24) return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
  return `${Math.floor((minutes + 59) / 60)} h`;
}
