import type { FailureRoute, FeedFailureMessage, FeedFailureReason, FeedRecoveryAction, FeedWaitingMessage,
  WaitingRemaining } from '../../../build/core/web/tachiai_core_web.js';

// The shared core decides feed failures and waiting (#991) and returns
// structured messages. This renders them in the web's English, which
// conformance/feed pins (`text`) until the shared text catalog replaces these
// tables, and formats times natively.

// Android's exact texts (PrototypeFailureReason), one per core reason.
export const FEED_FAILURE_TEXT: Readonly<Record<FeedFailureReason, string>> = {
  loginMissing: 'No saved Twitch login is available. Connect in Providers → Twitch.',
  loginExpired: 'The saved Twitch login expired. Reconnect in Providers → Twitch.',
  loginUnavailable: 'The saved Twitch login could not be read. Reconnect in Providers → Twitch.',
  loginRejected: 'Twitch rejected the saved login. Reconnect in Providers → Twitch.',
  abemaAccountUnavailable: 'The saved ABEMA account is unavailable. Open ABEMA account in Providers to check the connection.',
  catalogConnectionRequired: 'Connect or reconnect the Twitch account in Providers.',
  catalogUnavailable: 'Twitch channel discovery is unavailable. Check its connection in Providers.',
  catalogRateLimited: 'Twitch channel discovery is rate limited. Try again later.',
  mediaNotFound: 'The stream could not be found. A live channel may be offline.',
  httpRejected: 'The provider rejected a playback request.',
  networkFailed: 'A playback network request failed. Check your connection.',
  networkSecurityFailed: 'A secure playback connection could not be established.',
  routeFailed: 'The selected route could not be prepared.',
  routeSwitching: 'Switching to another configured route.',
  routesExhausted: 'No configured route is working.',
  mediaBlocked: 'A media destination was blocked by this prototype\'s network policy.',
  mediaApprovalRequired: 'A new media destination is blocked pending approval.',
  unsupportedMedia: 'This prototype cannot play the media format or provider configuration.',
  licenseFailed: 'The video license could not be prepared.',
  preparationTimeout: 'The feed did not finish preparing in time.',
  preparationFailed: 'The provider could not prepare this feed.',
  channelNotAiring: 'This channel isn\'t showing a program Tachiai can play right now.\n' +
    'It may be between broadcasts. Try again when the program starts.',
  channelNotOpen: 'This channel isn\'t open for viewing right now.\n' +
    'It may be between broadcasts. Try again when the program starts.',
  notLiveYet: 'This show hasn\'t started yet.',
  playerFailed: 'The video player could not continue.',
  replayEnded: 'This replay has ended.',
  broadcastEnded: 'This broadcast has ended.',
  playbackLimit: 'A playback time or media size limit was reached.',
  livePositionFailed: 'The current live position could not be prepared.',
  liveWindowExpired: 'The live position is outside or missing from the current window.',
  originalPlayerNotPaused: 'The original provider player could not be paused.',
  cleanupFailed: 'Playback could not be safely stopped. Close and reopen Tachiai.',
  stopped: 'Playback stopped.',
  providerRemoved: 'This provider was removed.',
  streamRemoved: 'This stream was removed.',
};

// Android's labels (FeedRecovery.kt).
export const FEED_RECOVERY_LABEL: Readonly<Record<FeedRecoveryAction, string>> = {
  goLive: 'Go live', retry: 'Retry', checkConnection: 'Check connection', playAgain: 'Play again', checkNow: 'Check now',
};

// Local time and day formatting. Text tests substitute a token clock.
export interface FeedClockText {
  // A short local time, e.g. "9:30 PM".
  time(epochMs: number): string;
  // A local time with seconds.
  timeWithSeconds(epochMs: number): string;
  // A short weekday, e.g. "Sat".
  weekday(epochMs: number): string;
  // Whether both fall on the same local day.
  sameDay(epochMs: number, nowEpochMs: number): boolean;
}

export interface ClockFormat { timeZone?: string; locale?: string }

// The device's zone and locale, or the given ones.
export function localFeedClockText({ timeZone, locale }: ClockFormat = {}): FeedClockText {
  const short = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone });
  const medium = new Intl.DateTimeFormat(locale, { timeStyle: 'medium', timeZone });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone });
  const day = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone });
  return {
    time: epochMs => short.format(epochMs),
    timeWithSeconds: epochMs => medium.format(epochMs),
    weekday: epochMs => weekday.format(epochMs),
    sameDay: (epochMs, nowEpochMs) => day.format(epochMs) === day.format(nowEpochMs),
  };
}

const NO_SYSTEM_NETWORK_FALLBACK = 'Tachiai doesn\'t fall back to the System network.';
const routeTitle = (route: FailureRoute) => route.kind === 'systemNetwork' ? 'System network' : route.title;

export function feedFailureText(message: FeedFailureMessage, clock: FeedClockText = localFeedClockText()): string {
  const line = message.line;
  let text: string;
  switch (line.kind) {
    case 'reason': text = FEED_FAILURE_TEXT[line.reason]; break;
    case 'routeFailed': text = line.route.kind === 'systemNetwork' ? 'The System network connection could not be prepared.' :
      `The route ${line.route.title} could not be prepared. ${NO_SYSTEM_NETWORK_FALLBACK}`; break;
    case 'routesExhausted': text = `No configured route is working (${line.routes.map(routeTitle).join(', ')}).` +
      (line.noSystemFallback ? ` ${NO_SYSTEM_NETWORK_FALLBACK}` : ''); break;
    case 'fellBehindLive': text = 'Playback fell behind live.'; break;
    case 'connectionInterrupted': text = 'Playback connection interrupted.'; break;
  }
  if (message.httpStatus !== null) text += ` HTTP ${message.httpStatus}.`;
  if (message.playerCode !== null) text += ` Player error ${message.playerCode}.`;
  // An off-air refusal names when it was last checked (#557).
  if (message.checkedAtEpochMs !== null) text += `\nLast checked at ${clock.timeWithSeconds(message.checkedAtEpochMs)}.`;
  return text;
}

export function waitingRemainingText(remaining: WaitingRemaining): string {
  switch (remaining.kind) {
    case 'seconds': return `${remaining.seconds} s`;
    case 'minutes': return `${remaining.minutes} min`;
    case 'hoursMinutes': return `${remaining.hours} h ${remaining.minutes} min`;
    case 'hours': return `${remaining.hours} h`;
  }
}

// programTitle: the waiting channel's scheduled program, when the message names one.
export function feedWaitingText(message: FeedWaitingMessage, programTitle?: string,
  clock: FeedClockText = localFeedClockText()): string {
  const now = message.nowEpochMs;
  // Another local day names the weekday, e.g. "Sat 9:30 PM".
  const moment = (epochMs: number) =>
    clock.sameDay(epochMs, now) ? `at ${clock.time(epochMs)}` : `${clock.weekday(epochMs)} ${clock.time(epochMs)}`;
  const first = message.line;
  let line: string;
  switch (first.kind) {
    case 'channelWaiting': line = 'Waiting for this channel to go live.'; break;
    case 'channelNotOpen': line = 'This channel isn\'t open for viewing right now. Waiting for it to open.'; break;
    case 'broadcastWaiting': line = 'Waiting for this broadcast to start.'; break;
    case 'startsAt': line = `Not live yet. Starts ${moment(first.startEpochMs)} (in ${waitingRemainingText(first.remaining)}).`; break;
    case 'shouldHaveStarted': line = `Not live yet. Should have started ${moment(first.startEpochMs)}.`; break;
  }
  const program = message.program;
  const scheduled = !program ? undefined : program.kind === 'scheduledNow' ? `Scheduled now: ${programTitle} (until ` +
    `${clock.sameDay(program.endEpochMs, now) ? '' : clock.weekday(program.endEpochMs) + ' '}${clock.time(program.endEpochMs)}).` :
    `Next: ${programTitle} ${moment(program.startEpochMs)} (in ${waitingRemainingText(program.remaining)}).`;
  return [line, scheduled, message.lastCheckedEpochMs === null ? undefined : `Last checked ${clock.time(message.lastCheckedEpochMs)}`]
    .filter(value => value !== undefined).join('\n');
}
