import type { AppResource } from './app-config';
import { AppEpisodesError, type AppEpisodeEntry, type AppEpisodePage } from './app-services';
import { AbemaAppGuest } from './abema-app-guest';
import { loadAbemaChannelCore } from './abema-app-catalog';

// A saved ABEMA series or exact season's episodes on the picker (#550), as
// Android's AbemaSeriesChildrenCatalog: the content-list chain ABEMA's own
// series page uses (#622), newest first, one fresh anonymous metadata guest
// per page. Only public identities, titles, lengths and group names leave.
const CONTENTLIST = 'https://api.p-c3-e.abema-tv.com/v1/contentlist/';
const PAGE = 20, MAX_OFFSET = 9980, MAX_GROUPS = 16, MAX_SECONDS = 604800;
const seriesId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const channelId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
// Season and episode-group IDs carry their series ID as a prefix.
const child = (series: string, value: unknown): value is string => seriesId(value) && value.length > series.length + 1 && value.startsWith(series + '_');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => { throw Error('ABEMA series response refused.'); };
const safeText = (value: unknown, maximum: number): string => {
  if (typeof value !== 'string') return invalid();
  const text = value.trim();
  if (text.length < 1 || text.length > maximum || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(text)) return invalid();
  return text;
};
// First-party serializers omit empty repeated fields; explicit null or a
// wrong type still refuses.
const repeated = (object: Record<string, unknown>, key: string, maximum: number): unknown[] => {
  const value = Object.hasOwn(object, key) ? object[key] : [];
  if (!Array.isArray(value) || value.length > maximum) return invalid();
  return value;
};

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
  seriesId: string; seasonId?: string; groups?: readonly { id: string; name: string }[]; groupId?: string;
  viewingTypes: readonly number[]; entries: AppEpisodeEntry[]; more: boolean;
}

// The series structure chooses one season (requested, holding the requested
// group, or the first with groups) and its groups in provider order.
export function parseAbemaSeriesStructure(reply: unknown, request: AbemaAppSeriesRequest): { seasonId?: string; groups: { id: string; name: string }[]; groupId?: string } {
  if (!record(reply) || reply.id !== request.seriesId) return invalid();
  const seasons: { id: string; groups: { id: string; name: string }[] }[] = [], seasonIds = new Set<string>();
  for (const season of repeated(reply, 'seasons', 64)) {
    if (!record(season) || !child(request.seriesId, season.id) || seasonIds.has(season.id)) return invalid();
    seasonIds.add(season.id);
    const groupIds = new Set<string>();
    const groups = repeated(season, 'episodeGroups', MAX_GROUPS).map(group => {
      if (!record(group) || !child(request.seriesId, group.id) || groupIds.has(group.id)) return invalid();
      groupIds.add(group.id); return { id: group.id, name: safeText(group.name, 64) };
    });
    if (season.name !== undefined && season.name !== '') safeText(season.name, 160);
    seasons.push({ id: season.id, groups });
  }
  const holding = seasons.filter(season => season.groups.some(group => group.id === request.groupId));
  const season = request.seasonId !== undefined ? seasons.find(candidate => candidate.id === request.seasonId) :
    request.groupId !== undefined ? (holding.length === 1 ? holding[0] : undefined) :
      seasons.find(candidate => candidate.groups.length) ?? seasons[0];
  if (season === undefined) {
    if (request.seasonId !== undefined || request.groupId !== undefined) return invalid();
    return { groups: [] };
  }
  const groupId = request.groupId ?? season.groups[0]?.id;
  if (request.groupId !== undefined && !season.groups.some(group => group.id === request.groupId)) return invalid();
  return { seasonId: season.id, groups: season.groups, ...(groupId !== undefined ? { groupId } : {}) };
}
// Every section's viewing types, first-seen order, at most four.
export function parseAbemaSeriesSections(reply: unknown): number[] {
  if (!record(reply)) return invalid();
  const types: number[] = [];
  for (const section of repeated(reply, 'sections', 16)) {
    if (!record(section)) return invalid();
    for (const type of repeated(section, 'viewingTypes', 16)) {
      if (!Number.isSafeInteger(type) || (type as number) < 1 || (type as number) > 99) return invalid();
      if (!types.includes(type as number)) types.push(type as number);
    }
  }
  if (types.length > 4) return invalid();
  return types;
}
// Type 1 is an on-demand episode and 3 a broadcast slot; live events and
// unknown kinds are skipped. A full provider page of 20 signals more.
export function parseAbemaSeriesContents(reply: unknown): { entries: AppEpisodeEntry[]; more: boolean } {
  if (!record(reply)) return invalid();
  const raw = repeated(reply, 'episodeGroupContents', PAGE), entries: AppEpisodeEntry[] = [], seen = new Set<string>();
  for (const item of raw) {
    if (!record(item)) return invalid();
    if (item.type !== 1 && item.type !== 3) continue;
    const slot = item.type === 3;
    if (!(slot ? channelId(item.id) : seriesId(item.id)) || !record(item.episode) ||
      slot && (!record(item.slot) || !channelId(item.slot.channelId))) return invalid();
    const slotInfo = slot ? item.slot as Record<string, unknown> : undefined;
    const resource: AppResource = slotInfo ? { kind: 'slot', identity: `${slotInfo.channelId as string}/${item.id as string}`, intent: 'BROADCAST' } :
      { kind: 'episode', identity: item.id as string, intent: 'VIDEO' };
    const key = resource.kind + ':' + resource.identity;
    if (seen.has(key)) return invalid();
    seen.add(key);
    // Display length in seconds (#608); a slot may fall back to its span.
    const duration = record(item.info) ? item.info.duration : undefined;
    const span = slotInfo && Number.isSafeInteger(slotInfo.startAt) && Number.isSafeInteger(slotInfo.endAt) ?
      (slotInfo.endAt as number) - (slotInfo.startAt as number) : 0;
    const seconds = Number.isSafeInteger(duration) && (duration as number) > 0 && (duration as number) <= MAX_SECONDS ? duration as number :
      span > 0 && span <= MAX_SECONDS ? span : undefined;
    entries.push({ resource, title: safeText((item.episode as Record<string, unknown>).title, 160), ...(seconds !== undefined ? { durationSeconds: seconds } : {}) });
  }
  return { entries, more: raw.length === PAGE };
}

// One content-list GET: the parsed document, or a closed failure.
export type AbemaAppContentList = (uri: string, maximum: number) => Promise<{ status?: number; value?: Record<string, unknown> }>;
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
  const document = async <T>(uri: string, maximum: number, parse: (value: unknown) => T): Promise<T> => {
    const reply = await get(uri, maximum);
    if (reply.status !== 200 || !reply.value) throw await failure(reply.status);
    try { return parse(reply.value); } catch { throw new AppEpisodesError('TEMPORARY'); }
  };
  let { seasonId, groupId, viewingTypes } = request, groups: { id: string; name: string }[] | undefined;
  if (viewingTypes === undefined) {
    const structure = await document(CONTENTLIST + 'series/' + request.seriesId + '?includes=liveEvent%2Cslot', 256 * 1024,
      value => parseAbemaSeriesStructure(value, request));
    ({ seasonId, groupId, groups } = structure);
    viewingTypes = groupId === undefined || seasonId === undefined ? [] : await document(CONTENTLIST + 'episodeGroups/' + groupId +
      '/sections?seasonId=' + seasonId + '&premiumUser=false', 64 * 1024, parseAbemaSeriesSections);
  }
  const contents = !viewingTypes.length || groupId === undefined || seasonId === undefined ? { entries: [], more: false } :
    await document(CONTENTLIST + 'episodeGroups/' + groupId + '/contents?seasonId=' + seasonId + '&orderType=desc&limit=20&offset=' +
      request.offset + '&includes=liveEvent%2Cslot&viewingTypes=' + viewingTypes.join('%2C'), 512 * 1024, parseAbemaSeriesContents);
  return { seriesId: request.seriesId, ...(seasonId !== undefined ? { seasonId } : {}), ...(groups ? { groups } : {}),
    ...(groupId !== undefined ? { groupId } : {}), viewingTypes, entries: contents.entries, more: contents.more };
}

// One page through a fresh anonymous metadata guest, closed afterwards.
export async function guestAbemaAppSeriesPage(request: AbemaAppSeriesRequest, signal: AbortSignal): Promise<AbemaAppSeriesPage> {
  let guest: AbemaAppGuest;
  try { guest = await AbemaAppGuest.prepare({ signal, metadata: true, requestMs: (await loadAbemaChannelCore()).abemaRequestLimits().requestMs }); }
  catch { throw new AppEpisodesError('TEMPORARY'); }
  try { return await fetchAbemaAppSeriesPage(request, (uri, maximum) => guest.contentList(uri, maximum)); }
  catch (error) { throw error instanceof AppEpisodesError ? error : new AppEpisodesError('TEMPORARY'); }
  finally { guest.close(); }
}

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
  constructor(private readonly page: (request: AbemaAppSeriesRequest, signal: AbortSignal) => Promise<AbemaAppSeriesPage> = guestAbemaAppSeriesPage) {}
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
  close(): void { this.closed = true; this.revision++; this.cursors.clear(); this.life.abort(); }
}
