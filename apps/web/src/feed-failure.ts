// Android's feed failure reasons, their pane text and recovery actions
// (PrototypeFeedFailure.kt, FeedRecovery.kt, ChannelNotAiringMessage.kt).
// Only closed reasons and bounded numbers; never URLs, tokens or provider text.

export type FeedFailureReason = 'login-missing' | 'login-expired' | 'login-unavailable' | 'login-rejected' |
  'abema-account-unavailable' | 'catalog-connection-required' | 'catalog-unavailable' | 'catalog-rate-limited' |
  'media-not-found' | 'http-rejected' | 'network-failed' | 'network-security-failed' | 'route-failed' |
  'route-switching' | 'routes-exhausted' | 'media-blocked' | 'media-approval-required' | 'unsupported-media' |
  'license-failed' | 'preparation-timeout' | 'preparation-failed' | 'channel-not-airing' | 'channel-not-open' |
  'not-live-yet' | 'player-failed' | 'replay-ended' | 'broadcast-ended' | 'playback-limit' | 'live-position-failed' |
  'live-window-expired' | 'original-player-not-paused' | 'cleanup-failed' | 'stopped' | 'provider-removed' | 'stream-removed';

// Android's exact texts, in its order. One sentence per line where Android
// breaks them, to stay readable beside a floating feed.
export const FEED_FAILURE_TEXT: Readonly<Record<FeedFailureReason, string>> = {
  'login-missing': 'No saved Twitch login is available. Connect in Providers → Twitch.',
  'login-expired': 'The saved Twitch login expired. Reconnect in Providers → Twitch.',
  'login-unavailable': 'The saved Twitch login could not be read. Reconnect in Providers → Twitch.',
  'login-rejected': 'Twitch rejected the saved login. Reconnect in Providers → Twitch.',
  'abema-account-unavailable': 'The saved ABEMA account is unavailable. Open ABEMA account in Providers to check the connection.',
  'catalog-connection-required': 'Connect or reconnect the Twitch account in Providers.',
  'catalog-unavailable': 'Twitch channel discovery is unavailable. Check its connection in Providers.',
  'catalog-rate-limited': 'Twitch channel discovery is rate limited. Try again later.',
  'media-not-found': 'The stream could not be found. A live channel may be offline.',
  'http-rejected': 'The provider rejected a playback request.',
  'network-failed': 'A playback network request failed. Check your connection.',
  'network-security-failed': 'A secure playback connection could not be established.',
  'route-failed': 'The selected route could not be prepared.',
  'route-switching': 'Switching to another configured route.',
  'routes-exhausted': 'No configured route is working.',
  'media-blocked': 'A media destination was blocked by this prototype\'s network policy.',
  'media-approval-required': 'A new media destination is blocked pending approval.',
  'unsupported-media': 'This prototype cannot play the media format or provider configuration.',
  'license-failed': 'The video license could not be prepared.',
  'preparation-timeout': 'The feed did not finish preparing in time.',
  'preparation-failed': 'The provider could not prepare this feed.',
  'channel-not-airing': 'This channel isn\'t showing a program Tachiai can play right now.\n' +
    'It may be between broadcasts. Try again when the program starts.',
  'channel-not-open': 'This channel isn\'t open for viewing right now.\n' +
    'It may be between broadcasts. Try again when the program starts.',
  'not-live-yet': 'This show hasn\'t started yet.',
  'player-failed': 'The video player could not continue.',
  'replay-ended': 'This replay has ended.',
  'broadcast-ended': 'This broadcast has ended.',
  'playback-limit': 'A playback time or media size limit was reached.',
  'live-position-failed': 'The current live position could not be prepared.',
  'live-window-expired': 'The live position is outside or missing from the current window.',
  'original-player-not-paused': 'The original provider player could not be paused.',
  'cleanup-failed': 'Playback could not be safely stopped. Close and reopen Tachiai.',
  'stopped': 'Playback stopped.',
  // A settings change during playback (user decision 2026-12-03).
  'provider-removed': 'This provider was removed.',
  'stream-removed': 'This stream was removed.',
};
export const feedFailureReason = (value: unknown): FeedFailureReason | undefined =>
  typeof value === 'string' && Object.hasOwn(FEED_FAILURE_TEXT, value) ? value as FeedFailureReason : undefined;

// Year 5138; Android's MAX_SCHEDULED_START_EPOCH_MS.
export const MAX_SCHEDULED_START_MS = 99_999_999_999_000;
export const scheduledStart = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_SCHEDULED_START_MS ? value : undefined;

// A route a route failure names: the System network, or a saved route by the
// user's own display name.
export type FeedFailureRoute = { kind: 'systemNetwork' } | { kind: 'imported'; title: string };

// playerCode is Android's player error code. The web never reports one: its
// SDK's codes mean different things, so they stay in the Status panel only.
export interface FeedFailure {
  readonly reason: FeedFailureReason;
  readonly httpStatus?: number;
  readonly playerCode?: number;
  // A provider's scheduled start for a show that isn't live yet (#587).
  readonly scheduledStartMs?: number;
  // route-failed's one route, or routes-exhausted's configured routes in
  // order (the route engine's), named in the text.
  readonly routes?: readonly FeedFailureRoute[];
  // A provider startup that selected no route: no recovery action.
  readonly startup?: boolean;
}

const NO_SYSTEM_NETWORK_FALLBACK = 'Tachiai doesn\'t fall back to the System network.';
const routeTitle = (route: FeedFailureRoute) => route.kind === 'systemNetwork' ? 'System network' : route.title;

// Android's feedFailureText: a route failure names its route (#955), and
// exhaustion names the configured routes (#271).
function reasonText(failure: FeedFailure): string {
  const routes = failure.routes ?? [];
  if (failure.reason === 'route-failed' && routes.length === 1) return routes[0].kind === 'systemNetwork'
    ? 'The System network connection could not be prepared.' : `The route ${routes[0].title} could not be prepared. ${NO_SYSTEM_NETWORK_FALLBACK}`;
  if (failure.reason === 'routes-exhausted' && routes.length) return `No configured route is working (${routes.map(routeTitle).join(', ')}).` +
    (routes.some(route => route.kind === 'systemNetwork') ? '' : ` ${NO_SYSTEM_NETWORK_FALLBACK}`);
  return FEED_FAILURE_TEXT[failure.reason];
}

export function feedFailureMessage(failure: FeedFailure): string {
  let text = reasonText(failure);
  if (failure.httpStatus !== undefined) text += ` HTTP ${failure.httpStatus}.`;
  if (failure.playerCode !== undefined) text += ` Player error ${failure.playerCode}.`;
  return text;
}

export function feedViewerMessage(failure: FeedFailure): string {
  if (failure.reason === 'player-failed' && failure.playerCode === 1002) return 'Playback fell behind live.';
  if (failure.reason === 'network-failed') return 'Playback connection interrupted.';
  return feedFailureMessage(failure);
}

export type FeedRecoveryAction = 'Go live' | 'Retry' | 'Check connection' | 'Play again' | 'Check now';

// A user-requested fresh attempt still passes normal account, route and media
// admission; refusal, policy, licensing and unsafe cleanup offer no action.
export function feedRecoveryAction(failure: FeedFailure): FeedRecoveryAction | undefined {
  const status = failure.httpStatus;
  if (status === 401 || status === 403 || failure.startup) return undefined;
  switch (failure.reason) {
    case 'abema-account-unavailable': return 'Check connection';
    case 'replay-ended': return 'Play again';
    case 'broadcast-ended': return 'Retry';
    case 'not-live-yet': return 'Check now';
    case 'live-window-expired': return 'Go live';
    case 'player-failed':
      if (failure.playerCode === 1002) return 'Go live';
      return failure.playerCode === undefined || [1000, 1001, 1003, 2000, 2001, 2002].includes(failure.playerCode) ? 'Retry' : undefined;
    case 'network-failed': case 'network-security-failed': case 'preparation-timeout': case 'live-position-failed':
    case 'media-not-found': case 'catalog-rate-limited': case 'channel-not-airing': case 'channel-not-open':
    case 'route-switching': case 'routes-exhausted': return 'Retry';
    case 'http-rejected': return status === 408 || status === 429 || status !== undefined && status >= 500 && status <= 599 ? 'Retry' : undefined;
    default: return undefined;
  }
}

export interface ClockFormat { timeZone?: string; locale?: string }

// An off-air refusal looks identical after every Retry (#557), so it names when
// it was last checked. Seconds make a quick repeat visibly different.
export function channelNotAiringMessage(failure: FeedFailure, checkedAtMs: number, format: ClockFormat = {}): string {
  const time = new Intl.DateTimeFormat(format.locale, { timeStyle: 'medium', timeZone: format.timeZone }).format(checkedAtMs);
  return `${feedViewerMessage(failure)}\nLast checked at ${time}.`;
}
