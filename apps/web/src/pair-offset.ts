// Remembered pair offsets (#897), ported from Android's PairOffsetIdentity
// (presentation/PairOffsetPreference.kt) as the shared model's pair key (#991),
// PairOffsetSession (the core's session engine) and the Timing
// panel's offset readback (NativePairViewer.refreshPairOffset), with
// PairOffsetRetryEstimate's retry fallback and PairOffsetDeviationGuard's
// moved-feed recovery (the core's rules). The browser has no timeline
// evidence, so only the seconds offset or the retry estimate is applied here;
// a saved correspondence is kept unchanged until a new manual adjustment
// replaces it, as on Android.
import type { PairOffsetLegacyKey, PairOffsetPreference } from './pair-offset-record';
import type { TimingCore } from './player';
import type { PairOffsetBaselineDrop, PairOffsetDeviationEvent, PairOffsetDeviationState, PairOffsetMessage, PairOffsetPreference as CorePreference,
  PairOffsetReadback as CorePairOffsetReadback, PairOffsetRetryEvent, PairOffsetRetryReference, PairOffsetRunEvent, PairOffsetRunState,
  PairOffsetSessionEvent, PairOffsetSessionOutcome, PairOffsetSessionState as SessionState, PairOffsetSessionView,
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
  toCanonicalPreference(core: OrientCore, value: PairOffsetPreference): PairOffsetPreference | undefined {
    return this.orientPreference(core, value);
  }
  toDisplayPreference(core: OrientCore, value: PairOffsetPreference): PairOffsetPreference | undefined {
    return this.orientPreference(core, value);
  }
  private orient(value: number): number | undefined {
    if (!Number.isSafeInteger(value)) return undefined;
    return this.reversed ? negate(value) : value;
  }
  // The shared core's orientation, as Android's (#1495): a reversed pair
  // negates the offset and residual and swaps the marked feeds.
  private orientPreference(core: OrientCore, value: PairOffsetPreference): PairOffsetPreference | undefined {
    if (!Number.isSafeInteger(value.offsetMs)) return undefined;
    const oriented = core.pairOffsetOrient(corePreference(value), this.reversed);
    return oriented ? webPreference(oriented) : undefined;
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
type OrientCore = Pick<TimingCore, 'pairOffsetOrient'>;
const corePreference = (value: PairOffsetPreference): CorePreference =>
  ({ offsetMs: value.offsetMs, enabled: value.enabled, correspondence: value.correspondence ?? null });
const webPreference = (value: CorePreference): PairOffsetPreference => value.correspondence === null ?
  { offsetMs: value.offsetMs, enabled: value.enabled } : { offsetMs: value.offsetMs, enabled: value.enabled, correspondence: value.correspondence };
// Never a bound pair's id or a command's instance.
const FOREIGN = -1;

// One viewer's intended correction relative to its first prepared pair, as
// Android's PairOffsetSession: the rules are the shared core's (#991), and
// pair tokens and commands cross as ids, and the host's own reasons as
// handles to their text. The owner serializes calls; a save request contains
// an already settled preference. The browser has no timeline evidence and
// settles each command itself, so its settlements are the session's only
// revisions.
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
  // The core's view of the session, for the run's readback (#1557).
  get view(): PairOffsetSessionView { return this.core.pairOffsetSessionView(this.state_); }
  get state(): PairOffsetSessionState {
    const view = this.view;
    return { preference: view.preference ? webPreference(view.preference) : undefined, appliedOffsetMs: view.appliedOffsetMs,
      busy: view.busy, available: view.available, saving: view.saving, saved: view.saved,
      message: view.message === null ? undefined : this.messageText(view.message), enabledApplied: view.enabledApplied };
  }
  bound(token: object): boolean { return this.token === token; }
  // A host reason's own text, for the Timing readback.
  get hostReasonText(): string {
    const message = this.state_.message;
    return message?.kind === 'hostReason' ? this.hostReasons.get(message.id) ?? '' : '';
  }

  private idOf(token: object): number { return this.token === token ? this.pairId : FOREIGN; }
  private instanceOf(value: PairOffsetCommand): number { return value === this.command ? this.commandInstance : FOREIGN; }
  private apply(event: PairOffsetSessionEvent): PairOffsetSessionOutcome {
    const update = this.core.pairOffsetSessionApply(this.state_, [event]);
    this.state_ = update.state;
    if (this.state_.pair === null) { this.token = undefined; this.pairId = FOREIGN; }
    const message = this.state_.message, current = message?.kind === 'hostReason' ? message.id : undefined;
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
  // The host's own text, kept here under a handle the core shows.
  private hostReason(text: string): PairOffsetMessage {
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
  invalidate(token: object, reason: PairOffsetMessage = { kind: 'baselineUnavailable' }): void {
    this.apply({ kind: 'invalidate', pair: this.idOf(token), reason });
  }
  unbind(reason: PairOffsetMessage = { kind: 'baselineChanged' }): void { this.apply({ kind: 'unbind', reason }); }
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

  // Play canceled the held command, as Android's cancelPending. A command the
  // feeds are still held for had its seeks accepted; the browser otherwise
  // reports that as it settles.
  cancelPending(token: object): void {
    if (this.core.pairOffsetSessionIsCurrent(this.state_, this.commandInstance))
      this.apply({ kind: 'dispatched', instance: this.commandInstance, outcome: 'requested', movementUncertain: false });
    this.apply({ kind: 'cancelPending', pair: this.idOf(token), reason: { kind: 'adjustmentCanceled' } });
  }

  saveCompleted(id: number, success: boolean): void { this.apply({ kind: 'saveCompleted', id, success }); }

  // #618: a command that builds a delay was accepted as it began building,
  // as Android's dispatched REQUESTED; it settles once the build is applied.
  buildStarted(value: PairOffsetCommand): void {
    const instance = this.instanceOf(value);
    if (this.core.pairOffsetSessionIsCurrent(this.state_, instance))
      this.apply({ kind: 'dispatched', instance, outcome: 'requested', movementUncertain: false });
  }
  // #618: the build was applied: the pair's next timing settlement, with the
  // build's movement, which a Timing step during the build may have changed.
  buildCompleted(token: object, settlementDeltaMs: number): void {
    const command = this.state_.command;
    if (!command || this.idOf(token) === FOREIGN) return;
    this.revision = command.beforeSettlementRevision + 1;
    this.apply({ kind: 'observe', pair: this.pairId, settlementRevision: this.revision, settlementDeltaMs, busy: false });
  }
  // #618: a building delay ended before it was applied. A restored feed is
  // back in its previous relationship, so the applied offset is unchanged;
  // otherwise its baseline is unknown. `reason` is the build's own status
  // line, shown as the host's text.
  delayBuildEnded(token: object, restored: boolean, reason: string): void {
    this.apply({ kind: 'delayBuildEnded', pair: this.idOf(token), restored, reason: this.hostReason(reason) });
  }
  // #618: a saved-offset restore that has to build delay can't while a feed
  // is still paused at startup. It is not attempted yet: it is planned again
  // once both feeds play.
  deferRestore(value: PairOffsetCommand): void { this.apply({ kind: 'deferRestore', instance: this.instanceOf(value) }); }
  // #618: a Timing step while a delay builds adjusts the build, so the
  // pending command requests that much more or less.
  adjustPending(token: object, extraDeltaMs: number): boolean {
    const outcome = this.apply({ kind: 'adjustPending', pair: this.idOf(token), extraDeltaMs });
    return outcome.kind === 'adjusted' && outcome.accepted;
  }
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
type RunCore = Pick<TimingCore, 'pairOffsetRunStart' | 'pairOffsetRunApply' | 'pairOffsetRunReadback'>;
// One viewer run's offset: the identity and saved value it loaded, and its saves.
// Its flags (loading, a read failure, the superseded startup restore, the
// lost baseline and the incident's restore) are the shared core's run, as
// Android's (#1557); the core's retry intent is Android's ViewerRetryIntentPolicy.
export class PairOffsetRun {
  session: PairOffsetSession | undefined;
  private state: PairOffsetRunState;
  private identity: PairOffsetIdentity | undefined;
  private saveId: number | undefined;
  private closed = false;
  private intent: ViewerRetryIntentState | null = null;
  // The pair the session holds, for the run's invalidations.
  private token: object | undefined;
  readonly estimate: PairOffsetRetryEstimate;
  constructor(private readonly core: SessionCore & RetryCore & IntentCore & OrientCore & RunCore, private readonly offsets: PairOffsets,
    selected: Readonly<Record<'A' | 'B', string>>, private readonly changed: () => void) {
    this.state = core.pairOffsetRunStart(true);
    this.estimate = new PairOffsetRetryEstimate(core);
    void this.load(selected);
  }
  private async load(selected: Readonly<Record<'A' | 'B', string>>): Promise<void> {
    let read = true;
    try {
      const identity = await this.offsets.identity(selected);
      const saved = await (identity.legacy ? this.offsets.store.read(identity.key, identity.legacy) : this.offsets.store.read(identity.key));
      const preference = saved === null ? undefined : identity.toDisplayPreference(this.core, saved);
      if (saved !== null && !preference) throw Error('Invalid pair offset.');
      if (this.closed) return;
      this.identity = identity; this.session = new PairOffsetSession(this.core, preference);
    } catch { read = false; }
    this.apply({ kind: 'loaded', read });
    if (!this.closed) this.changed();
  }
  get loading(): boolean { return this.state.loading; }
  get busy(): boolean { return this.loading || this.session?.state.busy === true; }
  get baselineLost(): boolean { return this.state.baselineLost; }
  get startupSkipped(): boolean { return this.state.skipStartup; }
  close(): void { this.closed = true; }

  private applyIntent(events: ViewerRetryIntentEvent[]): ViewerRetryIntentOutcome[] {
    const applied = this.core.viewerRetryIntentApply(this.intent, events);
    this.intent = applied.state;
    return applied.outcomes;
  }
  // Carries out the event's session, estimate and retry intent calls in order.
  private apply(event: PairOffsetRunEvent): void {
    const update = this.core.pairOffsetRunApply(this.state, [event]);
    this.state = update.state;
    for (const action of update.outcomes[0]?.actions ?? []) {
      switch (action.kind) {
        case 'sessionSkipStartup': this.session?.skipStartup(); break;
        case 'sessionInvalidate': if (this.token) this.session?.invalidate(this.token, action.reason); break;
        case 'sessionUnbind': this.session?.unbind(action.reason); break;
        case 'clearEstimate': this.estimate.clear(); break;
        case 'intent': this.applyIntent([action.event]); break;
      }
    }
  }
  // An explicit Play, Pause, move or cancelled command supersedes an automatic restore.
  skipStartup(): void { this.apply({ kind: 'skipStartup' }); }
  // An explicit Play also ends the command whose movement it cancels.
  cancelPending(): void { if (this.token) this.session?.cancelPending(this.token); }
  // A timing change or toggle supersedes it too; its own plan skips the session's startup.
  timingRequested(): void { this.apply({ kind: 'timingRequested' }); }
  // The retry bursts were cancelled (the core's feed_retry_burst_cancelled):
  // the incident's restore no longer applies.
  burstsCancelled(): void { this.apply({ kind: 'burstsCancelled' }); }
  // A feed failed: the incident's restore is captured once, then the pair's
  // applied offset is unknown. `buildingDelay`: the pair builds a delay (#618).
  feedFailed(buildingDelay = false): void {
    const state = this.session?.state;
    this.apply({ kind: 'feedFailed', enabled: state?.preference?.enabled === true, enabledApplied: state?.enabledApplied === true,
      buildingDelay: buildingDelay && state?.busy === true });
    this.apply({ kind: 'baselineLost' });
  }
  toggleRequested(enabled: boolean): void { this.applyIntent([{ kind: 'offsetToggleRequested', enabled }]); }
  // A feed retry: this fresh retry supersedes older timing actions, unless
  // the core's retry intent skips the restore (the offset was turned off, a
  // move dropped it, or an automatic retry's incident had no applied
  // offset). The web uses only the intent's skip; its pair's own rules
  // resume playback after a retry. `retry`: an automatic attempt, a manual
  // one (the user's Retry or a waiting check, which sets the incident's
  // restore), or neither (the route engine's reopen to show its failure).
  retryRequested(desiredPlaying: boolean, siblingRequested: boolean, retry?: 'automatic' | 'manual'): void {
    const incident = this.state.incidentRestore;
    const [outcome] = this.applyIntent([{ kind: 'plan', savedOffsetEnabled: this.session?.state.preference?.enabled === true,
      automaticRestoreOffset: retry === 'automatic' ? incident === true : null, incidentRestoreWanted: incident,
      desiredPlaying, siblingRequested, explicitPlaybackHeld: false }]);
    if (outcome?.kind === 'planned') this.apply({ kind: 'retryPlanned', decision: outcome.decision, setsIncident: retry === 'manual' });
  }
  // A new pair of feeds: after a retry its baseline is unknown until restored.
  // A resumed pair starts from its resumed displacement (#655 part 2); when
  // `restores` is false (a replay resumed beside a live feed, 2026-12-02) the
  // saved offset is neither restored at startup nor by a later retry, until
  // a Timing change or toggle applies and saves it.
  bind(token: object, baselineMs: number | null = 0, restores = true): void {
    const session = this.session;
    if (!session) return;
    const first = session.bind(token, baselineMs);
    this.token = token;
    this.apply({ kind: 'bound', first, restores });
  }
  // The feeds of the held pair were replaced: its baseline is lost.
  unbound(): void {
    if (!this.token) return;
    this.apply({ kind: 'unbound' });
    this.token = undefined;
  }
  // Play resumed a feed alone at its oldest recorded point (#618): the pair
  // no longer holds its applied offset, as on Android.
  resumedFromOldest(): void { this.apply({ kind: 'resumedFromOldest' }); }
  // A pair offset command was dispatched; `deferred`: a startup restore that
  // has to build delay waits until both feeds play (#618).
  dispatched(deferred: boolean): void { this.apply({ kind: 'dispatched', deferred }); }
  get restoreAwaitsPlay(): boolean { return this.state.restoreAwaitsPlay; }
  // A building delay's command (#618), for the bound pair.
  buildStarted(command: PairOffsetCommand): void { this.session?.buildStarted(command); }
  buildCompleted(settlementDeltaMs: number): void { if (this.token) this.session?.buildCompleted(this.token, settlementDeltaMs); }
  delayBuildEnded(restored: boolean, reason: string): void { if (this.token) this.session?.delayBuildEnded(this.token, restored, reason); }
  deferRestore(command: PairOffsetCommand): void { this.session?.deferRestore(command); }
  adjustPending(extraDeltaMs: number): boolean { return !!this.token && this.session?.adjustPending(this.token, extraDeltaMs) === true; }
  // Back to live, Live returning each feed to its own live point, or Start
  // over moving only a replay (#660, 2026-12-02): the pair no longer holds its
  // applied offset, and nothing restores the saved one in this viewer session.
  baselineDropped(cause: PairOffsetBaselineDrop): void { this.apply({ kind: 'baselineDropped', cause }); }

  // Only settled manual and toggle changes publish a save request.
  saveIfNeeded(): void {
    const session = this.session, identity = this.identity, request = session?.pendingSave;
    if (!session || !identity || !request || this.saveId === request.id || this.closed) return;
    // A newly settled preference supersedes an earlier restore opt-out.
    this.applyIntent([{ kind: 'settledOffsetPreference', enabled: request.preference.enabled }]);
    const preference = identity.toCanonicalPreference(this.core, request.preference);
    if (!preference) { session.saveCompleted(request.id, false); return; }
    this.saveId = request.id;
    void this.offsets.store.save(identity.key, preference).then(() => true, () => false).then(success => {
      if (this.closed || this.session !== session) return;
      session.saveCompleted(request.id, success);
      if (this.saveId === request.id) this.saveId = undefined;
      this.changed();
    });
  }

  // The shared core's readback (#1557). `bound`: the held pair is the
  // viewer's current, ready pair. The browser has no timeline evidence, so
  // continuity is never verified.
  readback(bound: boolean): PairOffsetReadback {
    const session = this.loading ? undefined : this.session;
    const readback: PairOffsetReadback = this.core.pairOffsetRunReadback(this.state, session?.view ?? null, this.token !== undefined, bound, null);
    const hostText = session?.hostReasonText;
    return hostText ? { ...readback, hostText } : readback;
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
