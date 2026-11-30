import type { AppResource } from './app-config';
import { TwitchAppCatalog, twitchAppJson, type TwitchAccountRequests } from './twitch-app-catalog';

// Trusted browser adapter: signed sources never enter public setup or UI state.
export async function prepareTwitchAppSource(account: TwitchAccountRequests, resource: AppResource, signal: AbortSignal): Promise<string> {
  const catalog = new TwitchAppCatalog(account), live = resource.intent === 'CHANNEL';
  const user = live ? await catalog.liveIdentity(resource, signal) : undefined;
  if (!live && (resource.intent !== 'VIDEO' || resource.kind !== 'video' || !/^[1-9][0-9]{0,31}$/.test(resource.identity))) throw Error('Twitch resource unavailable.');
  const identity = user?.login ?? resource.identity;
  const operationName = live ? 'StreamPlaybackAccessToken' : 'VideoPlaybackAccessToken';
  const field = live ? 'streamPlaybackAccessToken' : 'videoPlaybackAccessToken', variable = live ? 'login' : 'id';
  const query = `query ${operationName}($${variable}: ${live ? 'String' : 'ID'}!, $platform: String!, $playerType: String!) { ${field}(${live ? 'channelName' : 'id'}: $${variable}, params: { platform: $platform, playerBackend: "mediaplayer", playerType: $playerType }) { signature value${live ? ' authorization { isForbidden forbiddenReasonCode }' : ''} } }`;
  const body = await twitchAppJson(await account.request('https://gql.twitch.tv/gql', { method: 'POST', signal,
    body: JSON.stringify({ operationName, variables: { [variable]: identity, platform: 'web', playerType: 'site' }, query }) }));
  const access = (body.data as Record<string, any> | undefined)?.[field];
  if (signal.aborted || body.error != null || body.message != null || body.errors != null && (!Array.isArray(body.errors) || body.errors.length) ||
      !access || typeof access !== 'object' || Array.isArray(access) || typeof access.signature !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(access.signature) ||
      typeof access.value !== 'string' || access.value.length < 1 || access.value.length > 12000 || /[\x00-\x1f]/.test(access.value)) throw Error('Twitch resource unavailable.');
  if (live && (access.authorization?.isForbidden !== false || ![undefined, null, 'NONE'].includes(access.authorization?.forbiddenReasonCode))) throw Error('Twitch resource unavailable.');
  if (user) {
    const confirmed = await catalog.user('login', user.login, signal);
    if (confirmed.id !== user.id || confirmed.login !== user.login) throw Error('Twitch resource unavailable.');
  }
  if (signal.aborted) throw Error('Twitch resource unavailable.');
  const uri = new URL(`https://usher.ttvnw.net${live ? `/api/v2/channel/hls/${identity}.m3u8` : `/vod/v2/${identity}.m3u8`}`);
  for (const [key, value] of Object.entries({ sig: access.signature, token: access.value, platform: 'web', allow_source: 'true', allow_audio_only: 'true', player_backend: 'mediaplayer' })) uri.searchParams.set(key, value);
  return uri.href;
}
