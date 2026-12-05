import type { CommandResult, Observation } from './player';
import type { TimingAttempt } from './pair';
import type { SeekOutcome } from '../../../build/core/web/tachiai_core_web.js';
import { coreControl, coreTrack, sdkDefaultLine, type QualityKind } from './quality';
import { renderText } from './core-text';

// Android's viewer status text: the pair's play and timing status, the
// Status panel (#732) and its brief notices (NativePairViewer, NativeMixedPair).

export const STATUS_NOTE = 'Requested offsets are not measured synchronization. Live movement is limited to the available window.';
export const PLAY_REQUESTED = 'Play requested; no synchronization lock.';
export const PAUSED = 'Paused.';
export const TIMING_HOLDING = 'Holding both; waiting for selected target clock (8 s maximum).';
export const MARK_HOLDING = 'Holding both; waiting for all marked targets (8 s maximum).';
// A live feed is never held further behind live than 6:00 (#618).
export const LIVE_DELAY_LIMIT = 'Delay is limited to 6:00';

// Kotlin's Double text: whole numbers keep one decimal place.
const seconds = (ms: number) => { const value = ms / 1000; return Number.isInteger(value) ? value.toFixed(1) : String(value); };

// The requested adjustment line in Status and Timing.
export function adjustmentText(timed: boolean, valid: boolean, requestedMs: number): string {
  if (!timed) return 'Relative timing requires two playable feeds.';
  if (!valid) return 'Earlier adjustment total is unknown. Fresh marks can still align the feeds.';
  return `Requested A relative to B: ${seconds(requestedMs)} s (not measured).`;
}

export function playStatus(result: CommandResult): string | undefined {
  if (result === 'completed') return PLAY_REQUESTED;
  if (result === 'cancelled') return undefined;
  if (result === 'unavailable') return 'Both players must be READY before Play.';
  return 'Play refused; pause requested for both.';
}
export const pauseStatus = (held: boolean) => held ? PAUSED : 'Pause refused; Stop required.';

// A relative step's result, in NativeMixedPair's words: no full step (the
// web's outside-window), an advertisement, no change, or no plan at all; a
// dispatched seek that did not settle; or a held target observed within the
// step's tolerance.
export function timingStatus(result: CommandResult, stepMs: number, attempt?: TimingAttempt): string | undefined {
  // Without the live rewind buffer the web cannot build a delay (#973), so
  // a step refused by recorded history is refused as Android's would be.
  if (result === 'outside-window' && attempt?.delayLimited) return LIVE_DELAY_LIMIT;
  switch (result) {
    case 'completed': return `Selected held target observed within ${Math.min(100, Math.floor(stepMs / 2))} ms; no frame/audio precision claim.`;
    case 'cancelled': return undefined;
    case 'outside-window': return 'Relative shift: NO_FULL_STEP; no full step selected.';
    case 'ad-blocked': return 'Relative shift: AD_BLOCKED; no full step selected.';
    case 'unchanged': return 'Relative shift: NO_CHANGE; no full step selected.';
    case 'failed': return 'Seek refused or changed; pause requested for both.';
    default: return 'Relative shift: UNAVAILABLE; no full step selected.';
  }
}

const outcomeName = (outcome: SeekOutcome) => outcome.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase();

// Mark's alignment result, in NativeMixedPair.alignRelative's words.
export function markStatus(result: CommandResult, attempt: TimingAttempt | undefined): string | undefined {
  if (result === 'cancelled' || !attempt) return undefined;
  if (result === 'completed') return 'All marked target clocks observed held; no frame/audio precision claim.';
  if (attempt.held) return result === 'unavailable' ? 'Marked alignment refused after holding both feeds.' :
    'Marked alignment timed out or its clock moved backward; both paused.';
  if (attempt.planned === 'noChange') return 'No adjustment needed for the marked event.';
  if (attempt.delayLimited) return LIVE_DELAY_LIMIT;
  if (attempt.availableMs !== null) return `Marked alignment unavailable: requested ${seconds(Math.abs(attempt.deltaMs))} s; ` +
    `combined current windows allow ${seconds(attempt.availableMs)} s.`;
  return `Marked alignment refused: ${outcomeName(attempt.planned)}.`;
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

export const NOTICE_SHOWN_MS = 3_000;
export const NOTICE_FADE_MS = 300;

// Full status lives in the Status panel. A change shows as a brief notice
// over the video: a new pair status, or a feed becoming unavailable or ready.
// The first observation is the opening state, not a change.
export class ViewerStatusNotices {
  private status?: string;
  private observed = false;
  private readonly available = new Map<string, boolean>();
  // An owner announcement stays first while it is shown; generic changes in
  // the same interval join it instead of replacing it.
  private held?: { message: string; at: number };

  hold(message: string, nowMs: number): string { this.held = { message, at: nowMs }; return message; }

  observe(status: string | undefined, feeds: ReadonlyArray<readonly [string, boolean]>, nowMs?: number): string | undefined {
    const lines: string[] = [];
    for (const [name, now] of feeds) {
      const before = this.available.get(name);
      this.available.set(name, now);
      if (before !== undefined && before !== now) lines.push(now ? `${name} ready` : `${name} unavailable`);
    }
    const text = status?.trim();
    if (text) {
      if (this.observed && text !== this.status) lines.push(text);
      this.status = text; this.observed = true;
    }
    if (!lines.length) return undefined;
    const held = this.held, announcement = held && nowMs !== undefined && nowMs - held.at >= 0 && nowMs - held.at < NOTICE_SHOWN_MS ? held.message : undefined;
    return [...new Set([...(announcement ? [announcement] : []), ...lines])].join('\n');
  }

  reset(): void { this.status = undefined; this.observed = false; this.available.clear(); this.held = undefined; }
}
