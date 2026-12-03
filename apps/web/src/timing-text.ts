import type { TimingCore } from './player';
import type { FeedSide, LiveNotice, OutsideFeeds, PlaybackClock, ReplayResumeNotice, SkipAmount, SkipRefusal, StartOverNotice,
  TransportPosition } from '../../../build/core/web/tachiai_core_web.js';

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
