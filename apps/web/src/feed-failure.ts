import type { FeedFailure, FeedFailureLatchEvent, FeedFailureLatchState, FeedFailureReason as CoreFeedFailureReason,
  MediaAttemptOutcome, PlayerFailureCategory } from '../../../build/core/web/tachiai_core_web.js';
import type { TimingCore } from './player';

// The web's names for the shared core's feed failure reasons (#991). The core
// decides recovery actions, messages, which cause wins and waiting; this maps
// the web's closed, kebab-case classification onto its records. Only closed
// reasons and bounded numbers; never URLs, tokens or provider text.

export type { FeedFailure };

type Kebab<S extends string> = S extends `${infer Head}${infer Tail}` ?
  `${Head extends Lowercase<Head> ? Head : `-${Lowercase<Head>}`}${Kebab<Tail>}` : S;
export type FeedFailureReason = Kebab<CoreFeedFailureReason>;

// A closed list must name every member of its type (checked at compile time).
const closed = <T extends string>() => <const U extends readonly T[]>(values: [T] extends [U[number]] ? U : never): readonly T[] => values;
export const FEED_FAILURE_REASONS = closed<FeedFailureReason>()(['login-missing', 'login-expired', 'login-unavailable',
  'login-rejected', 'abema-account-unavailable', 'catalog-connection-required', 'catalog-unavailable', 'catalog-rate-limited',
  'media-not-found', 'http-rejected', 'network-failed', 'network-security-failed', 'route-failed', 'route-switching',
  'routes-exhausted', 'media-blocked', 'media-approval-required', 'unsupported-media', 'license-failed', 'preparation-timeout',
  'preparation-failed', 'channel-not-airing', 'channel-not-open', 'not-live-yet', 'player-failed', 'replay-ended',
  'broadcast-ended', 'playback-limit', 'live-position-failed', 'live-window-expired', 'original-player-not-paused',
  'cleanup-failed', 'stopped', 'provider-removed', 'stream-removed', 'abema-not-free', 'abema-window-ended',
  'abema-region-refused', 'abema-restricted']);
export const feedFailureReason = (value: unknown): FeedFailureReason | undefined =>
  typeof value === 'string' && (FEED_FAILURE_REASONS as readonly string[]).includes(value) ? value as FeedFailureReason : undefined;

export const coreFeedReason = (reason: FeedFailureReason): CoreFeedFailureReason =>
  reason.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as CoreFeedFailureReason;
export const webFeedReason = (reason: CoreFeedFailureReason): FeedFailureReason =>
  reason.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`) as FeedFailureReason;

// The core's reason for a media request its retry rule gave up on after an
// attempt that failed this way (#1346), as Android's rememberMediaGaveUp asks
// it: a 'gaveUp' observation. Undefined when the request's own observation
// and the player's failure keep their order.
export type GaveUpCore = Pick<TimingCore, 'mediaRetryGaveUpReason'>;
export function mediaGaveUpReason(core: GaveUpCore, outcome: MediaAttemptOutcome | undefined): FeedFailureReason | undefined {
  const reason = outcome ? core.mediaRetryGaveUpReason(outcome) : undefined;
  return reason ? webFeedReason(reason) : undefined;
}

export const PLAYER_FAILURE_CATEGORIES = closed<PlayerFailureCategory>()(['unspecified', 'remote', 'behindLiveWindow', 'timeout',
  'ioUnspecified', 'ioConnectionFailed', 'ioConnectionTimeout', 'liveStreamMissing', 'other']);

// An untrusted scheduled start within the core's bound (feed_failure_limits).
export const scheduledStart = (value: unknown, maximum: number): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= maximum ? value : undefined;

// A core failure record with only the given fields.
export const feedFailure = (reason: CoreFeedFailureReason, fields: Partial<FeedFailure> = {}): FeedFailure =>
  ({ reason, httpStatus: null, player: null, transientPreparation: false, scheduledStartEpochMs: null, routes: [], startup: null, ...fields });

// One failure a feed observed, in order, for the core's failure latch
// (Android's PrototypeFeedFailureLatch): an observation during preparation or
// playback, an explicit terminal failure, a fallback kept only when nothing
// else was observed, or the core's reason for a media request its retry rule
// gave up on (#1346), which the player failure that follows does not replace.
export type FeedObservationKind = 'remember' | 'terminal' | 'fallback' | 'gaveUp';
export interface FeedObservation<T> { readonly kind: FeedObservationKind; readonly failure: T }

// The observation a feed reports: the latch's reported slot, traced back to
// the observation that filled it. Undefined before any observation.
export function reportedObservation<T>(core: TimingCore, observations: readonly FeedObservation<T>[],
  feed: (value: T) => FeedFailure): T | undefined {
  let state: FeedFailureLatchState | null = null;
  const filled: Partial<Record<'first' | 'terminal' | 'specific', number>> = {};
  for (const [index, observation] of observations.entries()) {
    const failure = feed(observation.failure);
    const event: FeedFailureLatchEvent = observation.kind === 'remember' ? { kind: 'remember', failure } :
      observation.kind === 'fallback' ? { kind: 'rememberFallbackIfEmpty', failure } :
        observation.kind === 'gaveUp' ? { kind: 'rememberMediaGaveUp', failure } :
          { kind: 'rememberTerminal', failure, fromInactivePlayerBudget: false };
    const next = core.feedFailureLatchApply(state, [event]);
    for (const slot of ['first', 'terminal', 'specific'] as const)
      if (JSON.stringify(next[slot]) !== JSON.stringify(state?.[slot] ?? null)) filled[slot] = index;
    state = next;
  }
  const slot = state?.reported, index = slot ? filled[slot] : undefined;
  return index === undefined ? undefined : observations[index].failure;
}
