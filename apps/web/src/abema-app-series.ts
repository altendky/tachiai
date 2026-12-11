import type { AppResource } from './app-config';
import { AppEpisodesError, type AppEpisodeEntry, type AppEpisodePage, type AppReplayLength } from './app-services';
import { AbemaAppGuest, type AbemaAppReplaySlot } from './abema-app-guest';
import { loadAbemaChannelCore } from './abema-app-catalog';
import { loadAbemaProviderCore, type AbemaProviderCore } from './abema-media-core';
import { PlaybackFailureError } from './playback-failure';

// A saved ABEMA series or exact season's episodes on the picker (#550), as
// Android's AbemaSeriesChildrenCatalog: the content-list chain ABEMA's own
// series page uses (#622), newest first, one fresh anonymous metadata guest
// per page. The shared core builds the requests and reads the answers as
// Android's metadata runtime does (#1300). Only public identities, titles,
// lengths and group names leave.
const PAGE = 20, MAX_OFFSET = 9980;
const seriesId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
// Season and episode-group IDs carry their series ID as a prefix.
const child = (series: string, value: unknown): value is string => seriesId(value) && value.length > series.length + 1 && value.startsWith(series + '_');

// The parent a saved collection names: a series, or an exact season
// ("seriesId/seasonId"). Anything else offers no episodes.
export function abemaAppSeriesParent(resource: AppResource): { seriesId: string; seasonId?: string } | undefined {
  if (resource.intent !== 'COLLECTION') return undefined;
  if (resource.kind === 'series') return seriesId(resource.identity) ? { seriesId: resource.identity } : undefined;
  const parts = resource.identity.split('/');
  return resource.kind === 'season' && parts.length === 2 && parts.every(seriesId) ? { seriesId: parts[0], seasonId: parts[1] } : undefined;
}

export interface AbemaAppSeriesRequest { seriesId: string; offset: number; seasonId?: string; groupId?: string; viewingTypes?: readonly number[] }
export interface AbemaAppSeriesPage {
  seriesId: string; seasonId?: string; seasonName?: string; groups?: readonly { id: string; name: string }[]; groupId?: string;
  viewingTypes: readonly number[]; entries: AppEpisodeEntry[]; more: boolean;
}

// One content-list page's rows as picker entries: an on-demand episode, or
// a broadcast slot on its channel.
type Contents = ReturnType<AbemaProviderCore['abemaSeriesContents']>;
const entriesOf = (contents: Contents): AppEpisodeEntry[] => contents.items.map(item => ({
  resource: item.kind === 'slot' ? { kind: 'slot', identity: `${item.channelId}/${item.id}`, intent: 'BROADCAST' } :
    { kind: 'episode', identity: item.id, intent: 'VIDEO' },
  title: item.title, ...(item.durationSeconds !== null ? { durationSeconds: item.durationSeconds } : {}) }));

// One content-list GET: the body, or a closed failure.
export type AbemaAppContentList = (uri: string, maximum: number) => Promise<{ status?: number; body?: string }>;
// The shared core decides what a refusal's status means, as for Android's
// metadata runtime (#1229).
const failure = async (status: number | undefined) => {
  const core = await loadAbemaChannelCore();
  const kind = core.abemaMetadataReadFailure('series', status ?? null);
  return new AppEpisodesError(kind === 'notFound' ? 'NOT_FOUND' : kind === 'rateLimited' ? 'RATE_LIMITED' : 'TEMPORARY');
};

// Only the reviewed chain, in order: on a first page the series structure and
// the chosen group's sections, then that group's contents newest first.
export async function fetchAbemaAppSeriesPage(request: AbemaAppSeriesRequest, get: AbemaAppContentList): Promise<AbemaAppSeriesPage> {
  const core = await loadAbemaProviderCore();
  const document = async <T>(target: Parameters<AbemaProviderCore['abemaRequestUrl']>[0], maximum: number, parse: (body: string) => T): Promise<T> => {
    const uri = core.abemaRequestUrl(target);
    if (uri === null) throw new AppEpisodesError('TEMPORARY');
    const reply = await get(uri, maximum);
    if (reply.status !== 200 || reply.body === undefined) throw await failure(reply.status);
    try { return parse(reply.body); } catch { throw new AppEpisodesError('TEMPORARY'); }
  };
  let { seasonId, groupId, viewingTypes } = request, groups: { id: string; name: string }[] | undefined, seasonName: string | undefined;
  if (viewingTypes === undefined) {
    const structure = await document({ kind: 'seriesStructure', seriesId: request.seriesId }, 256 * 1024,
      body => core.abemaSeriesStructure(body, request.seriesId, request.seasonId ?? null, request.groupId ?? null));
    seasonId = structure.seasonId ?? undefined; seasonName = structure.seasonName ?? undefined;
    groupId = structure.groupId ?? undefined; groups = structure.groups;
    viewingTypes = groupId === undefined || seasonId === undefined ? [] :
      await document({ kind: 'seriesSections', groupId, seasonId }, 64 * 1024, body => core.abemaSeriesSections(body));
  }
  const contents = !viewingTypes.length || groupId === undefined || seasonId === undefined ? { entries: [], more: false } :
    await document({ kind: 'seriesContents', groupId, seasonId, newest: true, offset: request.offset, viewingTypes: [...viewingTypes] },
      512 * 1024, body => { const page = core.abemaSeriesContents(body); return { entries: entriesOf(page), more: page.more }; });
  return { seriesId: request.seriesId, ...(seasonId !== undefined ? { seasonId } : {}), ...(seasonName !== undefined ? { seasonName } : {}),
    ...(groups ? { groups } : {}),
    ...(groupId !== undefined ? { groupId } : {}), viewingTypes, entries: contents.entries, more: contents.more };
}

// One page through a fresh anonymous metadata guest, closed afterwards,
// within the core's metadata run time as Android's series operation.
export async function guestAbemaAppSeriesPage(request: AbemaAppSeriesRequest, signal: AbortSignal): Promise<AbemaAppSeriesPage> {
  let guest: AbemaAppGuest;
  try {
    const limits = (await loadAbemaChannelCore()).abemaRequestLimits();
    guest = await AbemaAppGuest.prepare({ signal, metadata: true, requestMs: limits.requestMs, lifetimeMs: limits.metadataRunMs });
  } catch { throw new AppEpisodesError('TEMPORARY'); }
  try { const page = await fetchAbemaAppSeriesPage(request, (uri, maximum) => guest.read(uri, maximum)); guest.confirm(); return page; }
  catch (error) { throw error instanceof AppEpisodesError ? error : new AppEpisodesError('TEMPORARY'); }
  finally { guest.close(); }
}

// One replay-length run (#672) through a fresh guest, closed afterwards:
// each slot's length in whole seconds (undefined: it keeps its listed span)
// and how many trailing slots it never started.
export type AbemaAppReplayLengthRun = (slots: readonly AbemaAppReplaySlot[], signal: AbortSignal) =>
  Promise<{ seconds: (number | undefined)[]; unread: number }>;
export const guestAbemaAppReplayLengths: AbemaAppReplayLengthRun = async (slots, signal) => {
  const core = await loadAbemaChannelCore();
  let guest: AbemaAppGuest;
  const limits = core.abemaRequestLimits();
  try { guest = await AbemaAppGuest.prepare({ signal, lengths: true, requestMs: limits.requestMs, lifetimeMs: limits.metadataRunMs }); }
  catch (error) {
    // As Android's metadata runtime: the media token's refusal is the run's,
    // read by the shared core (#1229); any other failure is temporary.
    const failure = error instanceof PlaybackFailureError && error.failure.phase === 'token' && error.failure.httpStatus !== undefined ?
      core.abemaMetadataReadFailure('replayLengths', error.failure.httpStatus) : 'temporary';
    throw new AppEpisodesError(failure === 'rateLimited' ? 'RATE_LIMITED' : failure === 'notFound' ? 'NOT_FOUND' : 'TEMPORARY');
  }
  try { const lengths = await guest.replayLengths(slots); guest.confirm(); return lengths; }
  catch { throw new AppEpisodesError('TEMPORARY'); }
  finally { guest.close(); }
};
// Runs a listing page's broadcasts take: each reads what its time allows
// (Android's ABEMA_REPLAY_LENGTH_RUNS).
const LENGTH_RUNS = 3;

interface Cursor { parent: string; request: AbemaAppSeriesRequest; seen: Set<string>; groups: readonly { id: string; name: string }[] }
const resourceKey = (resource: AppResource) => resource.kind + '|' + resource.identity + '|' + resource.intent;

// Cursors are single use and bound to their parent, group and listing; a
// newest-first group can gain items between pages, so rows already shown are
// dropped from later ones.
export class AbemaAppSeriesCatalog {
  private readonly cursors = new Map<string, Cursor>();
  private closed = false;
  private revision = 0;
  private readonly life = new AbortController();
  constructor(private readonly page: (request: AbemaAppSeriesRequest, signal: AbortSignal) => Promise<AbemaAppSeriesPage> = guestAbemaAppSeriesPage,
    private readonly lengths: AbemaAppReplayLengthRun = guestAbemaAppReplayLengths) {}
  async browse(parent: AppResource, group: string | undefined, cursor: string | undefined, signal: AbortSignal): Promise<AppEpisodePage> {
    const scope = abemaAppSeriesParent(parent);
    if (!scope || group !== undefined && !child(scope.seriesId, group) || scope.seasonId !== undefined && !child(scope.seriesId, scope.seasonId))
      throw new AppEpisodesError('INVALID_INPUT');
    if (this.closed || signal.aborted) throw new AppEpisodesError('ACCESS_REQUIRED');
    const local = this.revision, key = resourceKey(parent);
    let saved: Cursor | undefined;
    if (cursor === undefined) this.cursors.clear();
    else {
      saved = this.cursors.get(cursor); this.cursors.delete(cursor);
      if (!saved || saved.parent !== key || group !== undefined && group !== saved.request.groupId) throw new AppEpisodesError('INVALID_INPUT');
    }
    const request: AbemaAppSeriesRequest = saved?.request ?? { seriesId: scope.seriesId, offset: 0,
      ...(scope.seasonId !== undefined ? { seasonId: scope.seasonId } : {}), ...(group !== undefined ? { groupId: group } : {}) };
    const page = await this.page(request, AbortSignal.any([signal, this.life.signal]));
    if (this.closed || this.revision !== local || signal.aborted) throw new AppEpisodesError('ACCESS_REQUIRED');
    // Exactly the requested parent, season and group.
    if (page.seriesId !== request.seriesId || request.seasonId !== undefined && page.seasonId !== request.seasonId ||
      request.groupId !== undefined && page.groupId !== request.groupId) throw new AppEpisodesError('INVALID_INPUT');
    const seen = saved?.seen ?? new Set<string>();
    const fresh = page.entries.filter(entry => !seen.has(resourceKey(entry.resource)));
    if (page.more && request.offset === MAX_OFFSET) throw new AppEpisodesError('TEMPORARY');
    const groups = page.groups ?? saved?.groups ?? [];
    let next: string | undefined;
    if (page.more && page.groupId !== undefined && page.seasonId !== undefined && page.viewingTypes.length) {
      next = crypto.randomUUID();
      this.cursors.set(next, { parent: key, groups, seen: new Set([...seen, ...fresh.map(entry => resourceKey(entry.resource))]),
        request: { seriesId: request.seriesId, offset: request.offset + PAGE, seasonId: page.seasonId, groupId: page.groupId, viewingTypes: page.viewingTypes } });
      while (this.cursors.size > 16) this.cursors.delete(this.cursors.keys().next().value!);
    }
    return { entries: fresh.map(entry => structuredClone(entry)), ...(next ? { cursor: next } : {}),
      groups: groups.map(item => ({ id: item.id, title: item.name })), ...(page.groupId !== undefined ? { group: page.groupId } : {}) };
  }
  // Listed broadcasts' real lengths (#672), as Android's
  // AbemaSeriesChildrenCatalog.replayLengths: 1 to 20 distinct broadcasts,
  // read in up to LENGTH_RUNS runs, each continuing with the broadcasts the
  // last never started. Lengths already read are kept even if a later run
  // fails or the caller cancels; continuations are untouched.
  async replayLengths(resources: readonly AppResource[], signal: AbortSignal): Promise<AppReplayLength[]> {
    const slots = resources.map(resource => {
      const parts = resource.identity.split('/');
      return resource.kind === 'slot' && resource.intent === 'BROADCAST' && parts.length === 2 && parts.every(part => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(part)) ?
        { channelId: parts[0], slotId: parts[1] } : undefined;
    });
    if (!slots.length || slots.length > 20 || new Set(resources.map(resourceKey)).size !== resources.length || slots.some(slot => !slot))
      throw new AppEpisodesError('INVALID_INPUT');
    const local = this.revision, current = () => !this.closed && this.revision === local;
    if (!current()) throw new AppEpisodesError('ACCESS_REQUIRED');
    const found = new Map<number, number>(), life = AbortSignal.any([signal, this.life.signal]);
    let pending = slots.map((slot, index) => ({ ...slot!, index })), failure: AppEpisodesError | undefined;
    for (let run = 0; run < LENGTH_RUNS; run++) {
      if (signal.aborted) { failure = new AppEpisodesError('TEMPORARY'); break; }
      if (!current()) { failure = new AppEpisodesError('ACCESS_REQUIRED'); break; }
      let reply: Awaited<ReturnType<AbemaAppReplayLengthRun>>;
      try { reply = await this.lengths(pending.map(({ channelId, slotId }) => ({ channelId, slotId })), life); }
      catch (error) { failure = error instanceof AppEpisodesError ? error : new AppEpisodesError('TEMPORARY'); break; }
      if (reply.seconds.length !== pending.length || !Number.isSafeInteger(reply.unread) || reply.unread < 0 || reply.unread > pending.length) {
        failure = new AppEpisodesError('TEMPORARY'); break;
      }
      reply.seconds.forEach((seconds, at) => { if (seconds !== undefined && at < pending.length - reply.unread) found.set(pending[at].index, seconds); });
      pending = pending.slice(pending.length - reply.unread);
      if (!pending.length) break;
    }
    if (!current()) throw new AppEpisodesError('ACCESS_REQUIRED');
    if (!found.size && failure) throw failure;
    return [...found].map(([index, seconds]) => ({ resource: structuredClone(resources[index]), seconds }));
  }
  close(): void { this.closed = true; this.revision++; this.cursors.clear(); this.life.abort(); }
}
