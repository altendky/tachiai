import type { AppResource, AppStream } from './app-config';
import { loadAppModel } from './app-model-loader';
import { twitchPublicInput } from './app-public-links';
import { AppCatalogError } from './app-services';
import { wellFormed } from './app-model';
import type { CatalogPageFailure, TwitchAccountState, TwitchContinuation, TwitchFollowingAnswer, TwitchHelixBroadcaster, TwitchHelixQuery,
  TwitchHelixVideo } from '../../../build/core/web/tachiai_core_web.js';
import { twitchAppAccountFailureReason } from './twitch-app-account';
import type { AppCatalogFailure } from './app-services';

export interface TwitchAccountRequests {
  request(url: string, options?: { method?: 'GET' | 'POST'; body?: string; signal?: AbortSignal }): Promise<Response>;
  // The account's state, when the requests are an account's own.
  accountState?(): TwitchAccountState;
}
type Entry = Omit<AppStream, 'id'>;
export type TwitchAppQuery = { collection: 'live' | 'following' | 'history' } | { search: string } | { parent: AppResource };
export interface TwitchAppPage { entries: Entry[]; cursor?: string }
const refused = () => Error('Twitch resource unavailable.');
// Why a live channel has no playable stream, as Android's catalog begin():
// no such broadcaster, or one that isn't live now (#587). The message is the
// same fail-closed text.
// An offline broadcaster names its ID, for its schedule (#587).
export class TwitchLiveUnavailable extends Error {
  constructor(readonly kind: 'missing' | 'offline', readonly broadcasterId?: string) {
    super('Twitch resource unavailable.'); this.name = 'TwitchLiveUnavailable';
  }
}
// The shared core's public ID and login rules (#1372). The binding would
// replace a lone surrogate, so such text is refused here.
type PublicCore = Pick<TwitchHelixCore, 'twitchPublicIdValid' | 'twitchPublicLoginValid'>;
const id = (core: PublicCore, value: unknown): value is string => typeof value === 'string' && wellFormed(value) && core.twitchPublicIdValid(value);
const login = (core: PublicCore, value: unknown): value is string => typeof value === 'string' && wellFormed(value) && core.twitchPublicLoginValid(value);

// Helix answers are read by the shared core (#991), as on Android
// (TwitchCatalogMetadata.kt): which fields are read and how, the page and
// cursor rules and the rate-limit reset. The core also builds each request's
// URL, decides what its status means (TwitchProviderCatalog.execute), when a
// listing continues and whether a page answers its request. This adapter
// makes the requests and keeps the continuations.
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type TwitchHelixCore = Pick<Core, 'catalogSearchQuery' | 'twitchFollowingStart' | 'twitchFollowingStep' | 'twitchHelixCursorStep' |
  'catalogRetryGateBlocks' | 'catalogRetryGateDeadline' | 'twitchNotLiveReason' | 'twitchPlaybackAccessLimits' |
  'twitchHelixExactUser' | 'twitchHelixExactVideo' | 'twitchHelixFollowing' | 'twitchHelixLimits' | 'twitchHelixLiveCheck' | 'twitchHelixOperation' | 'twitchHelixRetryAtMs' |
  'twitchHelixScheduleStart' | 'twitchHelixSearch' | 'feedFailureLimits' |
  'twitchHelixStatusPlan' | 'twitchHelixStreams' | 'twitchHelixUrl' | 'twitchHelixUsers' | 'twitchHelixVideos' | 'twitchHelixVideosOwned' | 'twitchLiveIdsStep' |
  'twitchPlaybackAccessAnswer' | 'twitchPlaybackAccessRequest' | 'revealTwitchPlaybackUri' |
  'providerMediaFailureReason' | 'twitchAccountPreparationStep' | 'twitchCatalogFeedFailureReason' | 'twitchCatalogAccountFailure' | 'twitchPreparationFailureReason' | 'twitchPublicIdValid' | 'twitchPublicLoginValid' |
  'twitchSourcePhase' | 'twitchLiveIdentityConfirmation' | 'twitchLivePermissionCodes' | 'twitchUnavailableTitle' |
  'twitchCatalogScope' | 'twitchContinuationIssue' | 'twitchContinuationTake' | 'twitchListingDistinct' | 'twitchSearchAvailability'>;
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

// Tachiai's own title when Twitch no longer returns the item (the shared core's, as on Android).
export const twitchUnavailableTitle = (core: Pick<TwitchHelixCore, 'twitchUnavailableTitle'>, resource: AppResource) =>
  core.twitchUnavailableTitle(resource.kind === 'video', resource.identity);

// A bounded, strictly decoded body; any other status is refused unread.
export async function twitchAppText(response: Response, status: (code: number) => boolean, maximumBytes: number): Promise<string> {
  if (!status(response.status) || !response.body) { await response.body?.cancel(); throw refused(); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.length; if (size > maximumBytes) throw refused(); chunks.push(next.value); }
    const data = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
// A 200 answer's text within the shared core's playback access limit, as Android reads it.
export async function twitchAppAnswer(core: Pick<TwitchHelixCore, 'twitchPlaybackAccessLimits'>, response: Response): Promise<string> {
  return twitchAppText(response, code => code === 200, core.twitchPlaybackAccessLimits().answerBytes);
}

const appFailure = (failure: CatalogPageFailure) => failure.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AppCatalogFailure;
const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(refused()); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
  const abort = () => { clearTimeout(timer); reject(refused()); };
  signal?.addEventListener('abort', abort, { once: true });
});

// A listing's continuations, as Android's catalog keeps them: each behind a
// random handle, used once by the listing that received it, with the keys of
// the cursors before it. The shared core keeps them and forgets the oldest
// past its limit (#1552). They are kept per account, so the core's owner is
// empty; losing access forgets them.
const continuations = new WeakMap<TwitchAccountRequests, TwitchContinuation[]>();
const NO_OWNER = '';
const twitchKey = (resource: AppResource) => ({ provider: 'twitch', kind: resource.kind, identity: resource.identity, intent: resource.intent });

const channelEntry = (broadcaster: TwitchHelixBroadcaster, availability: Entry['availability']): Entry =>
  ({ resource: { kind: 'broadcaster', identity: broadcaster.id, intent: 'CHANNEL' }, title: broadcaster.name, availability });
const videoEntry = (video: TwitchHelixVideo): Entry => ({ resource: { kind: 'video', identity: video.id, intent: 'VIDEO' }, title: video.title,
  availability: 'AVAILABLE', ...(video.durationSeconds !== null ? { durationSeconds: video.durationSeconds } : {}) });

export class TwitchAppCatalog {
  constructor(private readonly account: TwitchAccountRequests) {}
  // One request and what its status means, decided by the core. The account
  // refreshes the grant on a 401 and repeats the request once, so a 401 here
  // follows that refresh. The body is read for status 200 only.
  private async read(query: TwitchHelixQuery, signal?: AbortSignal): Promise<{ core: TwitchHelixCore; status: number; body: string }> {
    const core = await loadTwitchHelixCore(), url = core.twitchHelixUrl(query), operation = core.twitchHelixOperation(query);
    if (url === null) throw new AppCatalogError('INVALID_INPUT');
    for (let retriedService = false; ; retriedService = true) {
      let response: Response;
      try { response = await this.account.request(url, { signal }); }
      catch (error) {
        // An account that could not be used fails the list by the state its
        // check left, as Android's catalog does (#1492): a missing,
        // replaced or reconnect-required account needs access, an
        // unverified one is not verified, anything else is temporary. A
        // cancelled request stays cancelled.
        const reason = twitchAppAccountFailureReason(error);
        if (!this.account.accountState || reason === undefined || reason === 'cancelled') throw error;
        throw new AppCatalogError(appFailure(core.twitchCatalogAccountFailure(this.account.accountState())));
      }
      const retryAt = response.status === 429 ? core.twitchHelixRetryAtMs(response.headers.get('Ratelimit-Reset'), Date.now()) : null;
      const plan = core.twitchHelixStatusPlan(operation, response.status, retryAt, { refreshed: true, retriedService }, Date.now());
      if (plan.kind === 'read') {
        const body = response.status === 200 ? await twitchAppText(response, code => code === 200, core.twitchHelixLimits().responseBytes) : '';
        if (response.status !== 200) await response.body?.cancel();
        return { core, status: response.status, body };
      }
      await response.body?.cancel();
      if (plan.kind === 'retry') { await wait(plan.afterMs, signal); continue; }
      const failure = plan.kind === 'failed' ? appFailure(plan.failure) : 'ACCESS_REQUIRED';
      if (failure === 'ACCESS_REQUIRED') continuations.delete(this.account);
      throw new AppCatalogError(failure, plan.kind === 'failed' ? plan.retryAtMs ?? undefined : undefined);
    }
  }
  async user(kind: 'login' | 'broadcaster', identity: string, signal?: AbortSignal): Promise<{ id: string; login: string; title: string }> {
    const publicCore = await loadTwitchHelixCore();
    if (!(kind === 'login' ? login(publicCore, identity) : id(publicCore, identity))) throw refused();
    const { core, status, body } = await this.read(kind === 'login' ? { kind: 'userByLogin', login: identity } : { kind: 'usersById', ids: [identity] }, signal);
    const users = parsed(() => core.twitchHelixUsers(status, body));
    // An exact lookup with no user row and no further page: the broadcaster
    // doesn't exist (Android's exactUser).
    const exact = core.twitchHelixExactUser(users, kind === 'login' ? { kind: 'login', login: identity } : { kind: 'id', id: identity });
    if (exact.kind === 'missing') throw new TwitchLiveUnavailable('missing');
    if (exact.kind !== 'found') throw refused();
    return { id: exact.user.id, login: exact.user.login, title: exact.user.name };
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
    const { core, status, body } = await this.read({ kind: 'video', id: identity }, signal);
    const exact = core.twitchHelixExactVideo(parsed(() => core.twitchHelixVideos(status, body)), identity);
    if (exact.kind === 'refused') throw refused();
    return exact.kind === 'found' ? videoEntry(exact.video) : undefined;
  }
  // Which of these broadcasters (at most 100) are live now (Android's
  // liveIds): one stream read for all of them, following its pages while
  // some are unaccounted for. The picker's live status reads it too (#1223).
  async liveIds(ids: string[], signal?: AbortSignal): Promise<Set<string>> {
    if (!ids.length) return new Set();
    let state: Parameters<TwitchHelixCore['twitchLiveIdsStep']>[1] = null, after: string | null = null;
    for (;;) {
      const { core, status, body } = await this.read({ kind: 'streams', userIds: ids, after }, signal);
      const step = core.twitchLiveIdsStep(ids, state, parsed(() => core.twitchHelixStreams(status, body)));
      if (step.kind === 'done') return new Set(step.found);
      if (step.kind === 'refused') throw new AppCatalogError('TEMPORARY');
      state = step.state; after = step.after;
    }
  }
  // Following, read whole and ordered by the shared core (#1178): every
  // followed-channel page, then the followed live streams, including live
  // channels beyond the follows read (#1190); live channels first, then
  // offline ones, each by name. It offers no continuation.
  private async following(userId: string, signal?: AbortSignal): Promise<Entry[]> {
    const core = await loadTwitchHelixCore();
    let state = core.twitchFollowingStart(userId);
    for (;;) {
      const { status, body } = await this.read(state.request, signal), followed = state.request.kind === 'following';
      const answer: TwitchFollowingAnswer = parsed(() => followed ? { kind: 'followed', page: core.twitchHelixFollowing(status, body) } :
        { kind: 'liveFollowed', page: core.twitchHelixStreams(status, body) });
      const step = core.twitchFollowingStep(state, answer);
      if (step.kind === 'refused') throw new AppCatalogError('TEMPORARY');
      if (step.kind === 'done') return step.channels.map(item => channelEntry(item, item.live ? 'LIVE' : 'OFFLINE'));
      state = step.state;
    }
  }
  async browse(query: TwitchAppQuery, ownUserId: string | undefined, cursor?: string, signal?: AbortSignal): Promise<TwitchAppPage> {
    const core = await loadTwitchHelixCore();
    // The listing a query asks for is the shared core's rule (#1552), as on
    // Android, whose live listing is the query with no collection.
    const scope = core.twitchCatalogScope('collection' in query && query.collection !== 'live' ? query.collection : null,
      'search' in query ? query.search : null, 'parent' in query ? twitchKey(query.parent) : null);
    if (scope.kind === 'invalid') throw new AppCatalogError('INVALID_INPUT');
    if (scope.kind === 'unsupported') throw new AppCatalogError('UNSUPPORTED');
    if (scope.kind === 'notVerified') throw new AppCatalogError('NOT_VERIFIED');
    if (scope.kind === 'following') {
      if (ownUserId === undefined) throw refused();
      // No Following continuation exists.
      if (cursor !== undefined) throw new AppCatalogError('INVALID_INPUT');
      return { entries: await this.following(ownUserId, signal) };
    }
    // A continuation is used once, by the listing that received it.
    let previous: TwitchContinuation | undefined;
    if (cursor !== undefined) {
      const taken = core.twitchContinuationTake(continuations.get(this.account) ?? [], cursor, scope, NO_OWNER);
      if (taken.kind === 'refused') throw new AppCatalogError('INVALID_INPUT');
      continuations.set(this.account, taken.continuations); previous = taken.continuation;
    }
    const after = previous?.cursor ?? null;
    let request: TwitchHelixQuery;
    let read: (status: number, body: string) => Promise<HelixPage<Entry>>;
    const channel = channelEntry;
    // Android's availability: a live listing is Live, a search row's is the
    // core's, and a listed video is Available with its length.
    if (scope.kind === 'search') {
      request = { kind: 'search', query: scope.query, after };
      read = async (status, body) => { const page = parsed(() => core.twitchHelixSearch(status, body));
        return { items: page.items.map(item => channel(item, core.twitchSearchAvailability(item.live).toUpperCase() as Entry['availability'])),
          nextCursor: page.nextCursor }; };
    } else if (scope.kind === 'videos') {
      const broadcasterId = scope.broadcasterId;
      request = { kind: 'videos', broadcasterId, after };
      read = async (status, body) => { const page = parsed(() => core.twitchHelixVideos(status, body));
        if (!core.twitchHelixVideosOwned(page, broadcasterId)) throw new AppCatalogError('TEMPORARY');
        return { items: page.items.map(videoEntry), nextCursor: page.nextCursor }; };
    } else {
      request = { kind: 'streams', userIds: [], after };
      read = async (status, body) => { const page = parsed(() => core.twitchHelixStreams(status, body));
        return { items: page.items.map(stream => channel(stream.broadcaster, 'LIVE')), nextCursor: page.nextCursor }; };
    }
    const { status, body } = await this.read(request, signal);
    const page = await read(status, body);
    // Android's continuation rule: no cursor twice in one listing, at most 256 pages.
    const step = core.twitchHelixCursorStep(previous?.visited ?? [], page.nextCursor);
    if (step.kind === 'refused') throw new AppCatalogError('TEMPORARY');
    let next: string | undefined;
    if (step.kind === 'next' && page.nextCursor !== null) {
      next = crypto.randomUUID();
      continuations.set(this.account, core.twitchContinuationIssue(continuations.get(this.account) ?? [],
        { handle: next, scope, owner: NO_OWNER, cursor: page.nextCursor, visited: step.visited }));
    }
    // A repeated row is listed once, by the shared core's key, as on Android.
    const entries = core.twitchListingDistinct(page.items.map(entry => twitchKey(entry.resource))).map(index => page.items[index]);
    return { entries, ...(next !== undefined ? { cursor: next } : {}) };
  }
  // The same resource's title, availability and length. One Twitch no longer
  // returns stays saved as Unavailable, under Tachiai's own title, as on Android.
  async refresh(resource: AppResource, signal?: AbortSignal): Promise<Entry> {
    const core = await loadTwitchHelixCore();
    const unavailable = (): Entry => ({ resource: { ...resource }, title: twitchUnavailableTitle(core, resource), availability: 'UNAVAILABLE' });
    if (resource.kind === 'video' && resource.intent === 'VIDEO' && id(core, resource.identity)) return await this.video(resource.identity, signal) ?? unavailable();
    if (resource.kind === 'broadcaster' && resource.intent === 'CHANNEL' && id(core, resource.identity)) {
      let user: { id: string; title: string };
      try { user = await this.user('broadcaster', resource.identity, signal); }
      catch (error) { if (error instanceof TwitchLiveUnavailable) return unavailable(); throw error; }
      return this.broadcaster(user, signal);
    }
    // A saved login alias is not a verified broadcaster identity. Like native,
    // canonical lookup must be explicit rather than rewriting its identity.
    throw refused();
  }
  // A broadcaster's earliest published scheduled start after now, from one
  // schedule page (Android's exactBroadcasterEntry schedule read; the shared
  // core reads it): none when the channel publishes no schedule. Context
  // only: it never changes the channel's availability.
  async scheduleStart(broadcasterId: string, signal?: AbortSignal): Promise<number | undefined> {
    const { core, status, body } = await this.read({ kind: 'schedule', broadcasterId, startEpochMs: Date.now() }, signal);
    return parsed(() => core.twitchHelixScheduleStart(status, body, broadcasterId, Date.now())) ?? undefined;
  }
  async liveIdentity(resource: AppResource, signal?: AbortSignal): Promise<{ id: string; login: string }> {
    if (resource.intent !== 'CHANNEL' || !['channel', 'broadcaster'].includes(resource.kind)) throw refused();
    const user = await this.user(resource.kind === 'channel' ? 'login' : 'broadcaster', resource.identity, signal);
    const { core, status, body } = await this.read({ kind: 'streams', userIds: [user.id], after: null }, signal);
    // Helix may return a next-page cursor even when this filter's only page
    // holds the one stream (#887); Android accepts it too. An empty page
    // proves the channel offline only without a further page.
    const live = core.twitchHelixLiveCheck(parsed(() => core.twitchHelixStreams(status, body)), user.id, user.login);
    if (live === 'offline') throw new TwitchLiveUnavailable('offline', user.id);
    if (live !== 'live') throw refused();
    return user;
  }
}
