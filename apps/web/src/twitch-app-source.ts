import type { AppResource } from './app-config';
import { loadTwitchHelixCore, TwitchAppCatalog, TwitchLiveUnavailable, twitchAppJson, type TwitchAccountRequests } from './twitch-app-catalog';
import { twitchAppAccountFailureReason } from './twitch-app-account';
import type { FeedFailureReason } from './feed-failure';
import { twitchAccessFeedReason, twitchAccountFeedReason, twitchCatalogFeedReason, type FeedOutcomeCore } from './twitch-feed-failure';
import { httpStatus, PlaybackFailureError, type PlaybackFailure, type PlaybackFailureStage } from './playback-failure';
import { livePermission } from './twitch-proof';

// Source requests in order: identity, live stream, playback access (GQL),
// then the identity confirmation. Reported before each request is queued.
export type TwitchSourcePhase = 'identity' | 'stream' | 'gql' | 'confirm';
const STAGES: Record<TwitchSourcePhase, PlaybackFailureStage> = { identity: 'identity', stream: 'stream', gql: 'gql', confirm: 'identity' };
const unavailable = (failure: PlaybackFailure) => new PlaybackFailureError('Twitch resource unavailable.', failure);

// Trusted browser adapter: signed sources never enter public setup or UI state.
export async function prepareTwitchAppSource(account: TwitchAccountRequests, resource: AppResource, signal: AbortSignal,
  progress?: (phase: TwitchSourcePhase) => void): Promise<string> {
  // Each request records only its step and numeric response status. Every
  // refusal keeps the original message and carries that closed classification.
  let phase: TwitchSourcePhase | undefined, status: number | undefined;
  // The feed reasons are the shared core's (#991); the catalog loads it too.
  let core: FeedOutcomeCore;
  try { core = await loadTwitchHelixCore(); } catch { throw unavailable({ stage: 'unknown', phase: 'source' }); }
  const observed: TwitchAccountRequests = { async request(url, options) {
    const path = new URL(url).pathname;
    phase = path === '/gql' ? 'gql' : path === '/helix/streams' ? 'stream' : phase === 'gql' ? 'confirm' : 'identity';
    status = undefined; progress?.(phase);
    let response: Response;
    try { response = await account.request(url, options); }
    catch (error) {
      const reason = twitchAppAccountFailureReason(error);
      throw unavailable({ stage: 'account', phase, reason: twitchAccountFeedReason(core, reason), ...(reason === undefined ? {} : { accountReason: reason }) });
    }
    status = httpStatus(response.status); return response;
  } };
  // Playback access (Android's ACCESS), or a Helix request's catalog failure.
  const stepReason = (error?: unknown): FeedFailureReason => phase === 'gql' ? twitchAccessFeedReason(core, status) : twitchCatalogFeedReason(core, error);
  const step = (error?: unknown): PlaybackFailure => !phase ? { stage: 'unknown', phase: 'source' } :
    { stage: STAGES[phase], phase, reason: stepReason(error), ...(status === undefined ? {} : { httpStatus: status }) };
  try {
    const catalog = new TwitchAppCatalog(observed), live = resource.intent === 'CHANNEL';
    const user = live ? await catalog.liveIdentity(resource, signal) : undefined;
    if (!live && (resource.intent !== 'VIDEO' || resource.kind !== 'video' || !/^[1-9][0-9]{0,31}$/.test(resource.identity))) throw Error('Twitch resource unavailable.');
    const identity = user?.login ?? resource.identity;
    const operationName = live ? 'StreamPlaybackAccessToken' : 'VideoPlaybackAccessToken';
    const field = live ? 'streamPlaybackAccessToken' : 'videoPlaybackAccessToken', variable = live ? 'login' : 'id';
    const query = `query ${operationName}($${variable}: ${live ? 'String' : 'ID'}!, $platform: String!, $playerType: String!) { ${field}(${live ? 'channelName' : 'id'}: $${variable}, params: { platform: $platform, playerBackend: "mediaplayer", playerType: $playerType }) { signature value${live ? ' authorization { isForbidden forbiddenReasonCode }' : ''} } }`;
    const body = await twitchAppJson(await observed.request('https://gql.twitch.tv/gql', { method: 'POST', signal,
      body: JSON.stringify({ operationName, variables: { [variable]: identity, platform: 'web', playerType: 'site' }, query }) }));
    const access = (body.data as Record<string, any> | undefined)?.[field];
    if (signal.aborted) throw Error('Twitch resource unavailable.');
    const gqlErrors = body.error != null || body.message != null || body.errors != null && (!Array.isArray(body.errors) || body.errors.length > 0);
    if (gqlErrors || !access || typeof access !== 'object' || Array.isArray(access) || typeof access.signature !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(access.signature) ||
        typeof access.value !== 'string' || access.value.length < 1 || access.value.length > 12000 || /[\x00-\x1f]/.test(access.value)) throw unavailable({ ...step(), gqlErrors });
    if (live && (access.authorization?.isForbidden !== false || ![undefined, null, 'NONE'].includes(access.authorization?.forbiddenReasonCode)))
      throw unavailable({ ...step(), stage: 'permission', gqlErrors: false, livePermission: livePermission(access.authorization) });
    if (user) {
      const confirmed = await catalog.user('login', user.login, signal);
      if (confirmed.id !== user.id || confirmed.login !== user.login) throw Error('Twitch resource unavailable.');
    }
    if (signal.aborted) throw Error('Twitch resource unavailable.');
    const uri = new URL(`https://usher.ttvnw.net${live ? `/api/v2/channel/hls/${identity}.m3u8` : `/vod/v2/${identity}.m3u8`}`);
    for (const [key, value] of Object.entries({ sig: access.signature, token: access.value, platform: 'web', allow_source: 'true', allow_audio_only: 'true', player_backend: 'mediaplayer' })) uri.searchParams.set(key, value);
    return uri.href;
  } catch (error) {
    if (error instanceof PlaybackFailureError) throw error;
    if (signal.aborted) throw unavailable({ stage: 'cancelled', phase: phase ?? 'source', reason: 'stopped' });
    // A broadcaster that isn't live waits for its show (#587); one that
    // doesn't exist is Android's missing stream.
    if (error instanceof TwitchLiveUnavailable)
      throw unavailable({ ...step(), reason: error.kind === 'offline' ? 'not-live-yet' : 'media-not-found' });
    throw unavailable(step(error));
  }
}
