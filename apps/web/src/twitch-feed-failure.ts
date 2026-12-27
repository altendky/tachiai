import { webFeedReason, type FeedFailureReason } from './feed-failure';
import type { PlaybackAccountReason } from './playback-failure';
import type { PlayerFailureCategory, ProviderMediaEvent, TwitchAccountState, TwitchAuthFailure, TwitchPreparationStep } from '../../../build/core/web/tachiai_core_web.js';
import type { MediaRefusal, TwitchMediaDiagnostic } from './twitch-media-diagnostic';
import { AppCatalogError } from './app-services';

// Twitch's closed refusals as Android's feed failure reasons. The reasons
// are the shared core's (#991), as Android's PrototypeTwitchSession and
// TwitchNativeEventDispatcher take them; this maps the web's outcomes onto
// the core's neutral steps and events.
export type FeedOutcomeCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'providerMediaFailureReason' | 'twitchCatalogFeedFailureReason' | 'twitchPreparationFailureReason' | 'twitchAccountPreparationStep'>;
export type MediaRequestCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'providerMediaFailureReason' | 'providerMediaResponseEvent'>;

// The shared Twitch login's closed refusal as the saved account's state and
// failure, as Android's session names them: missing, a temporary failure
// (no answer, or an unusable one), expired, superseded, unreadable or
// rejected. The core decides the preparation step, as on Android
// (twitch_account_preparation_step, #1491). A cancellation and unconfirmed
// cleanup are steps of their own.
const ACCOUNT_STATES: Partial<Record<PlaybackAccountReason, [TwitchAccountState, TwitchAuthFailure | null]>> = {
  missing: ['missing', null], network: ['temporaryFailure', 'network'], 'invalid-response': ['temporaryFailure', 'invalidResponse'],
  expired: ['reconnectRequired', 'expired'], stale: ['superseded', null], invalidated: ['superseded', null],
  'storage-failed': ['storageFailure', null], 'validation-failed': ['reconnectRequired', 'rejected'], denied: ['reconnectRequired', 'rejected'] };
const OWN_STEPS: Partial<Record<PlaybackAccountReason, TwitchPreparationStep>> = { cancelled: 'cancelled', 'cleanup-unconfirmed': 'cleanupUnconfirmed' };
export function twitchAccountFeedReason(core: FeedOutcomeCore, reason: PlaybackAccountReason | undefined): FeedFailureReason {
  const account = reason === undefined ? undefined : ACCOUNT_STATES[reason];
  const step = reason === undefined ? undefined : account ? core.twitchAccountPreparationStep(...account) ?? undefined : OWN_STEPS[reason];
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
// failed or timed out without a usable response, the media size limit, or
// a playlist the core's admission refused (#1497), as Android's parser.
// Undefined for a request that wasn't refused this way. Which response
// status is a refusal is the shared core's, as on Android (#1234).
export function twitchRequestReason(core: MediaRequestCore, http: number | undefined, refusal: MediaRefusal | undefined): FeedFailureReason | undefined {
  let event: ProviderMediaEvent | undefined;
  if (refusal === 'http-status') event = core.providerMediaResponseEvent(http ?? null) ?? undefined;
  else if (refusal === 'policy') event = 'sourceNotAllowed';
  else if (refusal === 'fetch-rejected' || refusal === 'fetch-timeout' || refusal === 'body-read') event = 'requestFailed';
  else if (refusal === 'body-limit') event = 'limitReached';
  else if (refusal === 'playlist-unsupported') event = 'playlistUnsupported';
  else if (refusal === 'encryption-unsupported') event = 'encryptionUnsupported';
  return event === undefined ? undefined : webFeedReason(core.providerMediaFailureReason(event, http ?? null));
}

// The player's own failure, after any refused request, from Shaka's error
// as the shared core maps it (shaka_player_failure, #1372): a DRM error is a
// license failure, anything else the player's with the core's neutral
// category, as Android maps Media3's codes. Shaka's numbers stay in the
// Status panel. A live feed whose playhead fell behind the seek range fell
// behind the live window. Otherwise streamMissing (the core's
// live_stream_missing for the request whose error this is) names the cause,
// so the text says that the stream was not found (#1661).
export type PlayerFailureCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'providerMediaFailureReason' | 'shakaPlayerFailure'>;
export function twitchPlayerFailure(core: PlayerFailureCore, media: TwitchMediaDiagnostic, behindLiveWindow: boolean, streamMissing = false):
  { reason: FeedFailureReason; category?: PlayerFailureCategory } {
  const failure = core.shakaPlayerFailure(media.sdkCategory ?? null, media.sdkCode ?? null, behindLiveWindow);
  const category = streamMissing && !behindLiveWindow && failure.event === 'playerFailed' ? 'liveStreamMissing' : failure.category;
  return { reason: webFeedReason(core.providerMediaFailureReason(failure.event, null)), ...(category ? { category } : {}) };
}
