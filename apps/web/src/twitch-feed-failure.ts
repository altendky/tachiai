import type { FeedFailureReason } from './feed-failure';
import type { PlaybackAccountReason } from './playback-failure';
import type { TwitchMediaDiagnostic } from './twitch-media-diagnostic';

// Twitch's closed refusals as Android's feed failure reasons
// (PrototypeTwitchSession and its catalog and native player outcomes).

// Android's feed reason for the shared Twitch login's closed refusal
// (PrototypeTwitchSession's account phases): missing, expired or superseded,
// unreadable, rejected, or a request that failed before Twitch answered.
export function twitchAccountFeedReason(reason: PlaybackAccountReason | undefined): FeedFailureReason {
  switch (reason) {
    case 'network': return 'network-failed';
    case 'expired': case 'stale': case 'invalidated': return 'login-expired';
    case 'storage-failed': return 'login-unavailable';
    case 'validation-failed': case 'denied': return 'login-rejected';
    case 'cancelled': return 'stopped';
    case 'cleanup-unconfirmed': return 'cleanup-failed';
    default: return 'preparation-failed';
  }
}

// Android's catalog reasons for Helix identity and stream requests
// (catalogValue): sign-in refusals need the connection, rate limits wait,
// anything else is temporarily unavailable.
export function twitchCatalogFeedReason(status: number | undefined): FeedFailureReason {
  return status === 401 || status === 403 ? 'catalog-connection-required' : status === 429 ? 'catalog-rate-limited' : 'catalog-unavailable';
}

// Android's reasons for an owned media failure (BoundedNativePlayer's request
// and player outcomes): a missing playlist or segment, an HTTP refusal, the
// media network policy, a request that failed or timed out without a usable
// response, the media size limit, the load deadline, a license refusal, else
// the player. The SDK's own codes are diagnostics only; they are not
// Android's player codes.
export function twitchMediaReason(http: number | undefined, media: TwitchMediaDiagnostic): FeedFailureReason {
  if (http !== undefined && http >= 400) return http === 404 ? 'media-not-found' : 'http-rejected';
  switch (media.refusal) {
    case 'policy': return 'media-blocked';
    case 'fetch-rejected': case 'fetch-timeout': case 'body-read': return 'network-failed';
    case 'body-limit': return 'playback-limit';
    case 'load-timeout': return 'preparation-timeout';
    default: break;
  }
  // Shaka error categories: 1 network, 6 DRM.
  if (media.sdkCategory === 6) return 'license-failed';
  if (media.sdkCategory === 1) return 'network-failed';
  return 'player-failed';
}
