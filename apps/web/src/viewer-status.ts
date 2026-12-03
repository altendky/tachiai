import type { CommandResult, Observation } from './player';
import { observedQualityTitle, qualityExplanation, qualityTitle, type QualityControl } from './quality';

// Android's viewer status text: the pair's play and timing status, the
// Status panel (#732) and its brief notices (NativePairViewer, NativeMixedPair).

export const STATUS_NOTE = 'Requested offsets are not measured synchronization. Live movement is limited to the available window.';
export const PLAY_REQUESTED = 'Play requested; no synchronization lock.';
export const PAUSED = 'Paused.';
export const TIMING_HOLDING = 'Holding both; waiting for selected target clock (8 s maximum).';

// Kotlin's Double text: whole numbers keep one decimal place.
const seconds = (ms: number) => { const value = ms / 1000; return Number.isInteger(value) ? value.toFixed(1) : String(value); };

// The requested adjustment line in Status and Timing. Without Mark (#972's
// Timing gaps) the web omits Android's "Fresh marks can still align the feeds."
export function adjustmentText(timed: boolean, valid: boolean, requestedMs: number): string {
  if (!timed) return 'Relative timing requires two playable feeds.';
  if (!valid) return 'Earlier adjustment total is unknown.';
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
export function timingStatus(result: CommandResult, stepMs: number): string | undefined {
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

function capability(control: QualityControl): string {
  return (control.options.length <= 1 ? 'No separate quality alternatives exposed; bundled tracks may be coupled' :
    'Supported alternatives in the current content group; independent audio/video changes are not guaranteed') +
    (control.omitted ? `. ${control.omitted} additional options omitted` : '');
}

// One feed's quality lines, as NativeQualitySnapshot.details: actual formats,
// the bandwidth estimate, available tracks and each kind's requested quality.
export function qualityDetails(feed: Observation): string {
  const formats = feed.playheadFormats, quality = feed.quality;
  const bandwidth = quality.bandwidthEstimateBps === undefined ? 'unavailable' : `${Math.floor(quality.bandwidthEstimateBps / 1000)} kb/s`;
  const tracks = [...quality.video.options, ...quality.audio.options].map(track => `${track.kind.toUpperCase()}: ${qualityTitle(track)}`);
  const omitted = quality.video.omitted + quality.audio.omitted;
  return `Video: ${observedQualityTitle(formats.video)}; audio: ${observedQualityTitle(formats.audio)}\n` +
    `Bandwidth estimate: ${bandwidth}.\n` +
    `Available tracks: ${tracks.length ? tracks.join('; ') : 'none reported'}${omitted ? ` (+${omitted} omitted)` : ''}` +
    (['video', 'audio'] as const).map(kind => `\n${kind.toUpperCase()} requested: ${qualityTitle(quality[kind].requested)}. ` +
      `${qualityExplanation(quality[kind])}. ${capability(quality[kind])}.`).join('');
}

// The Status panel's text: audio warning and play status, the requested
// adjustment, one route line per selected feed and each feed's quality.
export function statusDetails(status: string, adjustment: string,
  routes: ReadonlyArray<readonly [string, string | undefined]>, quality: ReadonlyArray<readonly [string, Observation | undefined]>): string {
  const routeLines = routes.flatMap(([feed, route]) => route === undefined ? [] : [`${feed} route: ${route}`]);
  const qualityLines = quality.flatMap(([feed, value]) => value ? [`${feed} quality:\n${qualityDetails(value)}`] : []);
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
