import type { CommandResult, Observation, TimingCore } from './player';
import type { TimingAttempt } from './pair';
import type { ViewerNoticeTiming, ViewerNoticesEvent, ViewerNoticesState, ViewerStatus, ViewerTransportMode } from '../../../build/core/web/tachiai_core_web.js';
import { coreControl, coreTrack, sdkDefaultLine, type QualityKind } from './quality';
import { renderText } from './core-text';

// The viewer's status (#732): the pair's play and timing status, the Status
// panel and its brief notices. The statuses and their words are the shared
// core's (#991), from Android's NativeMixedPair and PrototypePlaybackController.

export const STATUS_NOTE = 'Requested offsets are not measured synchronization. Live movement is limited to the available window.';
export const TIMING_HOLDING: ViewerStatus = { kind: 'timingHolding' };
export const MARK_HOLDING: ViewerStatus = { kind: 'markHolding' };

export type ViewerStatusCore = Pick<TimingCore, 'viewerStatusText' | 'pairAdjustment' | 'pairAdjustmentText' |
  'relativeNudgeRefusal' | 'markedAlignmentRefusal' | 'settleToleranceMs'>;
export const statusText = (core: Pick<TimingCore, 'viewerStatusText'>, status: ViewerStatus) =>
  renderText(core.viewerStatusText(status));

// The requested adjustment line in Status and Timing.
export function adjustmentText(core: ViewerStatusCore, timed: boolean, valid: boolean, requestedMs: number): string {
  return renderText(core.pairAdjustmentText(core.pairAdjustment(timed, valid, requestedMs)));
}

// Play's result, worded by the transport's controller (the core's mode,
// UX-027): a pair's while both of its feeds are ready, otherwise as Android's
// single-feed controller words its one feed.
export type TransportStatusCore = Pick<TimingCore, 'viewerTransportOffer' | 'viewerTransportPlaying'>;
export function playStatus(core: TransportStatusCore, result: CommandResult, mode: ViewerTransportMode): ViewerStatus | undefined {
  const scope = core.viewerTransportOffer(mode).scope;
  if (result === 'completed') return core.viewerTransportPlaying(mode);
  if (result === 'cancelled') return undefined;
  if (result === 'unavailable') return { kind: 'notReadyForPlay', scope };
  return { kind: 'playRefused', scope, held: true };
}
export const pauseStatus = (core: TransportStatusCore, held: boolean, mode: ViewerTransportMode): ViewerStatus =>
  held ? { kind: 'paused' } : { kind: 'pauseRefused', scope: core.viewerTransportOffer(mode).scope };

// A relative step's result, as NativeMixedPair's: no full step (the web's
// outside-window), an advertisement, no change, or no plan at all; a
// dispatched seek that did not settle; or a held target observed within the
// step's tolerance. The status the held step itself left (its pair no longer
// admitted, or its resume's) stands.
export function timingStatus(core: ViewerStatusCore, result: CommandResult, stepMs: number,
  attempt?: TimingAttempt): ViewerStatus | undefined {
  if (result !== 'cancelled' && attempt?.status) return attempt.status;
  // Without the live rewind buffer the web cannot build a delay (#973), so
  // a step refused by recorded history is refused as Android's would be.
  const refused = (outcome: 'noFullStep' | 'adBlocked' | 'noChange' | 'unavailable') =>
    core.relativeNudgeRefusal(outcome, attempt?.delayLimited === true) ?? undefined;
  switch (result) {
    case 'completed': return { kind: 'timingObserved', toleranceMs: core.settleToleranceMs(stepMs) };
    case 'cancelled': return undefined;
    case 'outside-window': return refused('noFullStep');
    case 'ad-blocked': return refused('adBlocked');
    case 'unchanged': return refused('noChange');
    case 'failed': return { kind: 'seekRefused' };
    default: return refused('unavailable');
  }
}

// Mark's alignment result, as NativeMixedPair.alignRelative's, or the status
// its held alignment left.
export function markStatus(core: ViewerStatusCore, result: CommandResult, attempt: TimingAttempt | undefined): ViewerStatus | undefined {
  if (result === 'cancelled' || !attempt) return undefined;
  if (attempt.status) return attempt.status;
  // An alignment of nothing holds nothing, as alignRelative's NO_CHANGE.
  if (result === 'completed' && attempt.planned !== 'noChange') return { kind: 'markObserved' };
  if (attempt.held) return result === 'unavailable' ? { kind: 'markRefusedAfterHold' } : { kind: 'markTimedOut' };
  return core.markedAlignmentRefusal({ outcome: attempt.planned, targets: [], availableMagnitudeMs: attempt.availableMs,
    delayLimited: attempt.delayLimited }, attempt.deltaMs) ?? { kind: 'markRefused', outcome: attempt.planned };
}

// One feed's quality lines, as NativeQualitySnapshot.details, in the shared
// core's English (#991): the formats buffered at the playhead, the bandwidth
// estimate, the alternatives offered and each kind's requested quality. A
// player that keeps its default selection words its own request lines.
export type QualityDetailsCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'qualityDetails' | 'qualityDetailsText' | 'qualityRequestText'>;
export function qualityDetails(core: QualityDetailsCore, feed: Observation): string {
  const formats = feed.playheadFormats, quality = feed.quality, kinds = ['video', 'audio'] as const;
  const estimate = quality.bandwidthEstimateBps;
  const manual = (kind: QualityKind) => quality[kind].selectionPolicy === undefined;
  const offered = [...quality.video.options, ...quality.audio.options];
  const text = renderText(core.qualityDetailsText(core.qualityDetails({
    video: formats.video ? coreTrack(formats.video) : null, audio: formats.audio ? coreTrack(formats.audio) : null,
    // Android's form: an initial estimate until a download is measured.
    bandwidth: estimate === undefined ? { kind: 'unavailable' } : quality.bandwidthSample ?
      { kind: 'sampled', estimateBps: estimate, sample: quality.bandwidthSample } : { kind: 'initial', estimateBps: estimate },
    available: offered.map(track => ({ track: coreTrack(track), supported: true, selected: false })),
    availableCount: offered.length + quality.video.omitted + quality.audio.omitted,
    controls: kinds.filter(manual).map(kind => coreControl(kind, quality[kind])),
  })));
  return text + kinds.filter(kind => !manual(kind)).map(kind => `\n${sdkDefaultLine(core, kind, quality[kind])}`).join('');
}

// The Status panel's text: audio warning and play status, the requested
// adjustment, one route line per selected feed and each feed's quality.
export function statusDetails(status: string, adjustment: string,
  routes: ReadonlyArray<readonly [string, string | undefined]>, quality: ReadonlyArray<readonly [string, string | undefined]>): string {
  const routeLines = routes.flatMap(([feed, route]) => route === undefined ? [] : [`${feed} route: ${route}`]);
  const qualityLines = quality.flatMap(([feed, details]) => details === undefined ? [] : [`${feed} quality:\n${details}`]);
  return [status, adjustment, ...routeLines, ...qualityLines].join('\n');
}

// Full status lives in the Status panel. A change shows as a brief notice
// over the video: a new pair status, or a feed becoming unavailable or ready.
// The first observation is the opening state, not a change. The shared core
// holds the rule and its words (#991); an owner announcement stays first
// while it is shown, and generic changes in the same interval join it.
export class ViewerStatusNotices {
  private state: ViewerNoticesState | null = null;
  readonly timing: ViewerNoticeTiming;

  constructor(private readonly core: TimingCore) { this.timing = core.viewerNoticeTiming(); }

  hold(message: string, nowMs: number): string { return this.next({ kind: 'hold', message, nowMs: Math.floor(nowMs) }) ?? message; }

  observe(status: string | undefined, feeds: ReadonlyArray<readonly [string, boolean]>, nowMs?: number): string | undefined {
    return this.next({ kind: 'observe', status: status ?? null, feeds: feeds.map(([name, available]) => ({ name, available })),
      nowMs: nowMs === undefined ? null : Math.floor(nowMs) });
  }

  reset(): void { this.next({ kind: 'reset' }); }

  private next(event: ViewerNoticesEvent): string | undefined {
    const update = this.core.viewerNoticesNext(this.state, event);
    this.state = update.state;
    return update.notice ? renderText(this.core.viewerNoticeText(update.notice)) : undefined;
  }
}
