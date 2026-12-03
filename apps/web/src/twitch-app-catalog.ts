import type { AppResource, AppStream } from './app-config';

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
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refused(); return value as Record<string, unknown>;
};

export async function twitchAppJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok || !response.body) { await response.body?.cancel(); throw refused(); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.length; if (size > 131072) throw refused(); chunks.push(next.value); }
    const data = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
    return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

const reserved = new Set(['directory', 'videos', 'settings', 'downloads', 'login', 'signup', 'subscriptions', 'inventory', 'wallet', 'search', 'p', 'jobs', 'turbo', 'prime', 'friends', 'messages', 'moderator', 'broadcast', 'creatorcamp']);
export function twitchPublicInput(input: string): { kind: 'login' | 'broadcaster' | 'video'; identity: string } {
  if (input.length < 1 || input.length > 2048 || /[\p{Cc}\p{Cf}]/u.test(input)) throw refused();
  const value = input.trim();
  if (/^[1-9][0-9]{0,31}$/.test(value)) return { kind: 'broadcaster', identity: value };
  if (/^[0-9]+$/.test(value)) throw refused();
  if (login(value.toLowerCase())) return { kind: 'login', identity: value.toLowerCase() };
  if (!value.startsWith('https://') || /[%?#\\]/.test(value)) throw refused();
  const url = new URL(value);
  if (!['twitch.tv', 'www.twitch.tv'].includes(url.hostname) || url.port || url.username || url.password) throw refused();
  const path = value.slice(value.indexOf('/', 8));
  if (path !== url.pathname) throw refused();
  const video = /^\/videos\/([1-9][0-9]{0,31})\/?$/.exec(path);
  if (video) return { kind: 'video', identity: video[1] };
  const channel = /^\/([A-Za-z0-9_]{1,64})\/?$/.exec(path)?.[1].toLowerCase();
  if (!channel || reserved.has(channel)) throw refused();
  return { kind: 'login', identity: channel };
}

export class TwitchAppCatalog {
  constructor(private readonly account: TwitchAccountRequests) {}
  private async get(path: string, fields: Record<string, string>, signal?: AbortSignal) {
    const url = new URL(`https://api.twitch.tv/helix/${path}`); for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, value);
    const body = await twitchAppJson(await this.account.request(url.href, { signal }));
    if (!Array.isArray(body.data) || body.data.length > 100) throw refused();
    return { rows: body.data.map(record), pagination: body.pagination };
  }
  async user(kind: 'login' | 'broadcaster', identity: string, signal?: AbortSignal): Promise<{ id: string; login: string; title: string }> {
    if (!(kind === 'login' ? login(identity) : id(identity))) throw refused();
    const { rows } = await this.get('users', { [kind === 'login' ? 'login' : 'id']: identity }, signal);
    const user = rows[0];
    // An exact lookup with no user row: the broadcaster doesn't exist.
    if (!rows.length) throw new TwitchLiveUnavailable('missing');
    if (rows.length !== 1 || !id(user.id) || !login(user.login) || !text(user.display_name) ||
        (kind === 'login' ? user.login !== identity : user.id !== identity)) throw refused();
    return { id: user.id, login: user.login, title: user.display_name };
  }
  async lookup(input: string, signal?: AbortSignal): Promise<Entry> {
    const parsed = twitchPublicInput(input);
    if (parsed.kind !== 'video') {
      const user = await this.user(parsed.kind, parsed.identity, signal);
      return { resource: { kind: 'broadcaster', identity: user.id, intent: 'CHANNEL' }, title: user.title, availability: 'UNKNOWN' };
    }
    const { rows } = await this.get('videos', { id: parsed.identity }, signal), video = rows[0];
    if (rows.length !== 1 || video.id !== parsed.identity || !id(video.user_id) || !text(video.title) || !['archive', 'highlight', 'upload'].includes(video.type as string)) throw refused();
    return { resource: { kind: 'video', identity: parsed.identity, intent: 'VIDEO' }, title: video.title, availability: 'UNKNOWN' };
  }
  async browse(query: TwitchAppQuery, ownUserId: string | undefined, cursor?: string, signal?: AbortSignal): Promise<TwitchAppPage> {
    if (cursor !== undefined && (!text(cursor, 2048))) throw refused();
    let path: string, fields: Record<string, string>, shape: 'streams' | 'following' | 'search' | 'videos';
    if ('search' in query) {
      if (!text(query.search)) throw refused();
      path = 'search/channels'; shape = 'search'; fields = { query: query.search, live_only: 'false', first: '20' };
    } else if ('parent' in query) {
      if (query.parent.kind !== 'broadcaster' || query.parent.intent !== 'CHANNEL' || !id(query.parent.identity)) throw refused();
      path = 'videos'; shape = 'videos'; fields = { user_id: query.parent.identity, type: 'all', sort: 'time', first: '20' };
    } else if (query.collection === 'following') {
      if (!id(ownUserId)) throw refused();
      path = 'channels/followed'; shape = 'following'; fields = { user_id: ownUserId, first: '20' };
    } else if (query.collection === 'live') {
      path = 'streams'; shape = 'streams'; fields = { first: '20' };
    } else throw refused();
    if (cursor) fields.after = cursor;
    const { rows, pagination } = await this.get(path, fields, signal);
    if (rows.length > 20) throw refused();
    const entries = rows.map(row => {
      if (shape === 'videos') {
        if (!id(row.id) || row.user_id !== ('parent' in query ? query.parent.identity : undefined) || !text(row.title) || !['archive', 'highlight', 'upload'].includes(row.type as string)) throw refused();
        return { resource: { kind: 'video', identity: row.id, intent: 'VIDEO' as const }, title: row.title, availability: 'UNKNOWN' as const };
      }
      const userId = row[shape === 'streams' ? 'user_id' : shape === 'following' ? 'broadcaster_id' : 'id'];
      const userLogin = row[shape === 'streams' ? 'user_login' : 'broadcaster_login'];
      const title = row[shape === 'streams' ? 'user_name' : shape === 'following' ? 'broadcaster_name' : 'display_name'];
      if (!id(userId) || !login(userLogin) || !text(title) || shape === 'streams' && row.type !== 'live') throw refused();
      return { resource: { kind: 'broadcaster', identity: userId, intent: 'CHANNEL' as const }, title, availability: 'UNKNOWN' as const };
    });
    const identities = entries.map(entry => entry.resource.kind + ':' + entry.resource.identity);
    if (new Set(identities).size !== identities.length) throw refused();
    const page = pagination === undefined ? {} : record(pagination), next = page.cursor;
    if (Object.keys(page).some(key => key !== 'cursor') || next !== undefined && !text(next, 2048) || next === cursor && next !== undefined) throw refused();
    return { entries, ...(typeof next === 'string' ? { cursor: next } : {}) };
  }
  async refresh(resource: AppResource, signal?: AbortSignal): Promise<Entry> {
    if (resource.kind === 'video' && resource.intent === 'VIDEO' && id(resource.identity)) return this.lookup(`https://www.twitch.tv/videos/${resource.identity}`, signal);
    if (resource.kind === 'broadcaster' && resource.intent === 'CHANNEL' && id(resource.identity)) return this.lookup(resource.identity, signal);
    // A saved login alias is not a verified broadcaster identity. Like native,
    // canonical lookup must be explicit rather than rewriting its identity.
    throw refused();
  }
  async liveIdentity(resource: AppResource, signal?: AbortSignal): Promise<{ id: string; login: string }> {
    if (resource.intent !== 'CHANNEL' || !['channel', 'broadcaster'].includes(resource.kind)) throw refused();
    const user = await this.user(resource.kind === 'channel' ? 'login' : 'broadcaster', resource.identity, signal);
    const { rows, pagination } = await this.get('streams', { user_id: user.id, first: '20' }, signal), stream = rows[0];
    // Helix may return a next-page cursor even when this filter's only page
    // holds the one stream (#887); Android accepts it too. The page shape is
    // still checked, and exactly one live stream for this user is required.
    const page = pagination === undefined ? {} : record(pagination);
    if (Object.keys(page).some(key => key !== 'cursor') || page.cursor !== undefined && !text(page.cursor, 2048)) throw refused();
    // An empty page proves the channel offline only without a further page.
    if (!rows.length && page.cursor === undefined) throw new TwitchLiveUnavailable('offline');
    if (rows.length !== 1 || stream.user_id !== user.id || stream.user_login !== user.login || stream.type !== 'live') throw refused();
    return user;
  }
}
