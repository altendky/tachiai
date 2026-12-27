import type { TwitchAppAccountReason } from './twitch-app-account';
import type { MediaCheckpoint, MediaRefusal, TwitchMediaDiagnostic } from './twitch-media-diagnostic';
import type { TwitchLivePermission, TwitchLiveReason } from './twitch-proof';
import type { FailureRoute, PlaybackFailureStage as CorePlaybackFailureStage, PlayerFailureCategory,
  ProviderStartupFailure } from '../../../build/core/web/tachiai_core_web.js';
import type { TimingCore } from './player';
import { coreFeedReason, feedFailure, feedFailureReason, PLAYER_FAILURE_CATEGORIES, scheduledStart, webFeedReason, type FeedFailure,
  type FeedFailureReason, type FeedObservation } from './feed-failure';

// A closed list must name every member of its type, so a new provider value
// cannot reach the Status panel without being admitted here first.
const closed = <T extends string>() => <const U extends readonly T[]>(values: [T] extends [U[number]] ? U : never): readonly T[] => values;

export const PLAYBACK_FAILURE_STAGES = closed<PlaybackFailureStage>()(
  ['account', 'identity', 'stream', 'gql', 'permission', 'media', 'timeout', 'cleanup', 'cancelled', 'unknown']);
// The core's PlaybackFailureStage.
export type PlaybackFailureStage = CorePlaybackFailureStage;
// The step in progress when the feed failed. Twitch source requests, ABEMA
// guest setup steps (an ABEMA live channel or broadcast reads the region,
// channel or slot instead of the program and gateway), then the owned
// media/frame load after a source exists, and ABEMA's license request in it.
export type PlaybackFailurePhase = 'setup' | 'source' | 'identity' | 'stream' | 'gql' | 'confirm' |
  'runtime' | 'guest' | 'profile' | 'token' | 'program' | 'gateway' | 'region' | 'channel' | 'slot' | 'selection' | 'media' | 'license';
export const PLAYBACK_FAILURE_PHASES = closed<PlaybackFailurePhase>()(['setup', 'source', 'identity', 'stream', 'gql', 'confirm',
  'runtime', 'guest', 'profile', 'token', 'program', 'gateway', 'region', 'channel', 'slot', 'selection', 'media', 'license']);
// The step ABEMA's provider worker (abema-app-worker.ts) refused in: its
// closed reply, never the provider error behind it.
export type AbemaWorkerStage = 'INPUT' | 'INTEGRITY' | 'GLOBALS' | 'REGISTRATION' | 'FACTORY' | 'GUEST_DTO' | 'SOURCE';
export const ABEMA_WORKER_STAGES = closed<AbemaWorkerStage>()(['INPUT', 'INTEGRITY', 'GLOBALS', 'REGISTRATION', 'FACTORY', 'GUEST_DTO', 'SOURCE']);
// 'invalidated': the shared account was retired without a recorded reason.
export type PlaybackAccountReason = TwitchAppAccountReason | 'invalidated';
const ACCOUNT_REASONS = closed<PlaybackAccountReason>()(['network', 'invalid-response', 'invalid-code', 'validation-failed', 'expired', 'denied',
  'cancelled', 'storage-failed', 'stale', 'busy', 'cleanup-unconfirmed', 'missing', 'invalidated']);
const LIVE_STATUSES = closed<TwitchLivePermission['status']>()(['not-forbidden', 'forbidden', 'unavailable']);
const LIVE_REASONS = closed<TwitchLiveReason>()(['NONE', 'UNAUTHORIZED', 'UNAUTHORIZED_ENTITLEMENTS', 'GEOBLOCKED',
  'CHANNEL_RESTRICTED_BANNED_USER', 'absent', 'other']);
const CHECKPOINTS = closed<MediaCheckpoint>()(['sdk', 'request-filter', 'plugin-admission', 'fetch-admission', 'fetch', 'response',
  'body', 'complete', 'load-timeout']);
const REFUSALS = closed<MediaRefusal>()(['policy', 'fetch-rejected', 'fetch-timeout', 'fetch-aborted', 'http-status', 'body-read',
  'body-limit', 'playlist-unsupported', 'encryption-unsupported', 'processing', 'sdk', 'load-timeout']);
const REQUEST_KINDS = closed<NonNullable<TwitchMediaDiagnostic['requestKind']>>()(['manifest', 'segment', 'other']);
const METHODS = closed<NonNullable<TwitchMediaDiagnostic['method']>>()(['GET', 'HEAD', 'OTHER']);
const PROVIDER_STARTUP_FAILURES = closed<ProviderStartupFailure>()(['transport', 'configurationUnavailable', 'choiceRequired',
  'authentication', 'entitlement', 'drm', 'tls', 'region', 'http', 'rateLimited', 'malformed', 'unknown', 'cancelled', 'deadline',
  'revoked', 'cleanupUnconfirmed']);

// Only closed values, bounded numbers, booleans and the user's own route
// display names. Never URLs, tokens, identities, provider response text or
// error messages.
export interface PlaybackFailure {
  stage: PlaybackFailureStage;
  phase?: PlaybackFailurePhase;
  // ABEMA's worker step, when its worker refused (diagnostics only).
  workerStage?: AbemaWorkerStage;
  // The feed's Android failure reason, set by the provider adapter that knows
  // it (PrototypeFailureReason); feedFailureOf falls back on the stage.
  reason?: FeedFailureReason;
  // A provider's scheduled start for a show that isn't live yet (#587).
  scheduledStartMs?: number;
  // The core's neutral category for a player-failed feed's player error; the
  // SDK's own numbers stay in media.
  playerCategory?: PlayerFailureCategory;
  httpStatus?: number;
  gqlErrors?: boolean;
  accountReason?: PlaybackAccountReason;
  livePermission?: TwitchLivePermission;
  media?: TwitchMediaDiagnostic;
  // The route engine's: the routes a route failure names, and the closed
  // reason a provider startup selected no route.
  routes?: FailureRoute[];
  // A provider's temporary failure while the feed prepared (its account
  // check), which may continue an active recovery (the core's record).
  transientPreparation?: boolean;
  startup?: ProviderStartupFailure;
}

// Carries a classification beside an unchanged fail-closed error message.
// Only a failure from the route engine names routes, read with the core's limits.
export class PlaybackFailureError extends Error {
  readonly failure: PlaybackFailure;
  constructor(message: string, failure: PlaybackFailure, core?: FailureLimitsCore) {
    super(message);
    this.failure = playbackFailureView(core, failure) ?? { stage: 'unknown' };
  }
}
export function playbackFailureOf(error: unknown): PlaybackFailure | undefined {
  return error instanceof PlaybackFailureError ? error.failure : undefined;
}
export function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

const member = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  typeof value === 'string' && (values as readonly string[]).includes(value) ? value as T : undefined;
const bounded = (value: unknown, maximum: number): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : undefined;
const field = (value: object, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
};

// The core's bounds on what a failure names.
export type FailureLimitsCore = Pick<TimingCore, 'feedFailureLimits'>;

// The only path into the Status panel: copies whitelisted own data fields
// whose values belong to the closed sets above, and drops everything else.
// Its routes and a scheduled start are kept only within the core's limits,
// so not without them.
export function playbackFailureView(core: FailureLimitsCore | undefined, value: unknown): PlaybackFailure | undefined {
  try {
    if (!value || typeof value !== 'object') return undefined;
    const result: PlaybackFailure = { stage: member(PLAYBACK_FAILURE_STAGES, field(value, 'stage')) ?? 'unknown' };
    const phase = member(PLAYBACK_FAILURE_PHASES, field(value, 'phase'));
    if (phase) result.phase = phase;
    const workerStage = member(ABEMA_WORKER_STAGES, field(value, 'workerStage'));
    if (workerStage) result.workerStage = workerStage;
    const reason = feedFailureReason(field(value, 'reason'));
    if (reason) result.reason = reason;
    const start = core ? scheduledStart(field(value, 'scheduledStartMs'), core.feedFailureLimits().scheduledStartEpochMs) : undefined;
    if (start !== undefined && reason === 'not-live-yet') result.scheduledStartMs = start;
    const category = member(PLAYER_FAILURE_CATEGORIES, field(value, 'playerCategory'));
    if (category && reason === 'player-failed') result.playerCategory = category;
    const status = httpStatus(field(value, 'httpStatus'));
    if (status !== undefined) result.httpStatus = status;
    const gql = field(value, 'gqlErrors');
    if (typeof gql === 'boolean') result.gqlErrors = gql;
    const account = member(ACCOUNT_REASONS, field(value, 'accountReason'));
    if (account) result.accountReason = account;
    const permission = field(value, 'livePermission');
    if (permission && typeof permission === 'object') {
      const status = member(LIVE_STATUSES, field(permission, 'status')), reason = member(LIVE_REASONS, field(permission, 'reason'));
      if (status && reason) result.livePermission = { status, reason };
    }
    const media = field(value, 'media');
    const checkpoint = media && typeof media === 'object' ? member(CHECKPOINTS, field(media, 'checkpoint')) : undefined;
    if (media && typeof media === 'object' && checkpoint) {
      const refusal = member(REFUSALS, field(media, 'refusal')), requestKind = member(REQUEST_KINDS, field(media, 'requestKind'));
      const method = member(METHODS, field(media, 'method'));
      const sdkCategory = bounded(field(media, 'sdkCategory'), 10), sdkCode = bounded(field(media, 'sdkCode'), 99999);
      result.media = { checkpoint, ...(refusal ? { refusal } : {}), ...(requestKind ? { requestKind } : {}),
        ...(method ? { method } : {}), ...(sdkCategory ? { sdkCategory } : {}), ...(sdkCode ? { sdkCode } : {}) };
    }
    const routes = field(value, 'routes'), limits = core?.feedFailureLimits();
    if (limits && Array.isArray(routes) && routes.length <= limits.routes) {
      const named = routes.flatMap((route: unknown): FailureRoute[] => {
        if (!route || typeof route !== 'object') return [];
        const kind = field(route, 'kind'), title = field(route, 'title');
        return kind === 'systemNetwork' ? [{ kind }] : kind === 'imported' && typeof title === 'string' && title.length <= limits.routeTitle ? [{ kind, title }] : [];
      });
      if (named.length === routes.length && named.length) result.routes = named;
    }
    const startup = member(PROVIDER_STARTUP_FAILURES, field(value, 'startup'));
    if (startup) result.startup = startup;
    if (field(value, 'transientPreparation') === true) result.transientPreparation = true;
    return result;
  } catch { return { stage: 'unknown' }; }
}

// The adapter's reason, else the core's fallback for the step that failed
// (playback_failure_reason, as Android's).
export type FailureReasonCore = Pick<TimingCore, 'playbackFailureReason'>;
const failureReason = (core: FailureReasonCore, failure: PlaybackFailure): FeedFailureReason =>
  webFeedReason(core.playbackFailureReason(failure.stage, failure.reason === undefined ? null : coreFeedReason(failure.reason)));

// The shared core's rule for the HTTP status a failure carries (#1185).
export type FailureStatusCore = Pick<TimingCore, 'feedFailureHttpStatus'> & FailureReasonCore;

// The feed's failure as the core sees it. Its HTTP status is the core's
// choice from the failed request's status, as Android's.
export function feedFailureOf(core: FailureStatusCore, failure: PlaybackFailure | undefined): FeedFailure {
  if (!failure) return feedFailure('playerFailed');
  const reason = failureReason(core, failure);
  const status = core.feedFailureHttpStatus(coreFeedReason(reason), failure.httpStatus ?? null) ?? null;
  // Routes only as route-failed's one route or routes-exhausted's distinct
  // list, as the core's record allows.
  const routes = failure.routes ?? [], distinct = routes.every((route, index) =>
    routes.findIndex(other => JSON.stringify(other) === JSON.stringify(route)) === index);
  return feedFailure(coreFeedReason(reason), { httpStatus: status,
    player: reason === 'player-failed' && failure.playerCategory ? { category: failure.playerCategory, code: null } : null,
    scheduledStartEpochMs: reason === 'not-live-yet' ? failure.scheduledStartMs ?? null : null,
    routes: reason === 'route-failed' && routes.length === 1 || reason === 'routes-exhausted' && distinct ? [...routes] : [],
    startup: failure.startup ?? null, transientPreparation: failure.transientPreparation === true });
}

// A session's single failure as Android's fail(value) records it: the core's
// playback_failure_observation remembers a stop, keeps a failure without a
// classification as a fallback and anything else as an explicit terminal
// failure.
export type FailureObservationCore = Pick<TimingCore, 'playbackFailureObservation'>;
export function failureObservation(core: FailureObservationCore, failure: PlaybackFailure): FeedObservation<PlaybackFailure> {
  return { kind: core.playbackFailureObservation(failure.stage, failure.reason === undefined ? null : coreFeedReason(failure.reason)), failure };
}
