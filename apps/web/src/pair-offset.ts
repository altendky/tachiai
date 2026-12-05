// Remembered pair offsets (#897), ported from Android's PairOffsetSession
// (presentation/PairOffsetPreference.kt), with the shared model's pair key
// (Android's PairOffsetIdentity, #991), and the Timing
// panel's offset readback (NativePairViewer.refreshPairOffset), with
// PairOffsetRetryEstimate's retry fallback and PairOffsetDeviationGuard's
// moved-feed recovery (the core's rules). The browser has no timeline
// evidence, so only the seconds offset or the retry estimate is applied here;
// a saved correspondence is kept unchanged until a new manual adjustment
// replaces it, as on Android.
import { MAX_PAIR_OFFSET_MS, validPairOffsetMs, type PairOffsetCorrespondence, type PairOffsetLegacyKey, type PairOffsetPreference } from './pair-offset-record';
import type { Observation, TimingCore } from './player';
import type { PairOffsetDeviationEvent, PairOffsetDeviationState, TimingSample } from '../../../build/core/web/tachiai_core_web.js';
import type { TachiaiModel } from './app-model';
import type { PairOffsetFeed as ModelPairOffsetFeed, Resource } from '../../../build/core/node/tachiai_model_web.js';
import { loadAppModel } from './app-model-loader';

// One feed of a pair, as its key identifies it: the provider instance and the
// played resource, with the intent as the setup spells it.
export interface PairOffsetFeed {
  instanceId: string;
  providerId: string;
  resourceKind: string;
  identity: string;
  intent: string;
}

const negate = (value: number) => value === 0 ? 0 : -value;
// An intent the model does not know is its `unsupported`, which it refuses to key.
const INTENTS = ['channel', 'broadcast', 'video', 'collection'];
const modelIntent = (intent: string): Resource['intent'] => INTENTS.includes(intent.toLowerCase()) ?
  { kind: intent.toLowerCase() } as Resource['intent'] : { kind: 'unsupported', token: intent };
const modelFeed = (feed: PairOffsetFeed): ModelPairOffsetFeed => ({ instance: feed.instanceId, provider: feed.providerId,
  resource: { kind: feed.resourceKind, identity: feed.identity, intent: modelIntent(feed.intent) } });

// Contains only a hash and orientation. Titles, local item ids, routes,
// authorization and signed sources never contribute to this durable identity.
export class PairOffsetIdentity {
  private constructor(readonly key: string, private readonly reversed: boolean, readonly legacy?: PairOffsetLegacyKey) {}

  // The shared model's key, with Android's playback kinds (#991), and the
  // web's former key when it differs. A feed the model cannot key (a
  // collection, an unsupported intent or a malformed resource) is refused.
  static forFeeds(model: TachiaiModel, a: PairOffsetFeed, b: PairOffsetFeed): PairOffsetIdentity {
    const identity = model.pairOffsetFeedsIdentity(modelFeed(a), modelFeed(b));
    const legacy = model.pairOffsetLegacyWebIdentity(modelFeed(a), modelFeed(b));
    return new PairOffsetIdentity(identity.digest, identity.reversed,
      legacy.digest === identity.digest ? undefined : { key: legacy.digest, reversed: legacy.reversed !== identity.reversed });
  }
  static async forPair(a: PairOffsetFeed, b: PairOffsetFeed): Promise<PairOffsetIdentity> {
    return PairOffsetIdentity.forFeeds(await loadAppModel(), a, b);
  }

  toCanonical(value: number): number | undefined { return this.orient(value); }
  toDisplay(value: number): number | undefined { return this.orient(value); }
  toCanonicalPreference(value: PairOffsetPreference): PairOffsetPreference | undefined { return this.orientPreference(value); }
  toDisplayPreference(value: PairOffsetPreference): PairOffsetPreference | undefined { return this.orientPreference(value); }
  private orient(value: number): number | undefined {
    if (!Number.isSafeInteger(value)) return undefined;
    return this.reversed ? negate(value) : value;
  }
  private orientPreference(value: PairOffsetPreference): PairOffsetPreference | undefined {
    const offsetMs = this.orient(value.offsetMs);
    if (offsetMs === undefined) return undefined;
    const saved = value.correspondence;
    if (!saved) return { offsetMs, enabled: value.enabled };
    const correspondence: PairOffsetCorrespondence = this.reversed ? { aMs: saved.bMs, bMs: saved.aMs, aLive: saved.bLive, bLive: saved.aLive,
      aTimeline: saved.bTimeline, bTimeline: saved.aTimeline, residualMs: negate(saved.residualMs) } : saved;
    return { offsetMs, enabled: value.enabled, correspondence };
  }
}

type Origin = 'STARTUP' | 'MANUAL' | 'TOGGLE' | 'RECOVERY';
export interface PairOffsetCommand {
  readonly id: number; readonly origin: Origin; readonly token: object; readonly deltaMs: number;
  readonly targetEnabled: boolean; readonly targetOffsetMs: number | null; readonly fallbackOffsetMs: number | null;
}
export interface PairOffsetSaveRequest { readonly id: number; readonly preference: PairOffsetPreference }
export interface PairOffsetSessionState {
  preference: PairOffsetPreference | undefined; appliedOffsetMs: number | null; busy: boolean; available: boolean;
  saving: boolean; saved: boolean; message: string | undefined; enabledApplied: boolean;
}
// How a dispatched command ended: settled, refused before any movement, or
// moved without a confirmed result.
export type PairOffsetSettlement = 'completed' | 'refused' | 'uncertain';

const bounded = (...values: (number | null)[]) => values.every(value => value === null || validPairOffsetMs(value));
const same = (first: PairOffsetPreference | undefined, second: PairOffsetPreference | undefined) =>
  JSON.stringify(first ?? null) === JSON.stringify(second ?? null);

// One viewer's intended correction relative to its first prepared pair. The
// owner serializes calls; a save request contains an already settled preference.
export class PairOffsetSession {
  private preference: PairOffsetPreference | undefined;
  private persisted: PairOffsetPreference | undefined;
  private token: object | undefined;
  private boundOnce = false;
  private startupAttempted = false;
  private restartAttempted = false;
  private applied: number | null = null;
  private enabledTarget: number | null = null;
  private enabledApplied = false;
  private command: PairOffsetCommand | undefined;
  private nextId = 0;
  private message: string | undefined;
  pendingSave: PairOffsetSaveRequest | undefined;

  constructor(initial: PairOffsetPreference | undefined) { this.preference = this.persisted = initial; }

  get state(): PairOffsetSessionState {
    return { preference: this.preference, appliedOffsetMs: this.applied, busy: this.command !== undefined || this.pendingSave !== undefined,
      available: this.token !== undefined && this.applied !== null && this.command === undefined && this.pendingSave === undefined,
      saving: this.pendingSave !== undefined, saved: same(this.preference, this.persisted), message: this.message,
      enabledApplied: this.enabledApplied };
  }
  bound(token: object): boolean { return this.token === token; }

  // The first binding's applied offset is zero, or a resumed pair's
  // displacement (null: unknown); a later one is unknown. True for the first.
  bind(token: object, baselineMs: number | null = 0): boolean {
    if (this.token === token) return false;
    const first = !this.boundOnce;
    this.token = token; this.boundOnce = true;
    this.command = undefined; this.enabledTarget = null; this.enabledApplied = false;
    this.restartAttempted = false;
    this.applied = first ? baselineMs : null;
    if (!first) { this.startupAttempted = true; this.message = 'Offset baseline changed; saved preference retained.'; }
    return first;
  }
  invalidate(token: object, reason = 'Offset baseline is unavailable; saved preference retained.'): void {
    if (this.token !== token) return;
    this.applied = null; this.command = undefined; this.startupAttempted = true; this.enabledApplied = false;
    this.message = reason;
  }
  unbind(reason = 'Offset baseline changed; saved preference retained.'): void {
    this.token = undefined; this.applied = null; this.command = undefined; this.enabledApplied = false;
    this.startupAttempted = true; this.message = reason;
  }
  skipStartup(): void {
    this.startupAttempted = true;
    this.restartAttempted = true;
    if (this.command?.origin === 'STARTUP') this.command = undefined;
  }

  private plan(token: object, origin: Origin, deltaMs: number, enabled: boolean, target: number | null,
    fallback: number | null = target): PairOffsetCommand | undefined {
    if (this.token !== token) return undefined;
    if (this.pendingSave) { this.message = 'Wait for the pair offset to finish saving.'; return undefined; }
    if (!bounded(deltaMs, target, fallback)) { this.message = 'Offset exceeds the supported range.'; return undefined; }
    this.message = undefined;
    return this.command = { id: ++this.nextId, origin, token, deltaMs, targetEnabled: enabled, targetOffsetMs: target, fallbackOffsetMs: fallback };
  }

  planStartup(token: object): PairOffsetCommand | undefined {
    if (this.token !== token || this.startupAttempted || this.command) return undefined;
    this.startupAttempted = true;
    const desired = this.preference, current = this.applied;
    if (!desired || current === null || !desired.enabled) return undefined;
    const target = desired.offsetMs, delta = target - current;
    // No seek is needed when the pair already holds the offset.
    if (delta === 0) return undefined;
    return this.plan(token, 'STARTUP', delta, true, target);
  }

  // After a feed retry: the last playing relationship, else the saved seconds
  // estimate. The browser has no timeline evidence for the marked timestamps.
  // A replacement still destroys the reversible scalar baseline; an estimate
  // never becomes a new saved measurement.
  planRestart(token: object, fallbackCorrectionMs?: number): PairOffsetCommand | undefined {
    if (this.token !== token || this.restartAttempted || this.applied !== null || this.command || this.pendingSave) return undefined;
    const desired = this.preference?.enabled ? this.preference : undefined;
    if (!desired) return undefined;
    this.restartAttempted = true;
    return this.plan(token, 'STARTUP', fallbackCorrectionMs ?? desired.offsetMs, true, null, desired.offsetMs);
  }

  // Restores the applied relationship after a feed moved on its own. Only an
  // already settled, enabled offset with nothing pending can be recovered;
  // the saved preference and its correspondence never change.
  planRecovery(token: object, deltaMs: number): PairOffsetCommand | undefined {
    if (this.token !== token || !this.enabledApplied || this.command || this.pendingSave || deltaMs === 0) return undefined;
    const target = this.applied;
    return this.plan(token, 'RECOVERY', deltaMs, true, target, target ?? this.preference?.offsetMs ?? null);
  }

  planManual(token: object, deltaMs: number): PairOffsetCommand | undefined {
    if (this.token !== token) return undefined;
    this.startupAttempted = true; // A user action supersedes an unstarted restore.
    this.restartAttempted = true;
    if (this.command) {
      if (this.command.origin === 'STARTUP') this.command = undefined;
      else { this.interrupt(); return undefined; }
    }
    const target = this.applied === null ? null : this.applied + deltaMs;
    if (target !== null && !validPairOffsetMs(target)) { this.message = 'Offset exceeds the supported range.'; return undefined; }
    return this.plan(token, 'MANUAL', deltaMs, true, target);
  }

  planToggle(token: object, enabled: boolean): PairOffsetCommand | undefined {
    if (this.token !== token) return undefined;
    this.startupAttempted = true;
    this.restartAttempted = true;
    if (this.interrupt()) return undefined;
    const desired = this.preference;
    if (!desired) { this.message = 'Adjust timing or mark an event before saving an offset.'; return undefined; }
    const current = this.applied;
    if (current === null) { this.message = 'Offset baseline is unknown; automatic reversal is unavailable.'; return undefined; }
    const target = enabled ? this.enabledTarget ?? desired.offsetMs : 0;
    return this.plan(token, 'TOGGLE', target - current, enabled, target);
  }

  private interrupt(): boolean {
    if (!this.command) return false;
    this.applied = null; this.enabledApplied = false; this.command = undefined;
    this.message = 'Wait for the current playback adjustment; its result is unconfirmed.';
    return true;
  }

  settle(value: PairOffsetCommand, result: PairOffsetSettlement): void {
    if (this.command !== value || this.token !== value.token) return;
    if (result === 'completed') { this.complete(value); return; }
    if (result === 'uncertain') { this.applied = null; this.enabledApplied = false; }
    this.command = undefined;
    this.message = this.applied === null ? 'Offset change could not be confirmed; saved preference retained.'
      : 'Offset adjustment is unavailable in the current playback window.';
  }

  private complete(value: PairOffsetCommand): void {
    this.applied = value.targetOffsetMs; this.command = undefined;
    // The same relationship as before the feed moved; nothing new to save.
    if (value.origin === 'RECOVERY') { this.message = 'Alignment restored after a feed moved on its own; it remains an estimate.'; return; }
    const target = value.targetOffsetMs;
    this.enabledApplied = value.targetEnabled && (target !== null && target !== 0 ||
      value.origin === 'STARTUP' && value.fallbackOffsetMs !== null ||
      value.origin === 'TOGGLE' && this.preference?.correspondence !== undefined);
    if (value.targetEnabled && target !== null) this.enabledTarget = target;
    if (value.origin === 'STARTUP') {
      this.message = target === null ? 'Previous offset reapplied as an estimate; relative offset baseline remains unknown.'
        : 'Saved offset requested for this session; alignment remains an estimate.';
      return;
    }
    if (target === null) { this.message = 'Timing changed, but its unknown baseline cannot be remembered as an offset.'; return; }
    // A toggle keeps the saved value and correspondence; a manual change
    // replaces both (the browser cannot mark a new correspondence).
    this.preference = value.origin === 'TOGGLE' ? { ...this.preference!, enabled: value.targetEnabled } : { offsetMs: target, enabled: true };
    this.pendingSave = { id: ++this.nextId, preference: this.preference };
    this.message = 'Saving pair offset…';
  }

  saveCompleted(id: number, success: boolean): void {
    const request = this.pendingSave;
    if (!request || request.id !== id) return;
    this.pendingSave = undefined;
    if (success) {
      const dropped = this.persisted?.correspondence !== undefined && request.preference.correspondence === undefined;
      this.persisted = request.preference;
      this.message = dropped ? 'Pair offset saved. Mark again to save a timestamp mapping for this timing.' : 'Pair offset saved.';
    } else this.message = 'Offset kept for this session; it could not be saved.';
  }
}

// One feed's playing clock on a monotonic sample timeline, as Android's
// pairOffsetClockPoint: a live feed's distance behind its window end, a
// replay's position. Unrelated provider timestamps are never subtracted.
// Undefined unless the feed is plainly playing.
export interface PairOffsetClockPoint { clockMs: number; sliding: boolean }
export function pairOffsetClockPoint(value: Observation | undefined, nowMs: number): PairOffsetClockPoint | undefined {
  if (!value || !Number.isSafeInteger(nowMs) || nowMs < 0 || value.state !== 'ready' || value.paused || value.seeking) return undefined;
  const position = value.positionMs;
  if (position === undefined || position < 0) return undefined;
  if (!value.live) return { clockMs: position, sliding: false };
  const duration = value.durationMs;
  if (duration === undefined || duration <= 0 || position > duration) return undefined;
  const clockMs = nowMs - (duration - position);
  return Number.isSafeInteger(clockMs) ? { clockMs, sliding: true } : undefined;
}

// The movement that restores a saved A/B relationship (positive advances A).
export function pairOffsetRestoreDeltaMs(savedA: PairOffsetClockPoint, savedB: PairOffsetClockPoint,
  a: PairOffsetClockPoint, b: PairOffsetClockPoint): number | undefined {
  if (a.sliding !== savedA.sliding || b.sliding !== savedB.sliding) return undefined;
  const delta = (b.clockMs - savedB.clockMs) - (a.clockMs - savedA.clockMs);
  return Number.isSafeInteger(delta) && Math.abs(delta) <= MAX_PAIR_OFFSET_MS ? delta : undefined;
}

// Session-only retry fallback (Android's PairOffsetRetryEstimate): the last
// settled, enabled relationship while both feeds played.
export class PairOffsetRetryEstimate {
  private reference: { a: PairOffsetClockPoint; b: PairOffsetClockPoint; sampledMs: number } | undefined;
  // An accepted timing edit supersedes this relationship.
  clear(): void { this.reference = undefined; }
  remember(a: Observation | undefined, b: Observation | undefined, nowMs: number): void {
    const pa = pairOffsetClockPoint(a, nowMs), pb = pairOffsetClockPoint(b, nowMs);
    if (pa && pb) this.reference = { a: pa, b: pb, sampledMs: nowMs };
  }
  correctionMs(a: Observation | undefined, b: Observation | undefined, nowMs: number): number | undefined {
    const saved = this.reference;
    if (!saved || nowMs < saved.sampledMs) return undefined;
    const pa = pairOffsetClockPoint(a, nowMs), pb = pairOffsetClockPoint(b, nowMs);
    return pa && pb ? pairOffsetRestoreDeltaMs(saved.a, saved.b, pa, pb) : undefined;
  }
}

type DeviationCore = Pick<TimingCore, 'pairOffsetDeviationApply' | 'pairOffsetDeviationDefaults' | 'pairOffsetDeviationExhausted' |
  'pairOffsetDeviationStart'>;

// Recovers an applied pair offset after a feed moved on its own, as Android's
// PairOffsetDeviationGuard, with the shared core's rules
// (pair_offset_deviation_apply). After the offset settles, the first steady
// playing sample freezes the A/B relationship; any change of pair, playback
// intent or timing settlement discards it. A correction is recommended only
// when both clocks advanced in step with real time, the relationship moved
// beyond the threshold (3 s, or 10 s for a window-end distance) and stayed
// there for 2 s. Dispatched attempts are at least 15 s apart and at most
// three per ten minutes, for the guard's life (one viewer run). A heuristic
// over player clocks, not proof of content synchronization.
export class PairOffsetDeviationGuard {
  private state: PairOffsetDeviationState;
  private readonly pairs = new WeakMap<object, number>();
  private nextPair = 0;
  constructor(private readonly core: DeviationCore) {
    this.state = core.pairOffsetDeviationStart(core.pairOffsetDeviationDefaults());
  }
  // True once the rolling attempt cap is reached.
  get exhausted(): boolean { return this.core.pairOffsetDeviationExhausted(this.state); }
  // The alignment delta (positive advances A) that restores the frozen
  // relationship, or undefined. `active` is false whenever the offset is not
  // settled and applied or playback is not plainly running.
  observe(pair: object | undefined, intentRevision: number, settlementRevision: number, active: boolean,
    a: TimingSample | null, b: TimingSample | null, nowMs: number): number | undefined {
    return this.apply({ kind: 'observe', pair: pair === undefined ? null : this.pairId(pair), intentRevision, settlementRevision,
      active, a, b, nowMs }) ?? undefined;
  }
  // The caller dispatched a recommended correction; only dispatched attempts
  // count toward the cooldown and cap.
  attempted(nowMs: number): void { this.apply({ kind: 'attempted', nowMs }); }
  private pairId(pair: object): number {
    let id = this.pairs.get(pair);
    if (id === undefined) { id = ++this.nextPair; this.pairs.set(pair, id); }
    return id;
  }
  private apply(event: PairOffsetDeviationEvent): number | null {
    const update = this.core.pairOffsetDeviationApply(this.state, [event]);
    this.state = update.state;
    return update.outcomes[0] ?? null;
  }
}

// What the Timing panel shows, as Android's ViewerPairOffsetReadback.
export interface PairOffsetReadback {
  savedOffsetMs: number | null;
  enabled: boolean;
  appliedOffsetMs: number | null;
  busy: boolean;
  available: boolean;
  message?: string;
  offsetActive?: boolean;
  hasCorrespondence: boolean;
  timelineStatus?: string;
}

// Saved pair offsets. Both reject when storage fails; nothing is replaced then.
// A read given the pair's former key moves a record saved only under it to
// `key`, re-oriented, and returns it.
export interface PairOffsetStore {
  read(key: string, legacy?: PairOffsetLegacyKey): Promise<PairOffsetPreference | null>;
  save(key: string, preference: PairOffsetPreference): Promise<void>;
}
export interface PairOffsets {
  readonly store: PairOffsetStore;
  identity(selected: Readonly<Record<'A' | 'B', string>>): Promise<PairOffsetIdentity>;
}

// One viewer run's offset: the identity and saved value it loaded, and its saves.
export class PairOffsetRun {
  loading = true;
  readFailed = false;
  session: PairOffsetSession | undefined;
  private identity: PairOffsetIdentity | undefined;
  private saveId: number | undefined;
  private closed = false;
  // Android's pairOffsetSkipStartup and pairOffsetBaselineLost, and its retry
  // intent's restore suppression (ViewerRetryIntentPolicy), for this run.
  private skip = false;
  private suppressed = false;
  baselineLost = false;
  readonly estimate = new PairOffsetRetryEstimate();
  constructor(private readonly offsets: PairOffsets, selected: Readonly<Record<'A' | 'B', string>>, private readonly changed: () => void) {
    void this.load(selected);
  }
  private async load(selected: Readonly<Record<'A' | 'B', string>>): Promise<void> {
    try {
      const identity = await this.offsets.identity(selected);
      const saved = await (identity.legacy ? this.offsets.store.read(identity.key, identity.legacy) : this.offsets.store.read(identity.key));
      const preference = saved === null ? undefined : identity.toDisplayPreference(saved);
      if (saved !== null && !preference) throw Error('Invalid pair offset.');
      if (this.closed) return;
      this.identity = identity; this.session = new PairOffsetSession(preference);
    } catch { this.readFailed = true; }
    this.loading = false;
    if (!this.closed) this.changed();
  }
  get busy(): boolean { return this.loading || this.session?.state.busy === true; }
  close(): void { this.closed = true; }

  // An explicit Play, Pause, timing change or toggle supersedes an automatic restore.
  skipStartup(): void { this.skip = true; this.session?.skipStartup(); }
  toggleRequested(enabled: boolean): void { if (!enabled) this.suppressed = true; }
  // A feed retry loses the applied baseline. This fresh explicit retry
  // supersedes older timing actions, unless the offset was turned off.
  retryRequested(): void { this.baselineLost = true; this.skip = this.suppressed; }
  get restartWanted(): boolean { return this.baselineLost && !this.skip; }
  // A new pair of feeds: after a retry its baseline is unknown until restored.
  // A resumed pair starts from its resumed displacement (#655 part 2); when
  // `restores` is false (a replay resumed beside a live feed, 2026-12-02) the
  // saved offset is neither restored at startup nor by a later retry, until
  // a Timing change or toggle applies and saves it.
  bind(token: object, baselineMs: number | null = 0, restores = true): void {
    const session = this.session;
    if (!session) return;
    if (session.bind(token, baselineMs) && !restores) { this.skip = this.suppressed = true; }
    if (this.baselineLost) session.invalidate(token, 'Waiting to restore the previous offset after feed recovery.');
    if (this.skip) session.skipStartup();
  }
  // Back to live, Live returning each feed to its own live point, or Start
  // over moving only a replay (#660, 2026-12-02): the pair no longer holds its
  // applied offset, and nothing restores the saved one in this viewer session.
  baselineDropped(token: object | undefined, reason?: string): void {
    this.skip = this.suppressed = this.baselineLost = true;
    this.estimate.clear(); this.session?.skipStartup();
    if (token) this.session?.invalidate(token, reason);
  }

  // Only settled manual and toggle changes publish a save request.
  saveIfNeeded(): void {
    const session = this.session, identity = this.identity, request = session?.pendingSave;
    if (!session || !identity || !request || this.saveId === request.id || this.closed) return;
    // A newly settled preference supersedes an earlier restore opt-out.
    this.suppressed = !request.preference.enabled;
    const preference = identity.toCanonicalPreference(request.preference);
    if (!preference) { session.saveCompleted(request.id, false); return; }
    this.saveId = request.id;
    void this.offsets.store.save(identity.key, preference).then(() => true, () => false).then(success => {
      if (this.closed || this.session !== session) return;
      session.saveCompleted(request.id, success);
      if (this.saveId === request.id) this.saveId = undefined;
      this.changed();
    });
  }

  readback(bound: boolean): PairOffsetReadback {
    if (this.loading) return { savedOffsetMs: null, enabled: false, appliedOffsetMs: null, busy: true, available: false,
      message: 'Loading pair offset…', hasCorrespondence: false };
    const state = this.session?.state;
    if (!state) return { savedOffsetMs: null, enabled: false, appliedOffsetMs: null, busy: false, available: false,
      message: this.readFailed ? 'Pair offset could not be read; saved data was not replaced.' : 'Waiting for both feeds.', hasCorrespondence: false };
    const correspondence = state.preference?.correspondence !== undefined;
    return { savedOffsetMs: state.preference?.offsetMs ?? null, enabled: state.preference?.enabled === true,
      appliedOffsetMs: state.appliedOffsetMs, busy: state.busy, available: state.available && bound,
      message: state.message ?? (bound ? undefined : 'Waiting for both feeds.'), offsetActive: state.enabledApplied,
      hasCorrespondence: correspondence,
      // The browser has no timeline evidence, so continuity is never verified.
      ...(correspondence ? { timelineStatus: 'Marked timestamps saved. Timeline continuity is unverified. The seconds offset remains a fallback estimate.' } : {}) };
  }
}

// true: turn on, false: turn off, undefined: no action is available.
export function pairOffsetAction(value: PairOffsetReadback): boolean | undefined {
  if (!value.available || value.busy || value.appliedOffsetMs === null) return undefined;
  if (value.offsetActive ?? value.appliedOffsetMs !== 0) return false;
  return value.hasCorrespondence || value.savedOffsetMs !== null && value.savedOffsetMs !== 0 ? true : undefined;
}

function describe(offset: number): string {
  if (offset === 0) return 'no relative advance';
  const seconds = String(Math.abs(offset) / 1000);
  return offset > 0 ? `advance A by ${seconds} s relative to B` : `advance B by ${seconds} s relative to A`;
}

export interface PairOffsetView { toggle: string; on: boolean; stateDescription: string; text: string }
// Android's Timing labels and readback text (NativePairViewer.refreshPairOffset).
export function pairOffsetView(value: PairOffsetReadback): PairOffsetView {
  const on = value.offsetActive ?? (value.appliedOffsetMs !== null && value.appliedOffsetMs !== 0);
  const toggle = on ? 'Offset: On' :
    !value.hasCorrespondence && (value.savedOffsetMs === null || value.savedOffsetMs === 0) ||
      !value.enabled && value.appliedOffsetMs === 0 ? 'Offset: Off' : 'Apply offset';
  const stateDescription = on ? 'Offset applied' : value.appliedOffsetMs === null ? 'Current offset unknown' :
    value.appliedOffsetMs === 0 ? 'Offset off' : 'Offset not applied';
  const lines = [value.savedOffsetMs !== null ? `Offset value: ${describe(value.savedOffsetMs)}.` : 'No offset value to apply.',
    value.appliedOffsetMs === null ? 'Current offset is unknown.' : value.appliedOffsetMs === 0 ? 'No offset applied.' :
      `Applied offset: ${describe(value.appliedOffsetMs)}.`];
  if (value.savedOffsetMs !== null && !on) lines.push('Offset value is retained.');
  if (value.timelineStatus) lines.push(value.timelineStatus);
  if (value.busy) lines.push('Updating offset…');
  else if (!value.available) lines.push('Offset changes are unavailable right now.');
  if (value.message?.trim()) lines.push(value.message);
  return { toggle, on, stateDescription, text: lines.join('\n') };
}
