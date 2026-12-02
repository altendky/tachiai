import type { TwitchAppAccountReason } from './twitch-app-account';
import type { MediaCheckpoint, MediaRefusal, TwitchMediaDiagnostic } from './twitch-media-diagnostic';
import type { TwitchLivePermission, TwitchLiveReason } from './twitch-proof';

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
// A provider refusal with its own feed message, Android's
// PrototypeFailureReason for the same refusal: NOT_LIVE_YET, CHANNEL_NOT_OPEN,
// UNSUPPORTED_MEDIA and PREPARATION_FAILED.
export type PlaybackNotice = 'not-live-yet' | 'channel-not-open' | 'unsupported-media' | 'preparation-failed';
export const PLAYBACK_NOTICES = closed<PlaybackNotice>()(['not-live-yet', 'channel-not-open', 'unsupported-media', 'preparation-failed']);
// Android's exact texts (PrototypeFeedFailure.kt), one sentence per line.
export const PLAYBACK_NOTICE_TEXT: Readonly<Record<PlaybackNotice, string>> = {
  'not-live-yet': 'This show hasn\'t started yet.',
  'channel-not-open': 'This channel isn\'t open for viewing right now.\nIt may be between broadcasts. Try again when the program starts.',
  'unsupported-media': 'This prototype cannot play the media format or provider configuration.',
  'preparation-failed': 'The provider could not prepare this feed.',
};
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

// Only closed values, bounded numbers and booleans. Never URLs, tokens,
// identities, provider response text or error messages.
export interface PlaybackFailure {
  stage: PlaybackFailureStage;
  phase?: PlaybackFailurePhase;
  notice?: PlaybackNotice;
  httpStatus?: number;
  gqlErrors?: boolean;
  accountReason?: PlaybackAccountReason;
  livePermission?: TwitchLivePermission;
  media?: TwitchMediaDiagnostic;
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
    const notice = member(PLAYBACK_NOTICES, field(value, 'notice'));
    if (notice) result.notice = notice;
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
    return result;
  } catch { return { stage: 'unknown' }; }
}
