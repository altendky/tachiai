import type { AppResource, AppStream } from './app-config';
import { loadAppModel } from './app-model-loader';
import { twitchPublicInput } from './app-public-links';
import { AppCatalogError } from './app-services';
import type { TwitchHelixBroadcaster, TwitchHelixVideo } from '../../../build/core/web/tachiai_core_web.js';

export interface TwitchAccountRequests {
  request(url: string, options?: { method?: 'GET' | 'POST'; body?: string; signal?: AbortSignal }): Promise<Response>;
}
type Entry = Omit<AppStream, 'id'>;
export type TwitchAppQuery = { collection: 'live' | 'following' } | { search: string } | { parent: AppResource };
export interface TwitchAppPage { entries: Entry[]; cursor?: string }
const refused = () => Error('Twitch resource unavailable.');
// Why a live channel has no playable stream, as Android's catalog begin():
// no such broadcaster, or one that isn't live now (#587). The message is the
// same fail-closed text.
export class TwitchLiveUnavailable extends Error {
  constructor(readonly kind: 'missing' | 'offline') { super('Twitch resource unavailable.'); this.name = 'TwitchLiveUnavailable'; }
}
const id = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const login = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value);
const text = (value: unknown, maximum = 160): value is string => typeof value === 'string' && value === value.trim() && value.length > 0 && value.length <= maximum && !/[\p{Cc}\p{Cf}]/u.test(value);
// Android's cursor rule: 1 to 2,048 units without a control or format unit
// (surrogate pairs are checked as units, so a supplementary Cf passes).
const cursorText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
  !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\uD800-\uDFFF]/g, ''));
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refused(); return value as Record<string, unknown>;
};

// Helix answers are read by the shared core (#991), as on Android
// (TwitchCatalogMetadata.kt): which fields are read and how, the page and
// cursor rules and the rate-limit reset. This adapter makes the requests
// and keeps Android's checks of a page against what was asked.
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type TwitchHelixCore = Pick<Core, 'twitchHelixFollowing' | 'twitchHelixLimits' | 'twitchHelixRetryAtMs' | 'twitchHelixSearch' |
  'twitchHelixStreams' | 'twitchHelixUsers' | 'twitchHelixVideos'>;
let loadingCore: Promise<TwitchHelixCore> | undefined;
export function loadTwitchHelixCore(): Promise<TwitchHelixCore> {
  const loading = loadingCore ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
  // A failed load is tried again by the next operation.
  loading.catch(() => { if (loadingCore === loading) loadingCore = undefined; });
  return loading;
}
type HelixPage<T> = { items: T[]; nextCursor: string | null };
// A refused answer carries nothing from the body.
const parsed = <T>(parse: () => T): T => { try { return parse(); } catch { throw refused(); } };

// Tachiai's own title when Twitch no longer returns the item (Android's twitchUnavailableTitle).
export const twitchUnavailableTitle = (resource: AppResource) => `Unavailable Twitch ${resource.kind === 'video' ? 'video' : 'channel'} ${resource.identity}`;

// A bounded, strictly decoded body; any other status is refused unread.
async function twitchAppText(response: Response, status: (code: number) => boolean, maximumBytes: number): Promise<string> {
  if (!status(response.status) || !response.body) { await response.body?.cancel(); throw refused(); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.length; if (size > maximumBytes) throw refused(); chunks.push(next.value); }
    const data = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
// A successful JSON object of at most 128 KiB (GQL playback access).
export async function twitchAppJson(response: Response): Promise<Record<string, unknown>> {
  const body = await twitchAppText(response, () => response.ok, 131072);
  try { return record(JSON.parse(body)); } catch { throw refused(); }
}

const videoEntry = (video: TwitchHelixVideo): Entry => ({ resource: { kind: 'video', identity: video.id, intent: 'VIDEO' }, title: video.title,
  availability: 'AVAILABLE', ...(video.durationSeconds !== null ? { durationSeconds: video.durationSeconds } : {}) });

export class TwitchAppCatalog {
  constructor(private readonly account: TwitchAccountRequests) {}
  private async get(path: string, fields: Record<string, string>, signal?: AbortSignal) {
    const url = new URL(`https://api.twitch.tv/helix/${path}`); for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, value);
    return this.getUrl(url, signal);
  }
  private async getUrl(url: URL, signal?: AbortSignal): Promise<{ core: TwitchHelixCore; status: number; body: string }> {
    const core = await loadTwitchHelixCore();
    const response = await this.account.request(url.href, { signal });
    // Android's typed failures: a refusal needs account access, and a rate
    // limit names when to retry.
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw new AppCatalogError('ACCESS_REQUIRED'); }
    if (response.status === 429) {
      await response.body?.cancel();
      throw new AppCatalogError('RATE_LIMITED', core.twitchHelixRetryAtMs(response.headers.get('Ratelimit-Reset'), Date.now()));
    }
    return { core, status: response.status, body: await twitchAppText(response, code => code === 200, core.twitchHelixLimits().responseBytes) };
  }
  async user(kind: 'login' | 'broadcaster', identity: string, signal?: AbortSignal): Promise<{ id: string; login: string; title: string }> {
    if (!(kind === 'login' ? login(identity) : id(identity))) throw refused();
    const { core, status, body } = await this.get('users', { [kind === 'login' ? 'login' : 'id']: identity }, signal);
    const users = parsed(() => core.twitchHelixUsers(status, body)), user = users.items[0];
    // An exact lookup with no user row and no further page: the broadcaster
    // doesn't exist (Android's exactUser).
    if (users.nextCursor !== null || users.items.length > 1) throw refused();
    if (!user) throw new TwitchLiveUnavailable('missing');
    if (kind === 'login' ? user.login !== identity : user.id !== identity) throw refused();
    return { id: user.id, login: user.login, title: user.name };
  }
  async lookup(input: string, signal?: AbortSignal): Promise<Entry> {
    // The model's parser (Android's): a broadcaster ID, a login, or a channel or video link.
    const parsedInput = twitchPublicInput(await loadAppModel(), input);
    if (!parsedInput) throw refused();
    if (parsedInput.kind !== 'video') {
      const user = await this.user(parsedInput.kind, parsedInput.identity, signal);
      return this.broadcaster(user, signal);
    }
    const video = await this.video(parsedInput.identity, signal);
    if (!video) throw refused();
    return video;
  }
  // An exact broadcaster, Live or Offline now (Android's exactBroadcasterEntry,
  // without its schedule read).
  private async broadcaster(user: { id: string; title: string }, signal?: AbortSignal): Promise<Entry> {
    const live = await this.liveIds([user.id], signal);
    return { resource: { kind: 'broadcaster', identity: user.id, intent: 'CHANNEL' }, title: user.title, availability: live.has(user.id) ? 'LIVE' : 'OFFLINE' };
  }
  // Android's exactVideo: one matching video on a single page, or none.
  private async video(identity: string, signal?: AbortSignal): Promise<Entry | undefined> {
    const { core, status, body } = await this.get('videos', { id: identity }, signal);
    const videos = parsed(() => core.twitchHelixVideos(status, body));
    if (videos.nextCursor !== null || videos.items.length > 1 || videos.items.some(video => video.id !== identity)) throw refused();
    return videos.items[0] && videoEntry(videos.items[0]);
  }
  // Which of these broadcasters are live now (Android's liveIds): one stream
  // read for all of them, following its pages while some are unaccounted for.
  private async liveIds(ids: string[], signal?: AbortSignal): Promise<Set<string>> {
    const found = new Set<string>(), seen = new Set<string>();
    if (!ids.length) return found;
    let after: string | undefined;
    for (let page = 0; page < 16; page++) {
      const url = new URL('https://api.twitch.tv/helix/streams');
      for (const user of ids) url.searchParams.append('user_id', user);
      url.searchParams.set('first', '20'); if (after) url.searchParams.set('after', after);
      const { core, status, body } = await this.getUrl(url, signal);
      const streams = parsed(() => core.twitchHelixStreams(status, body));
      if (streams.items.some(stream => !ids.includes(stream.broadcaster.id))) throw refused();
      for (const stream of streams.items) found.add(stream.broadcaster.id);
      const next = streams.nextCursor;
      if (found.size === ids.length || next === null) return found;
      if (seen.has(next)) throw refused();
      seen.add(next); after = next;
    }
    throw refused();
  }
  async browse(query: TwitchAppQuery, ownUserId: string | undefined, cursor?: string, signal?: AbortSignal): Promise<TwitchAppPage> {
    if (cursor !== undefined && !cursorText(cursor)) throw refused();
    let path: string, fields: Record<string, string>;
    let read: (core: TwitchHelixCore, status: number, body: string) => Promise<HelixPage<Entry>>;
    const channel = (broadcaster: TwitchHelixBroadcaster, availability: Entry['availability']): Entry =>
      ({ resource: { kind: 'broadcaster', identity: broadcaster.id, intent: 'CHANNEL' }, title: broadcaster.name, availability });
    // Android's availability: a live listing is Live, a search row says
    // whether it is live, followed channels are checked in one stream read,
    // and a listed video is Available with its length.
    if ('search' in query) {
      if (!text(query.search)) throw refused();
      path = 'search/channels'; fields = { query: query.search, live_only: 'false', first: '20' };
      read = async (core, status, body) => { const page = parsed(() => core.twitchHelixSearch(status, body));
        return { items: page.items.map(item => channel(item, item.live ? 'LIVE' : 'OFFLINE')), nextCursor: page.nextCursor }; };
    } else if ('parent' in query) {
      const parent = query.parent;
      if (parent.kind !== 'broadcaster' || parent.intent !== 'CHANNEL' || !id(parent.identity)) throw refused();
      path = 'videos'; fields = { user_id: parent.identity, type: 'all', sort: 'time', first: '20' };
      read = async (core, status, body) => { const page = parsed(() => core.twitchHelixVideos(status, body));
        if (page.items.some(video => video.broadcasterId !== parent.identity)) throw refused();
        return { items: page.items.map(videoEntry), nextCursor: page.nextCursor }; };
    } else if (query.collection === 'following') {
      if (!id(ownUserId)) throw refused();
      path = 'channels/followed'; fields = { user_id: ownUserId, first: '20' };
      read = async (core, status, body) => { const page = parsed(() => core.twitchHelixFollowing(status, body));
        const live = await this.liveIds([...new Set(page.items.map(item => item.id))], signal);
        return { items: page.items.map(item => channel(item, live.has(item.id) ? 'LIVE' : 'OFFLINE')), nextCursor: page.nextCursor }; };
    } else if (query.collection === 'live') {
      path = 'streams'; fields = { first: '20' };
      read = async (core, status, body) => { const page = parsed(() => core.twitchHelixStreams(status, body));
        return { items: page.items.map(stream => channel(stream.broadcaster, 'LIVE')), nextCursor: page.nextCursor }; };
    } else throw refused();
    if (cursor) fields.after = cursor;
    const { core, status, body } = await this.get(path, fields, signal);
    const page = await read(core, status, body), next = page.nextCursor ?? undefined;
    if (next !== undefined && next === cursor) throw refused();
    // A repeated row is listed once, as on Android.
    const identities = new Set<string>();
    const entries = page.items.filter(entry => { const key = entry.resource.kind + ':' + entry.resource.identity;
      if (identities.has(key)) return false; identities.add(key); return true; });
    return { entries, ...(next !== undefined ? { cursor: next } : {}) };
  }
  // The same resource's title, availability and length. One Twitch no longer
  // returns stays saved as Unavailable, under Tachiai's own title, as on Android.
  async refresh(resource: AppResource, signal?: AbortSignal): Promise<Entry> {
    const unavailable = (): Entry => ({ resource: { ...resource }, title: twitchUnavailableTitle(resource), availability: 'UNAVAILABLE' });
    if (resource.kind === 'video' && resource.intent === 'VIDEO' && id(resource.identity)) return await this.video(resource.identity, signal) ?? unavailable();
    if (resource.kind === 'broadcaster' && resource.intent === 'CHANNEL' && id(resource.identity)) {
      let user: { id: string; title: string };
      try { user = await this.user('broadcaster', resource.identity, signal); }
      catch (error) { if (error instanceof TwitchLiveUnavailable) return unavailable(); throw error; }
      return this.broadcaster(user, signal);
    }
    // A saved login alias is not a verified broadcaster identity. Like native,
    // canonical lookup must be explicit rather than rewriting its identity.
    throw refused();
  }
  async liveIdentity(resource: AppResource, signal?: AbortSignal): Promise<{ id: string; login: string }> {
    if (resource.intent !== 'CHANNEL' || !['channel', 'broadcaster'].includes(resource.kind)) throw refused();
    const user = await this.user(resource.kind === 'channel' ? 'login' : 'broadcaster', resource.identity, signal);
    const { core, status, body } = await this.get('streams', { user_id: user.id, first: '20' }, signal);
    // Helix may return a next-page cursor even when this filter's only page
    // holds the one stream (#887); Android accepts it too.
    const streams = parsed(() => core.twitchHelixStreams(status, body)), stream = streams.items[0];
    // An empty page proves the channel offline only without a further page.
    if (!stream && streams.nextCursor === null) throw new TwitchLiveUnavailable('offline');
    if (streams.items.length !== 1 || stream.broadcaster.id !== user.id || stream.broadcaster.login !== user.login) throw refused();
    return user;
  }
}
