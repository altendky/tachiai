import type { FeedFailureReason } from './feed-failure';
import type { PlaybackAccountReason } from './playback-failure';
import type { PlayerFailureCategory } from '../../../build/core/web/tachiai_core_web.js';
import type { MediaRefusal, TwitchMediaDiagnostic } from './twitch-media-diagnostic';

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

// Android's reason for a refused owned media request, observed before the
// player fails (TwitchNativeEventDispatcher): a missing playlist or segment,
// an HTTP refusal, the media network policy, a request that failed or timed
// out without a usable response, or the media size limit. Undefined for a
// request that wasn't refused this way.
export function twitchRequestReason(http: number | undefined, refusal: MediaRefusal | undefined): FeedFailureReason | undefined {
  if (http !== undefined && http >= 400) return http === 404 ? 'media-not-found' : 'http-rejected';
  switch (refusal) {
    case 'policy': return 'media-blocked';
    case 'fetch-rejected': case 'fetch-timeout': case 'body-read': return 'network-failed';
    case 'body-limit': return 'playback-limit';
    default: return undefined;
  }
}

// The core's neutral category for a Shaka player error, as Android maps
// Media3's codes. Only the category is passed on; Shaka's numbers mean
// something different from Media3's and stay in the Status panel. A live feed whose
// playhead fell behind the seek range fell behind the live window.
export function shakaPlayerCategory(sdkCategory: number | undefined, sdkCode: number | undefined,
  behindLiveWindow: boolean): PlayerFailureCategory | undefined {
  if (behindLiveWindow) return 'behindLiveWindow';
  if (sdkCategory === undefined) return undefined;
  // Shaka's network errors: 1002 HTTP_ERROR, 1003 TIMEOUT.
  if (sdkCategory === 1) return sdkCode === 1002 ? 'ioConnectionFailed' : sdkCode === 1003 ? 'ioConnectionTimeout' : 'ioUnspecified';
  return 'unspecified';
}

// The player's own failure, after any refused request: a DRM error (Shaka
// category 6) is a license failure, anything else the player's.
export const twitchPlayerReason = (media: TwitchMediaDiagnostic): FeedFailureReason =>
  media.sdkCategory === 6 ? 'license-failed' : 'player-failed';
