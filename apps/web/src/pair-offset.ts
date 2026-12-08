// Remembered pair offsets (#897), ported from Android's PairOffsetIdentity
// (presentation/PairOffsetPreference.kt) as the shared model's pair key (#991),
// PairOffsetSession (the core's session engine) and the Timing
// panel's offset readback (NativePairViewer.refreshPairOffset), with
// PairOffsetRetryEstimate's retry fallback and PairOffsetDeviationGuard's
// moved-feed recovery (the core's rules). The browser has no timeline
// evidence, so only the seconds offset or the retry estimate is applied here;
// a saved correspondence is kept unchanged until a new manual adjustment
// replaces it, as on Android.
import type { PairOffsetCorrespondence, PairOffsetLegacyKey, PairOffsetPreference } from './pair-offset-record';
import type { TimingCore } from './player';
import type { PairOffsetDeviationEvent, PairOffsetDeviationState, PairOffsetMessage, PairOffsetPreference as CorePreference,
  PairOffsetReadback as CorePairOffsetReadback, PairOffsetRetryEvent, PairOffsetRetryReference, PairOffsetSessionEvent, PairOffsetSessionOutcome, PairOffsetSessionState as SessionState,
  TimingSample, ViewerRetryIntentEvent, ViewerRetryIntentOutcome, ViewerRetryIntentState } from '../../../build/core/web/tachiai_core_web.js';
import type { TachiaiModel } from './app-model';
import type { PairOffsetFeed as ModelPairOffsetFeed, Resource } from '../../../build/core/node/tachiai_model_web.js';
import { loadAppModel } from './app-model-loader';
import { renderText } from './core-text';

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

type SessionCore = Pick<TimingCore, 'pairOffsetSessionApply' | 'pairOffsetSessionStart' | 'pairOffsetSessionView' |
  'pairOffsetSessionIsCurrent' | 'pairOffsetMessageText'>;
const corePreference = (value: PairOffsetPreference): CorePreference =>
  ({ offsetMs: value.offsetMs, enabled: value.enabled, correspondence: value.correspondence ?? null });
const webPreference = (value: CorePreference): PairOffsetPreference => value.correspondence === null ?
  { offsetMs: value.offsetMs, enabled: value.enabled } : { offsetMs: value.offsetMs, enabled: value.enabled, correspondence: value.correspondence };
// Never a bound pair's id or a command's instance.
const FOREIGN = -1;

// One viewer's intended correction relative to its first prepared pair, as
// Android's PairOffsetSession: the rules are the shared core's (#991), and
// pair tokens and commands cross as ids, the host's own reasons as handles to
// their text. The owner serializes calls; a save request contains an already
// settled preference. The browser has no timeline evidence and settles each
// command itself, so its settlements are the session's only revisions.
export class PairOffsetSession {
  private state_: SessionState;
  private token: object | undefined;
  private pairId = FOREIGN;
  private nextPairId = 0;
  private command: PairOffsetCommand | undefined;
  private commandInstance = FOREIGN;
  private revision = 0;
  private readonly hostReasons = new Map<number, string>();
  private nextReason = 0;

  constructor(private readonly core: SessionCore, initial: PairOffsetPreference | undefined) {
    this.state_ = core.pairOffsetSessionStart(initial ? corePreference(initial) : null);
  }

  get pendingSave(): PairOffsetSaveRequest | undefined {
    const request = this.state_.pendingSave;
    return request ? { id: request.id, preference: webPreference(request.preference) } : undefined;
  }
  get state(): PairOffsetSessionState {
    const view = this.core.pairOffsetSessionView(this.state_);
    return { preference: view.preference ? webPreference(view.preference) : undefined, appliedOffsetMs: view.appliedOffsetMs,
      busy: view.busy, available: view.available, saving: view.saving, saved: view.saved,
      message: view.message === null ? undefined : this.messageText(view.message), enabledApplied: view.enabledApplied };
  }
  // The session's line as the Timing readback shows it, and a host reason's own text.
  get readbackMessage(): PairOffsetMessage | null { return this.state_.message; }
  get hostReasonText(): string {
    const message = this.state_.message;
    return message?.kind === 'hostReason' ? this.hostReasons.get(message.id) ?? '' : '';
  }
  bound(token: object): boolean { return this.token === token; }

  private idOf(token: object): number { return this.token === token ? this.pairId : FOREIGN; }
  private instanceOf(value: PairOffsetCommand): number { return value === this.command ? this.commandInstance : FOREIGN; }
  private apply(event: PairOffsetSessionEvent): PairOffsetSessionOutcome {
    const update = this.core.pairOffsetSessionApply(this.state_, [event]);
    this.state_ = update.state;
    if (this.state_.pair === null) { this.token = undefined; this.pairId = FOREIGN; }
    const current = this.state_.message?.kind === 'hostReason' ? this.state_.message.id : undefined;
    for (const id of [...this.hostReasons.keys()]) if (id !== current) this.hostReasons.delete(id);
    return update.outcomes[0];
  }
  private planned(token: object, event: PairOffsetSessionEvent): PairOffsetCommand | undefined {
    const outcome = this.apply(event);
    const planned = outcome.kind === 'planned' ? outcome.command : null;
    if (!planned) return undefined;
    this.commandInstance = planned.instance;
    return this.command = { id: planned.id, origin: planned.origin.toUpperCase() as Origin, token, deltaMs: planned.deltaMs,
      targetEnabled: planned.targetEnabled, targetOffsetMs: planned.targetOffsetMs, fallbackOffsetMs: planned.fallbackOffsetMs };
  }
  // A host reason: a core message, its default or other text kept here.
  private reason(text: string | PairOffsetMessage | undefined, fallback: PairOffsetMessage): PairOffsetMessage {
    if (typeof text === 'object') return text;
    if (text === undefined || text === this.messageText(fallback)) return fallback;
    const id = ++this.nextReason;
    this.hostReasons.set(id, text);
    return { kind: 'hostReason', id };
  }
  // The core's English, or a host reason's own text.
  private messageText(message: PairOffsetMessage): string {
    const text = this.core.pairOffsetMessageText(message);
    return text ? renderText(text) : message.kind === 'hostReason' ? this.hostReasons.get(message.id) ?? '' : '';
  }

  // The first binding's applied offset is zero, or a resumed pair's
  // displacement (null: unknown); a later one is unknown. True for the first.
  bind(token: object, baselineMs: number | null = 0): boolean {
    if (this.token === token) return false;
    const first = !this.state_.boundOnce, id = ++this.nextPairId;
    this.apply({ kind: 'bind', pair: id, initialAppliedMs: baselineMs });
    this.token = token; this.pairId = id;
    return first;
  }
  invalidate(token: object, reason?: string | PairOffsetMessage): void {
    this.apply({ kind: 'invalidate', pair: this.idOf(token), reason: this.reason(reason, { kind: 'baselineUnavailable' }) });
  }
  unbind(reason?: string): void { this.apply({ kind: 'unbind', reason: this.reason(reason, { kind: 'baselineChanged' }) }); }
  skipStartup(): void { this.apply({ kind: 'skipStartup' }); }

  planStartup(token: object): PairOffsetCommand | undefined {
    return this.planned(token, { kind: 'planStartup', pair: this.idOf(token), beforeRevision: this.revision, timelineCorrectionMs: null });
  }
  // After a feed retry: the last playing relationship, else the saved seconds
  // estimate. A replacement still destroys the reversible scalar baseline; an
  // estimate never becomes a new saved measurement.
  planRestart(token: object, fallbackCorrectionMs?: number): PairOffsetCommand | undefined {
    return this.planned(token, { kind: 'planRestart', pair: this.idOf(token), beforeRevision: this.revision,
      timelineCorrectionMs: null, fallbackCorrectionMs: fallbackCorrectionMs ?? null });
  }
  // Restores the applied relationship after a feed moved on its own.
  planRecovery(token: object, deltaMs: number): PairOffsetCommand | undefined {
    return this.planned(token, { kind: 'planRecovery', pair: this.idOf(token), beforeRevision: this.revision, deltaMs });
  }
  planManual(token: object, deltaMs: number): PairOffsetCommand | undefined {
    return this.planned(token, { kind: 'planManual', pair: this.idOf(token), deltaMs, beforeRevision: this.revision, marked: null });
  }
  planToggle(token: object, enabled: boolean): PairOffsetCommand | undefined {
    return this.planned(token, { kind: 'planToggle', pair: this.idOf(token), enabled, beforeRevision: this.revision, timelineCorrectionMs: null });
  }

  // The browser's result for a command, as Android's dispatch result and its
  // timing settlement.
  settle(value: PairOffsetCommand, result: PairOffsetSettlement): void {
    const instance = this.instanceOf(value);
    if (!this.core.pairOffsetSessionIsCurrent(this.state_, instance)) return;
    if (result !== 'completed') {
      this.apply({ kind: 'dispatched', instance, outcome: result === 'uncertain' ? 'requested' : 'unavailable',
        movementUncertain: result === 'uncertain' });
      return;
    }
    if (value.deltaMs === 0) { this.apply({ kind: 'dispatched', instance, outcome: 'noChange', movementUncertain: false }); return; }
    const before = this.state_.command!.beforeSettlementRevision;
    this.apply({ kind: 'dispatched', instance, outcome: 'requested', movementUncertain: false });
    this.revision = before + 1;
    this.apply({ kind: 'observe', pair: this.pairId, settlementRevision: this.revision, settlementDeltaMs: value.deltaMs, busy: false });
  }

  saveCompleted(id: number, success: boolean): void { this.apply({ kind: 'saveCompleted', id, success }); }
}

// Session-only retry fallback (Android's PairOffsetRetryEstimate): the last
// settled, enabled relationship while both feeds played, from each feed's own
// clock (a live feed's distance behind its window end, a replay's position).
// The rules are the shared core's (#991).
type RetryCore = Pick<TimingCore, 'pairOffsetRetryApply'>;
export class PairOffsetRetryEstimate {
  private reference: PairOffsetRetryReference | null = null;
  constructor(private readonly core: RetryCore) {}
  private apply(event: PairOffsetRetryEvent): number | undefined {
    const update = this.core.pairOffsetRetryApply(this.reference, [event]);
    this.reference = update.state;
    return update.outcomes[0] ?? undefined;
  }
  // An accepted timing edit supersedes this relationship.
  clear(): void { this.apply({ kind: 'clear' }); }
  remember(a: TimingSample | null, b: TimingSample | null, nowMs: number): void { this.apply({ kind: 'remember', a, b, nowMs }); }
  correctionMs(a: TimingSample | null, b: TimingSample | null, nowMs: number): number | undefined {
    return this.apply({ kind: 'correction', a, b, nowMs });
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

// What the Timing panel shows, as Android's ViewerPairOffsetReadback: the
// core's readback, and the host's own line (this session's English).
export interface PairOffsetReadback extends CorePairOffsetReadback { hostText?: string }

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

type IntentCore = Pick<TimingCore, 'viewerRetryIntentApply'>;
// One viewer run's offset: the identity and saved value it loaded, and its saves.
export class PairOffsetRun {
  loading = true;
  readFailed = false;
  session: PairOffsetSession | undefined;
  private identity: PairOffsetIdentity | undefined;
  private saveId: number | undefined;
  private closed = false;
  // Android's pairOffsetSkipStartup and pairOffsetBaselineLost, and the
  // core's retry intent (Android's ViewerRetryIntentPolicy), for this run.
  private skip = false;
  private intent: ViewerRetryIntentState | null = null;
  // Android's automaticPairRestoreWanted: whether the saved offset was
  // applied when a feed first failed, so an automatic retry restores it.
  // A timing action, Play or Pause clears it; a manual retry sets it.
  private incident: boolean | null = null;
  baselineLost = false;
  readonly estimate: PairOffsetRetryEstimate;
  constructor(private readonly core: SessionCore & RetryCore & IntentCore, private readonly offsets: PairOffsets, selected: Readonly<Record<'A' | 'B', string>>,
    private readonly changed: () => void) {
    this.estimate = new PairOffsetRetryEstimate(core);
    void this.load(selected);
  }
  private async load(selected: Readonly<Record<'A' | 'B', string>>): Promise<void> {
    try {
      const identity = await this.offsets.identity(selected);
      const saved = await (identity.legacy ? this.offsets.store.read(identity.key, identity.legacy) : this.offsets.store.read(identity.key));
      const preference = saved === null ? undefined : identity.toDisplayPreference(saved);
      if (saved !== null && !preference) throw Error('Invalid pair offset.');
      if (this.closed) return;
      this.identity = identity; this.session = new PairOffsetSession(this.core, preference);
    } catch { this.readFailed = true; }
    this.loading = false;
    if (!this.closed) this.changed();
  }
  get busy(): boolean { return this.loading || this.session?.state.busy === true; }
  close(): void { this.closed = true; }

  private applyIntent(events: ViewerRetryIntentEvent[]): ViewerRetryIntentOutcome[] {
    const applied = this.core.viewerRetryIntentApply(this.intent, events);
    this.intent = applied.state;
    return applied.outcomes;
  }
  // An explicit Play, Pause, timing change or toggle supersedes an automatic restore.
  // A pair skip keeps the incident's restore, as Android's requestSkip.
  skipStartup(keepsIncident = false): void {
    this.skip = true; this.session?.skipStartup();
    if (!keepsIncident) this.incident = null;
  }
  // Captured once, before either failed feed invalidates the pair.
  feedFailed(): void {
    const state = this.session?.state;
    this.incident ??= state?.preference?.enabled === true && state.enabledApplied;
  }
  toggleRequested(enabled: boolean): void { this.applyIntent([{ kind: 'offsetToggleRequested', enabled }]); }
  // A feed retry loses the applied baseline. This fresh retry supersedes
  // older timing actions, unless the core's retry intent skips the restore
  // (the offset was turned off, a move dropped it, or an automatic retry's
  // incident had no applied offset). The web uses only the intent's skip;
  // its pair's own rules resume playback after a retry. `retry`: an
  // automatic attempt, a manual one (the user's Retry or a waiting check,
  // which sets the incident's restore), or neither (the route engine's
  // reopen to show its failure).
  retryRequested(desiredPlaying: boolean, siblingRequested: boolean, retry?: 'automatic' | 'manual'): void {
    const [outcome] = this.applyIntent([{ kind: 'plan', savedOffsetEnabled: this.session?.state.preference?.enabled === true,
      automaticRestoreOffset: retry === 'automatic' ? this.incident === true : null, incidentRestoreWanted: this.incident,
      desiredPlaying, siblingRequested, explicitPlaybackHeld: false }]);
    this.baselineLost = true;
    const decision = outcome?.kind === 'planned' ? outcome.decision : undefined;
    this.skip = decision?.skipOffsetStartup === true;
    if (retry === 'manual' && decision) this.incident = decision.restoreOffset;
  }
  get startupSkipped(): boolean { return this.skip; }
  // A new pair of feeds: after a retry its baseline is unknown until restored.
  // A resumed pair starts from its resumed displacement (#655 part 2); when
  // `restores` is false (a replay resumed beside a live feed, 2026-12-02) the
  // saved offset is neither restored at startup nor by a later retry, until
  // a Timing change or toggle applies and saves it.
  bind(token: object, baselineMs: number | null = 0, restores = true): void {
    const session = this.session;
    if (!session) return;
    if (session.bind(token, baselineMs) && !restores) { this.skip = true; this.applyIntent([{ kind: 'replayResumeKept' }]); }
    if (this.baselineLost) session.invalidate(token, { kind: 'restoreAfterRecovery' });
    if (this.skip) session.skipStartup();
  }
  // Play resumed a feed alone at its oldest recorded point (#618): the pair
  // no longer holds its applied offset, as on Android.
  resumedFromOldest(token: object | undefined): void {
    this.baselineLost = true;
    if (token) this.session?.invalidate(token, { kind: 'resumedFromOldest' });
  }
  // Back to live, Live returning each feed to its own live point, or Start
  // over moving only a replay (#660, 2026-12-02): the pair no longer holds its
  // applied offset, and nothing restores the saved one in this viewer session.
  baselineDropped(token: object | undefined, event: 'backToLiveDispatched' | 'replayStartedOver', reason?: PairOffsetMessage): void {
    this.skip = this.baselineLost = true; this.incident = null;
    this.applyIntent([{ kind: event }]);
    this.estimate.clear(); this.session?.skipStartup();
    if (token) this.session?.invalidate(token, reason);
  }

  // Only settled manual and toggle changes publish a save request.
  saveIfNeeded(): void {
    const session = this.session, identity = this.identity, request = session?.pendingSave;
    if (!session || !identity || !request || this.saveId === request.id || this.closed) return;
    // A newly settled preference supersedes an earlier restore opt-out.
    this.applyIntent([{ kind: 'settledOffsetPreference', enabled: request.preference.enabled }]);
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
    const none = { savedOffsetMs: null, enabled: false, appliedOffsetMs: null, offsetActive: null, hasCorrespondence: false, timeline: null };
    if (this.loading) return { ...none, busy: true, available: false, message: { kind: 'loading' } };
    const state = this.session?.state;
    if (!state) return { ...none, busy: false, available: false, message: { kind: this.readFailed ? 'readFailed' : 'waitingForFeeds' } };
    const correspondence = state.preference?.correspondence !== undefined, message = this.session!.readbackMessage;
    return { savedOffsetMs: state.preference?.offsetMs ?? null, enabled: state.preference?.enabled === true,
      appliedOffsetMs: state.appliedOffsetMs, busy: state.busy, available: state.available && bound,
      // The session's line, or a host reason's own text.
      message: message === null ? bound ? null : { kind: 'waitingForFeeds' } : message.kind === 'hostReason' ? { kind: 'host' } :
        { kind: 'session', message }, ...(message?.kind === 'hostReason' ? { hostText: this.session!.hostReasonText } : {}),
      offsetActive: state.enabledApplied,
      hasCorrespondence: correspondence,
      // The browser has no timeline evidence, so continuity is never verified.
      timeline: correspondence ? 'unknown' : null };
  }
}

type ViewCore = Pick<TimingCore, 'pairOffsetReadbackView' | 'pairOffsetReadbackText' | 'pairOffsetToggleText' | 'pairOffsetToggleStateText'>;
export interface PairOffsetView { toggle: string; on: boolean; stateDescription: string; text: string;
  // true: turn on, false: turn off, undefined: no action is available.
  action?: boolean }
// Android's Timing labels and readback text, which the shared core decides
// and words (#991).
export function pairOffsetView(core: ViewCore, value: PairOffsetReadback): PairOffsetView {
  const { hostText, ...readback } = value;
  const view = core.pairOffsetReadbackView(readback);
  return { toggle: renderText(core.pairOffsetToggleText(view.toggle)), on: view.on,
    stateDescription: renderText(core.pairOffsetToggleStateText(view.state)),
    text: renderText(core.pairOffsetReadbackText(view.lines, hostText ?? '')), ...(view.action === null ? {} : { action: view.action }) };
}
