import type { TwitchAppAccountReason } from './twitch-app-account';
import type { MediaCheckpoint, MediaRefusal, TwitchMediaDiagnostic } from './twitch-media-diagnostic';
import type { TwitchLivePermission, TwitchLiveReason } from './twitch-proof';
import { feedFailureReason, scheduledStart, type FeedFailure, type FeedFailureReason, type FeedFailureRoute } from './feed-failure';

// A closed list must name every member of its type, so a new provider value
// cannot reach the Status panel without being admitted here first.
const closed = <T extends string>() => <const U extends readonly T[]>(values: [T] extends [U[number]] ? U : never): readonly T[] => values;

export const PLAYBACK_FAILURE_STAGES = closed<PlaybackFailureStage>()(
  ['account', 'identity', 'stream', 'gql', 'permission', 'media', 'timeout', 'cleanup', 'cancelled', 'unknown']);
export type PlaybackFailureStage = 'account' | 'identity' | 'stream' | 'gql' | 'permission' | 'media' | 'timeout' |
  'cleanup' | 'cancelled' | 'unknown';
// The step in progress when the feed failed. Twitch source requests, ABEMA
// guest setup steps (an ABEMA live channel or broadcast reads the region,
// channel or slot instead of the program and gateway), then the owned
// media/frame load after a source exists.
export type PlaybackFailurePhase = 'setup' | 'source' | 'identity' | 'stream' | 'gql' | 'confirm' |
  'runtime' | 'guest' | 'profile' | 'token' | 'program' | 'gateway' | 'region' | 'channel' | 'slot' | 'selection' | 'media';
export const PLAYBACK_FAILURE_PHASES = closed<PlaybackFailurePhase>()(['setup', 'source', 'identity', 'stream', 'gql', 'confirm',
  'runtime', 'guest', 'profile', 'token', 'program', 'gateway', 'region', 'channel', 'slot', 'selection', 'media']);
// 'invalidated': the shared account was retired without a recorded reason.
export type PlaybackAccountReason = TwitchAppAccountReason | 'invalidated';
const ACCOUNT_REASONS = closed<PlaybackAccountReason>()(['network', 'invalid-response', 'validation-failed', 'expired', 'denied',
  'cancelled', 'storage-failed', 'stale', 'busy', 'cleanup-unconfirmed', 'invalidated']);
const LIVE_STATUSES = closed<TwitchLivePermission['status']>()(['not-forbidden', 'forbidden', 'unavailable']);
const LIVE_REASONS = closed<TwitchLiveReason>()(['NONE', 'UNAUTHORIZED', 'UNAUTHORIZED_ENTITLEMENTS', 'GEOBLOCKED',
  'CHANNEL_RESTRICTED_BANNED_USER', 'absent', 'other']);
const CHECKPOINTS = closed<MediaCheckpoint>()(['sdk', 'request-filter', 'plugin-admission', 'fetch-admission', 'fetch', 'response',
  'body', 'complete', 'load-timeout']);
const REFUSALS = closed<MediaRefusal>()(['policy', 'fetch-rejected', 'fetch-timeout', 'fetch-aborted', 'http-status', 'body-read',
  'body-limit', 'processing', 'sdk', 'load-timeout']);
const REQUEST_KINDS = closed<NonNullable<TwitchMediaDiagnostic['requestKind']>>()(['manifest', 'segment', 'other']);
const METHODS = closed<NonNullable<TwitchMediaDiagnostic['method']>>()(['GET', 'HEAD', 'OTHER']);

// Only closed values, bounded numbers, booleans and the user's own route
// display names. Never URLs, tokens, identities, provider response text or
// error messages.
export interface PlaybackFailure {
  stage: PlaybackFailureStage;
  phase?: PlaybackFailurePhase;
  // The feed's Android failure reason, set by the provider adapter that knows
  // it (PrototypeFailureReason); feedFailureOf falls back on the stage.
  reason?: FeedFailureReason;
  // A provider's scheduled start for a show that isn't live yet (#587).
  scheduledStartMs?: number;
  httpStatus?: number;
  gqlErrors?: boolean;
  accountReason?: PlaybackAccountReason;
  livePermission?: TwitchLivePermission;
  media?: TwitchMediaDiagnostic;
  // The route engine's: the routes a route failure names, and whether the
  // provider startup selected no route.
  routes?: FeedFailureRoute[];
  startup?: boolean;
}

// Carries a classification beside an unchanged fail-closed error message.
export class PlaybackFailureError extends Error {
  readonly failure: PlaybackFailure;
  constructor(message: string, failure: PlaybackFailure) {
    super(message);
    this.failure = playbackFailureView(failure) ?? { stage: 'unknown' };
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

// The only path into the Status panel: copies whitelisted own data fields
// whose values belong to the closed sets above, and drops everything else.
export function playbackFailureView(value: unknown): PlaybackFailure | undefined {
  try {
    if (!value || typeof value !== 'object') return undefined;
    const result: PlaybackFailure = { stage: member(PLAYBACK_FAILURE_STAGES, field(value, 'stage')) ?? 'unknown' };
    const phase = member(PLAYBACK_FAILURE_PHASES, field(value, 'phase'));
    if (phase) result.phase = phase;
    const reason = feedFailureReason(field(value, 'reason'));
    if (reason) result.reason = reason;
    const start = scheduledStart(field(value, 'scheduledStartMs'));
    if (start !== undefined && reason === 'not-live-yet') result.scheduledStartMs = start;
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
    const routes = field(value, 'routes');
    if (Array.isArray(routes) && routes.length <= 8) {
      const named = routes.flatMap((route: unknown): FeedFailureRoute[] => {
        if (!route || typeof route !== 'object') return [];
        const kind = field(route, 'kind'), title = field(route, 'title');
        return kind === 'systemNetwork' ? [{ kind }] : kind === 'imported' && typeof title === 'string' && title.length <= 48 ? [{ kind, title }] : [];
      });
      if (named.length === routes.length && named.length) result.routes = named;
    }
    if (field(value, 'startup') === true) result.startup = true;
    return result;
  } catch { return { stage: 'unknown' }; }
}

// The feed's failure as the viewer shows it: the adapter's reason, else
// Android's fallback for the step that failed. A session that failed with no
// classification (a controlled fixture's player) failed in its player.
export function feedFailureOf(failure: PlaybackFailure | undefined): FeedFailure {
  if (!failure) return { reason: 'player-failed' };
  const reason = failure.reason ?? (failure.stage === 'timeout' ? 'preparation-timeout' : failure.stage === 'cleanup' ? 'cleanup-failed' :
    failure.stage === 'cancelled' ? 'stopped' : failure.stage === 'media' ? 'player-failed' : 'preparation-failed');
  // Android shows a refusal's status (300 to 599) only with the reasons that name one.
  const status = (reason === 'http-rejected' || reason === 'media-not-found') && failure.httpStatus !== undefined &&
    failure.httpStatus >= 300 ? failure.httpStatus : undefined;
  return { reason, ...(status === undefined ? {} : { httpStatus: status }),
    ...(reason === 'not-live-yet' && failure.scheduledStartMs !== undefined ? { scheduledStartMs: failure.scheduledStartMs } : {}),
    ...(failure.routes && (reason === 'route-failed' && failure.routes.length === 1 || reason === 'routes-exhausted') ? { routes: failure.routes } : {}),
    ...(failure.startup ? { startup: true } : {}) };
}
