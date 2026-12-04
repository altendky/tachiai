import type { TimingCore } from './player';
import type { EventMarkNotice, FeedSide, LiveNotice, MarkAlignment, OutsideFeeds, PlaybackClock, ReplayResumeNotice, SkipAmount,
  SkipRefusal, StartOverNotice, TransportPosition } from '../../../build/core/web/tachiai_core_web.js';

// The web's English for the shared core's timing messages (#655, #660), as
// Android's ViewerTransport.kt and ReplayPositions.kt render them. The core
// decides each message; tests check every rendering against the vectors'
// `text` in conformance/timing.

type Clock = Pick<TimingCore, 'playbackClock'>;
const pad = (value: number) => String(value).padStart(2, '0');
const name = (side: FeedSide) => side.toUpperCase();

// h:mm:ss, or m:ss while the total is under an hour. Negative values show 0.
export const playbackClockText = (clock: PlaybackClock): string =>
  clock.withHours ? `${clock.hours}:${pad(clock.minutes)}:${pad(clock.seconds)}` : `${clock.minutes}:${pad(clock.seconds)}`;
export const playbackTime = (core: Clock, ms: number, totalMs = ms): string => playbackClockText(core.playbackClock(ms, totalMs));
const playbackPosition = (core: Clock, positionMs: number, spanMs: number) =>
  `${playbackTime(core, positionMs, spanMs)} / ${playbackTime(core, spanMs, spanMs)}`;

// "2:14:05 / 4:45:00", "−1:35" behind live, or "LIVE".
export function transportPositionText(core: Clock, position: TransportPosition): string {
  switch (position.kind) {
    case 'replay': return playbackPosition(core, position.positionMs, position.spanMs);
    case 'behindLive': return `−${playbackTime(core, position.behindMs)}`;
    case 'live': return 'LIVE';
  }
}

// The same for screen readers: "2:14:05 of 4:45:00", "1:35 behind live" or "Live".
export function transportPositionDescription(core: Clock, position: TransportPosition): string {
  switch (position.kind) {
    case 'replay': return `${playbackTime(core, position.positionMs, position.spanMs)} of ${playbackTime(core, position.spanMs, position.spanMs)}`;
    case 'behindLive': return `${playbackTime(core, position.behindMs)} behind live`;
    case 'live': return 'Live';
  }
}

// "+10 s", "−1 min", "+1 min 30 s".
export function skipAmountText(amount: SkipAmount): string {
  const sign = amount.backward ? '−' : '+';
  return sign + (amount.minutes === 0 ? `${amount.seconds} s` : amount.seconds === 0 ? `${amount.minutes} min` :
    `${amount.minutes} min ${amount.seconds} s`);
}

// A brief notice when a skip, Live or Start over moved nothing, naming the
// feed of a pair that prevented it.
export function skipRefusalText(refusal: SkipRefusal): string {
  const feed = refusal.feed === null ? undefined : name(refusal.feed);
  switch (refusal.kind) {
    case 'live': return feed ? `${feed} is live; neither feed moved.` : 'Already live.';
    case 'atEnd': return feed ? `${feed} is at its end; neither feed moved.` : 'At the end.';
    case 'atStart': return feed ? `${feed} is at its start; neither feed moved.` : 'At the start.';
    case 'advertisement': return feed ? `Skipping waits for ${feed}'s advertisement; neither feed moved.` :
      'Skipping waits for the advertisement to finish.';
    case 'cannotSkip': return feed ? `${feed} can't skip, so neither feed moved.` : 'This feed can\'t skip.';
    case 'outsideWindow':
      if (refusal.backToLive) return feed ? `${feed} is outside its window; use Back to live ${feed} in ⋯ More.` :
        'The feed is outside its window; use Back to live in ⋯ More.';
      return feed ? `${feed} is outside its window; neither feed moved. Live brings it back.` :
        'The feed is outside its window. Live brings it back.';
    case 'unavailable': return feed ? `Skipping waits for ${feed}; neither feed moved.` : 'Skipping is unavailable right now.';
  }
}

// Live's notice when it brought a feed back from outside its window.
export function liveNoticeText(notice: LiveNotice): string {
  const subject = (outside: OutsideFeeds) => outside.kind === 'unnamed' ? 'A feed was outside its window' :
    outside.kind === 'side' ? `${name(outside.side)} was outside its window` : 'Both feeds were outside their windows';
  switch (notice.kind) {
    case 'eachReturned': return `${subject(notice.outside)}, so each feed returned to live; the offset was not kept.`;
    case 'movedTogether': return `${subject(notice.outside)}; both feeds moved forward to live together, keeping the offset.`;
    case 'feedReturned': return 'The feed was outside its window; it returned to live.';
  }
}

// "Resumed at 2:14:05. Start over is in ⋯ More." or, in a pair,
// "Resumed A at 2:14:05, B at 2:14:17. Start over is in ⋯ More."
export function replayResumeText(core: Clock, notice: ReplayResumeNotice): string {
  const where = notice.named ? notice.feeds.map(feed => `${name(feed.side)} at ${playbackTime(core, feed.positionMs, feed.durationMs)}`).join(', ') :
    `at ${playbackTime(core, notice.feeds[0].positionMs, notice.feeds[0].durationMs)}`;
  return `Resumed ${where}. Start over is in ⋯ More.`;
}

// "Started over · 0:00 / 3:24:00", or why nothing moved.
export const startOverText = (core: Clock, notice: StartOverNotice): string => notice.kind === 'startedOver' ?
  `Started over · ${playbackPosition(core, notice.positionMs, notice.durationMs)}` : skipRefusalText(notice.refusal);

// A resuming feed's pane: "Resuming at 2:14:05…".
export const resumingText = (core: Clock, targetMs: number): string => `Resuming at ${playbackTime(core, targetMs)}…`;

// Mark (#973): the second mark's alignment message.
function markAlignmentText(alignment: MarkAlignment): string {
  switch (alignment) {
    case 'unavailable': return 'The marked estimate is unavailable or too large to align.';
    case 'notNeeded': return 'No adjustment needed for these marks.';
    case 'adBlocked': return 'Alignment refused during an advertisement. Mark again after it finishes.';
    case 'windowUnavailable': return 'Full alignment is unavailable in the current playback window.';
    case 'requested': return 'Alignment requested from the marked event.';
    case 'applied': return 'Alignment applied. Marks cleared; mark another matching event.';
    case 'notNeededCleared': return 'No adjustment needed for these marks. Marks cleared; mark another matching event.';
  }
}

// Seconds to one decimal place, as Android's "%.1f" of whole milliseconds
// (half up) in the device's locale: 1250 ms is "1.3", or "1,3" where the
// locale's decimal separator is a comma. Like "%.1f", no digit grouping.
function tenths(ms: number, locales?: Intl.LocalesArgument): string {
  const value = Math.floor((Math.abs(ms) + 50) / 100);
  return new Intl.NumberFormat(locales, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }).format(value / 10);
}

// The Timing panel's line under the Mark buttons: how to mark, the marked
// estimate of which feed is ahead and the Advance row that closes the gap.
// The estimate's seconds follow the browser's locale unless `locales` is given.
export function eventMarkText(notice: EventMarkNotice, locales?: Intl.LocalesArgument): string {
  switch (notice.kind) {
    case 'updating': return 'Updating marked estimate after adjustment…';
    case 'estimate': {
      const seconds = tenths(notice.offsetMs, locales);
      const result = notice.offsetMs > 0 ? `A is about ${seconds} s ahead of B. Advance B to close the gap.` :
        notice.offsetMs < 0 ? `B is about ${seconds} s ahead of A. Advance A to close the gap.` : `About ${seconds} s apart.`;
      const message = notice.alignment === null ? '' : `${markAlignmentText(notice.alignment)} `;
      return `${message}Marked estimate: ${result} Press a Marked button to clear both marks.`;
    }
    case 'waiting': return notice.alignment === null ? 'Waiting for both playback positions to update the marked estimate.' :
      markAlignmentText(notice.alignment);
    case 'marked': return notice.side === 'a' ? 'A marked. Mark B at the same event to align automatically.' :
      'B marked. Mark A at the same event to align automatically.';
    case 'prompt': return notice.alignment === null ?
      'Press Mark in each row when you see or hear the same event. The second mark aligns the feeds.' : markAlignmentText(notice.alignment);
  }
}
