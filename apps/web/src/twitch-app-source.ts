import type { AppResource } from './app-config';
import { loadTwitchHelixCore, TwitchAppCatalog, TwitchLiveUnavailable, twitchAppAnswer, type TwitchAccountRequests, type TwitchHelixCore } from './twitch-app-catalog';
import { twitchAppAccountFailureReason } from './twitch-app-account';
import { webFeedReason, type FeedFailureReason } from './feed-failure';
import { twitchAccessFeedReason, twitchAccountFeedReason, twitchCatalogFeedReason } from './twitch-feed-failure';
import { httpStatus, PlaybackFailureError, type PlaybackFailure, type PlaybackFailureStage } from './playback-failure';
import type { TwitchLivePermission } from './twitch-proof';
import { diagnostic } from './diagnostics';
import { AppCatalogError, type AppCatalogFailure } from './app-services';
import type { TwitchLivePermission as CorePermission, PickerLiveLookup, TwitchSourcePhase } from '../../../build/core/web/tachiai_core_web.js';

// Source requests in order: identity, live stream, playback access (GQL),
// then the identity confirmation, as the shared core names them
// (twitch_source_phase, #1372). Reported before each request is queued.
export type { TwitchSourcePhase };
const STAGES: Record<TwitchSourcePhase, PlaybackFailureStage> = { identity: 'identity', stream: 'stream', gql: 'gql', confirm: 'identity' };
// A scheduled start is kept within the core's limits, so only with its core.
const unavailable = (failure: PlaybackFailure, core?: TwitchHelixCore) => new PlaybackFailureError('Twitch resource unavailable.', failure, core);
// A live answer's permission as diagnostics name it (the core's, #1372).
const livePermission = (core: TwitchHelixCore, permission: CorePermission): TwitchLivePermission =>
  core.twitchLivePermissionCodes(permission) as TwitchLivePermission;

// Android's TwitchBroadcasterRetryGate: a rate-limited identity request holds
// the account's later identity requests until the shared core's deadline.
// A held request fails rate limited at once, without asking Twitch; an
// explicit retry never waits. Only the deadline is kept, while the account is.
// `held` hears a held request, which then fails at its own step.
const retryGates = new WeakMap<TwitchAccountRequests, number>();
async function gated<T>(core: TwitchHelixCore, account: TwitchAccountRequests, held: () => void, run: () => Promise<T>): Promise<T> {
  const deadline = retryGates.get(account);
  if (deadline !== undefined) {
    if (core.catalogRetryGateBlocks(deadline, Date.now())) { held(); throw new AppCatalogError('RATE_LIMITED', deadline); }
    retryGates.delete(account);
  }
  try { return await run(); } catch (error) {
    if (error instanceof AppCatalogError && error.failure === 'RATE_LIMITED')
      retryGates.set(account, core.catalogRetryGateDeadline(retryGates.get(account) ?? null, error.retryAtMs ?? null, Date.now()));
    throw error;
  }
}

// A waiting period's first check of an offline channel (#587), as Android's
// twitchNotLiveFailure: one schedule read for its published start, over the
// same account and route. Any failure leaves the start unknown; a
// rate-limited read holds the account's later requests, as Android's gate.
async function scheduledStart(core: TwitchHelixCore, account: TwitchAccountRequests, broadcasterId: string,
  signal: AbortSignal): Promise<number | undefined> {
  try { return await gated(core, account, () => {}, () => new TwitchAppCatalog(account).scheduleStart(broadcasterId, signal)); }
  catch { return undefined; }
}

// Trusted browser adapter: signed sources never enter public setup or UI state.
// liveChecked hears how a live channel's lookup ended: found, or not found (a
// channel that is not live, or no such broadcaster), for the picker (#1223).
// startLookup: this attempt may ask for an offline channel's published
// scheduled start (the shared core's feed_waiting_lookup).
export async function prepareTwitchAppSource(account: TwitchAccountRequests, resource: AppResource, signal: AbortSignal,
  progress?: (phase: TwitchSourcePhase) => void, liveChecked?: (lookup: PickerLiveLookup) => void, startLookup = false): Promise<string> {
  // Each request records only its step and numeric response status. Every
  // refusal keeps the original message and carries that closed classification.
  let phase: TwitchSourcePhase | undefined, status: number | undefined;
  // The feed reasons are the shared core's (#991); the catalog loads it too.
  let core: TwitchHelixCore;
  try { core = await loadTwitchHelixCore(); } catch { throw unavailable({ stage: 'unknown', phase: 'source' }); }
  const observed: TwitchAccountRequests = { async request(url, options) {
    phase = core.twitchSourcePhase(phase ?? null, new URL(url).pathname);
    status = undefined; progress?.(phase);
    let response: Response;
    try { response = await account.request(url, options); }
    catch (error) {
      const reason = twitchAppAccountFailureReason(error);
      throw unavailable({ stage: 'account', phase, reason: twitchAccountFeedReason(core, reason), ...(reason === undefined ? {} : { accountReason: reason }) });
    }
    status = httpStatus(response.status);
    // Android's phase=ACCESS http=200 line; playback access is its ACCESS.
    diagnostic('twitchPlayback', [['kind', resource.intent === 'VIDEO' ? 'replay' : 'live'], ['phase', phase === 'gql' ? 'ACCESS' : phase],
      ['http', response.status]]);
    return response;
  } };
  // Playback access (Android's ACCESS), or a Helix request's catalog failure.
  const stepReason = (error?: unknown): FeedFailureReason => phase === 'gql' ? twitchAccessFeedReason(core, status) : twitchCatalogFeedReason(core, error);
  const step = (error?: unknown): PlaybackFailure => !phase ? { stage: 'unknown', phase: 'source' } :
    { stage: STAGES[phase], phase, reason: stepReason(error), ...(status === undefined ? {} : { httpStatus: status }) };
  try {
    const catalog = new TwitchAppCatalog(observed), live = resource.intent === 'CHANNEL';
    let user: Awaited<ReturnType<TwitchAppCatalog['liveIdentity']>> | undefined;
    if (live) {
      try { user = await gated(core, account, () => { phase = 'identity'; }, () => catalog.liveIdentity(resource, signal)); }
      catch (error) { if (error instanceof TwitchLiveUnavailable && !signal.aborted) liveChecked?.({ kind: 'failed', failure: 'notFound' }); throw error; }
      if (!signal.aborted) liveChecked?.({ kind: 'found' });
    }
    if (!live && (resource.intent !== 'VIDEO' || resource.kind !== 'video')) throw Error('Twitch resource unavailable.');
    // The core's request, answer and usher URI (#991).
    const kind = live ? 'live' : 'replay', identity = user?.login ?? resource.identity;
    const request = core.twitchPlaybackAccessRequest(kind, identity);
    if (!request) throw Error('Twitch resource unavailable.');
    const body = await twitchAppAnswer(core, await observed.request(request.url, { method: 'POST', signal, body: request.body }));
    if (signal.aborted) throw Error('Twitch resource unavailable.');
    const answer = core.twitchPlaybackAccessAnswer(kind, body);
    if (answer.outcome === 'malformed') throw unavailable(step());
    if (answer.outcome === 'unusable') throw unavailable({ ...step(), gqlErrors: answer.gqlErrors });
    if (answer.outcome === 'forbidden')
      throw unavailable({ ...step(), stage: 'permission', gqlErrors: false, ...(answer.permission ? { livePermission: livePermission(core, answer.permission) } : {}) });
    // The broadcaster must still be the one its identity request found
    // (Android's confirm): another user is a missing broadcaster.
    if (user) {
      const login = user.login, confirmed = await gated(core, account, () => { phase = 'confirm'; }, () => catalog.user('login', login, signal));
      const refused = core.twitchLiveIdentityConfirmation(user.id, confirmed.id);
      if (refused) throw new AppCatalogError(refused.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AppCatalogFailure);
    }
    if (signal.aborted) throw Error('Twitch resource unavailable.');
    const uri = core.revealTwitchPlaybackUri(kind, identity, body);
    if (!uri) throw Error('Twitch resource unavailable.');
    return uri;
  } catch (error) {
    if (error instanceof PlaybackFailureError) throw error;
    if (signal.aborted) throw unavailable({ stage: 'cancelled', phase: phase ?? 'source', reason: 'stopped' });
    // A broadcaster that isn't live waits for its show (#587); one that
    // doesn't exist is Android's missing stream (the shared core's rule).
    if (error instanceof TwitchLiveUnavailable) {
      const failure: PlaybackFailure = { ...step(), reason: webFeedReason(core.twitchNotLiveReason(error.kind === 'offline' ? 'offline' : 'unavailable')) };
      // Only a configured broadcaster, as on Android; a login alias is not one.
      const start = startLookup && resource.kind === 'broadcaster' && failure.reason === 'not-live-yet' && error.broadcasterId !== undefined ?
        await scheduledStart(core, account, error.broadcasterId, signal) : undefined;
      if (signal.aborted) throw unavailable({ stage: 'cancelled', phase: phase ?? 'source', reason: 'stopped' });
      throw unavailable({ ...failure, ...(start === undefined ? {} : { scheduledStartMs: start }) }, core);
    }
    throw unavailable(step(error));
  }
}
