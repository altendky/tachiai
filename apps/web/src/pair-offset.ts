// Remembered pair offsets (#897), ported from Android's PairOffsetIdentity
// (presentation/PairOffsetPreference.kt), PairOffsetSession and the Timing
// panel's offset readback (NativePairViewer.refreshPairOffset). The browser
// has no Mark, timeline evidence, retry estimate or moved-feed recovery, so
// only the seconds offset is applied here; a saved correspondence is kept
// unchanged until a new manual adjustment replaces it, as on Android.
import { validPairOffsetMs, type PairOffsetCorrespondence, type PairOffsetPreference } from './pair-offset-record';

export interface PairOffsetFeed {
  instanceId: string;
  providerId: string;
  resourceKind: string;
  identity: string;
  intent: string;
  kind: 'LIVE' | 'REPLAY';
}

const negate = (value: number) => value === 0 ? 0 : -value;
const utf8 = new TextEncoder();

// The same length-prefixed fields as Java's DataOutputStream.writeInt + write.
function fields(values: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(values.reduce((total, value) => total + 4 + value.length, 0));
  const view = new DataView(result.buffer);
  let offset = 0;
  for (const value of values) { view.setInt32(offset, value.length); result.set(value, offset + 4); offset += 4 + value.length; }
  return result;
}
function compare(first: Uint8Array, second: Uint8Array): number {
  for (let index = 0; index < Math.min(first.length, second.length); index++) {
    if (first[index] !== second[index]) return first[index] - second[index];
  }
  return first.length - second.length;
}

// Contains only a hash and orientation. Titles, local item ids, routes,
// authorization and signed sources never contribute to this durable identity.
export class PairOffsetIdentity {
  private constructor(readonly key: string, private readonly reversed: boolean) {}

  static async forPair(a: PairOffsetFeed, b: PairOffsetFeed): Promise<PairOffsetIdentity> {
    const feed = (value: PairOffsetFeed) => fields([value.instanceId, value.providerId, value.resourceKind, value.identity,
      value.intent, value.kind].map(text => utf8.encode(text)));
    const first = feed(a), second = feed(b);
    // Identical sources cannot reveal an assignment reversal. Keep
    // deterministic A/B slot orientation (+1) for this ambiguous case.
    const reversed = compare(first, second) > 0;
    const bytes = fields([utf8.encode('tachiai:pair-offset:v1'), reversed ? second : first, reversed ? first : second]);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return new PairOffsetIdentity([...digest].map(value => value.toString(16).padStart(2, '0')).join(''), reversed);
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

type Origin = 'STARTUP' | 'MANUAL' | 'TOGGLE';
export interface PairOffsetCommand {
  readonly id: number; readonly origin: Origin; readonly token: object; readonly deltaMs: number;
  readonly targetEnabled: boolean; readonly targetOffsetMs: number | null;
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

  // The first binding's applied offset is zero; a later one is unknown.
  bind(token: object): void {
    if (this.token === token) return;
    const first = !this.boundOnce;
    this.token = token; this.boundOnce = true;
    this.command = undefined; this.enabledTarget = null; this.enabledApplied = false;
    this.applied = first ? 0 : null;
    if (!first) { this.startupAttempted = true; this.message = 'Offset baseline changed; saved preference retained.'; }
  }
  unbind(reason = 'Offset baseline changed; saved preference retained.'): void {
    this.token = undefined; this.applied = null; this.command = undefined; this.enabledApplied = false;
    this.startupAttempted = true; this.message = reason;
  }
  skipStartup(): void {
    this.startupAttempted = true;
    if (this.command?.origin === 'STARTUP') this.command = undefined;
  }

  private plan(token: object, origin: Origin, deltaMs: number, enabled: boolean, target: number | null): PairOffsetCommand | undefined {
    if (this.token !== token) return undefined;
    if (this.pendingSave) { this.message = 'Wait for the pair offset to finish saving.'; return undefined; }
    if (!bounded(deltaMs, target)) { this.message = 'Offset exceeds the supported range.'; return undefined; }
    this.message = undefined;
    return this.command = { id: ++this.nextId, origin, token, deltaMs, targetEnabled: enabled, targetOffsetMs: target };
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

  planManual(token: object, deltaMs: number): PairOffsetCommand | undefined {
    if (this.token !== token) return undefined;
    this.startupAttempted = true; // A user action supersedes an unstarted restore.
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
    const target = value.targetOffsetMs;
    this.enabledApplied = value.targetEnabled && (target !== null && target !== 0 || value.origin === 'STARTUP' ||
      value.origin === 'TOGGLE' && this.preference?.correspondence !== undefined);
    if (value.targetEnabled && target !== null) this.enabledTarget = target;
    if (value.origin === 'STARTUP') {
      this.message = 'Saved offset requested for this session; alignment remains an estimate.';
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
export interface PairOffsetStore {
  read(key: string): Promise<PairOffsetPreference | null>;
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
  constructor(private readonly offsets: PairOffsets, selected: Readonly<Record<'A' | 'B', string>>, private readonly changed: () => void) {
    void this.load(selected);
  }
  private async load(selected: Readonly<Record<'A' | 'B', string>>): Promise<void> {
    try {
      const identity = await this.offsets.identity(selected);
      const saved = await this.offsets.store.read(identity.key);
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

  // Only settled manual and toggle changes publish a save request.
  saveIfNeeded(): void {
    const session = this.session, identity = this.identity, request = session?.pendingSave;
    if (!session || !identity || !request || this.saveId === request.id || this.closed) return;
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

