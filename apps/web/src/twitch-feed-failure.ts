import { webFeedReason, type FeedFailureReason } from './feed-failure';
import type { PlaybackAccountReason } from './playback-failure';
import type { PlayerFailureCategory, ProviderMediaEvent, TwitchPreparationStep } from '../../../build/core/web/tachiai_core_web.js';
import type { MediaRefusal, TwitchMediaDiagnostic } from './twitch-media-diagnostic';
import { AppCatalogError } from './app-services';

// Twitch's closed refusals as Android's feed failure reasons. The reasons
// are the shared core's (#991), as Android's PrototypeTwitchSession and
// TwitchNativeEventDispatcher take them; this maps the web's outcomes onto
// the core's neutral steps and events.
export type FeedOutcomeCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'providerMediaFailureReason' | 'twitchCatalogFeedFailureReason' | 'twitchPreparationFailureReason'>;
export type MediaRequestCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'providerMediaFailureReason' | 'providerMediaResponseEvent'>;

// The shared Twitch login's closed refusal as a preparation step: missing,
// expired or superseded, unreadable, rejected, a request that failed before
// Twitch answered, a cancellation or unconfirmed cleanup.
const ACCOUNT_STEPS: Partial<Record<PlaybackAccountReason, TwitchPreparationStep>> = {
  missing: 'loginMissing', network: 'networkFailed', expired: 'loginExpired', stale: 'loginExpired', invalidated: 'loginExpired',
  'storage-failed': 'loginUnavailable', 'validation-failed': 'loginRejected', denied: 'loginRejected',
  cancelled: 'cancelled', 'cleanup-unconfirmed': 'cleanupUnconfirmed' };
export function twitchAccountFeedReason(core: FeedOutcomeCore, reason: PlaybackAccountReason | undefined): FeedFailureReason {
  const step = reason === undefined ? undefined : ACCOUNT_STEPS[reason];
  const decided = step === undefined ? null : core.twitchPreparationFailureReason(step, null, false);
  return decided === null ? 'preparation-failed' : webFeedReason(decided);
}

// The playback access request's answer (Android's ACCESS phase): a missing
// stream, an HTTP refusal, or an answered but unusable token.
export function twitchAccessFeedReason(core: FeedOutcomeCore, status: number | undefined): FeedFailureReason {
  const decided = core.twitchPreparationFailureReason('playbackAccess', status ?? null, true);
  return decided === null ? 'preparation-failed' : webFeedReason(decided);
}

// A Helix identity or stream request's failure (Android's catalogValue):
// the catalog's own failure category, temporary when it has none.
export function twitchCatalogFeedReason(core: FeedOutcomeCore, error: unknown): FeedFailureReason {
  const failure = error instanceof AppCatalogError ? error.failure.toLowerCase().replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) : 'temporary';
  return webFeedReason(core.twitchCatalogFeedFailureReason(failure as Parameters<FeedOutcomeCore['twitchCatalogFeedFailureReason']>[0], null));
}

// A refused owned media request, observed before the player fails, as a
// media event: an HTTP refusal, the media network policy, a request that
// failed or timed out without a usable response, or the media size limit.
// Undefined for a request that wasn't refused this way. Which response
// status is a refusal is the shared core's, as on Android (#1234).
export function twitchRequestReason(core: MediaRequestCore, http: number | undefined, refusal: MediaRefusal | undefined): FeedFailureReason | undefined {
  let event: ProviderMediaEvent | undefined;
  if (refusal === 'http-status') event = core.providerMediaResponseEvent(http ?? null) ?? undefined;
  else if (refusal === 'policy') event = 'sourceNotAllowed';
  else if (refusal === 'fetch-rejected' || refusal === 'fetch-timeout' || refusal === 'body-read') event = 'requestFailed';
  else if (refusal === 'body-limit') event = 'limitReached';
  return event === undefined ? undefined : webFeedReason(core.providerMediaFailureReason(event, http ?? null));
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
