import type { AppResource } from './app-config';
import { AppEpisodesError, type AppEpisodeEntry, type AppEpisodePage, type AppEpisodesFailure, type AppReplayLength } from './app-services';
import { AbemaAppGuest, type AbemaAppReplaySlot } from './abema-app-guest';
import { loadAbemaChannelCore } from './abema-app-catalog';
import { loadAbemaProviderCore, type AbemaProviderCore } from './abema-media-core';
import { PlaybackFailureError } from './playback-failure';
import { pageFailure } from './app-catalog-paging';

type AbemaSeriesChain = Parameters<AbemaProviderCore['abemaSeriesChainStep']>[0];

// A saved ABEMA series or exact season's episodes on the picker (#550), as
// Android's AbemaSeriesChildrenCatalog: the content-list chain ABEMA's own
// series page uses (#622), newest first, one fresh anonymous metadata guest
// per page. The shared core builds the requests and reads the answers as
// Android's metadata runtime does (#1300). Only public identities, titles,
// lengths and group names leave. Which parents list episodes, the pages a
// listing reads and what each shows are the shared core's rules (#991).
type CoreRequest = NonNullable<ReturnType<AbemaProviderCore['abemaSeriesRequest']>>;
type CoreKey = Parameters<AbemaProviderCore['abemaSeriesParent']>[0];
const coreKey = (resource: AppResource): CoreKey => ({ provider: 'abema', kind: resource.kind, identity: resource.identity, intent: resource.intent });
// A failure the shared core decided, as the app names it.
const appFailure = (failure: string) => failure.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AppEpisodesFailure;
// A rate limit ABEMA stated no time for retries after the shared core's
// fallback, as Android's metadata outcome does.
export async function abemaAppEpisodesFailure(failure: AppEpisodesFailure): Promise<AppEpisodesError> {
  if (failure !== 'RATE_LIMITED') return new AppEpisodesError(failure);
  const core = await loadAbemaChannelCore();
  return new AppEpisodesError(failure, core.catalogRetryAtMs(null, Date.now()));
}

// The parent a saved collection names: a series, or an exact season
// ("seriesId/seasonId"), by the shared core's rule. Anything else offers no
// episodes.
export async function abemaAppSeriesParent(resource: AppResource): Promise<{ seriesId: string; seasonId?: string } | undefined> {
  const parent = (await loadAbemaProviderCore()).abemaSeriesParent(coreKey(resource));
  return parent ? { seriesId: parent.seriesId, ...(parent.seasonId !== null ? { seasonId: parent.seasonId } : {}) } : undefined;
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
  return abemaAppEpisodesFailure(kind === 'notFound' ? 'NOT_FOUND' : kind === 'rateLimited' ? 'RATE_LIMITED' : 'TEMPORARY');
};

// Only the reviewed chain, in the shared core's order as Android's (#1554): on
// a first page the series structure and the chosen group's sections, then
// that group's contents newest first.
export async function fetchAbemaAppSeriesPage(request: AbemaAppSeriesRequest, get: AbemaAppContentList): Promise<AbemaAppSeriesPage> {
  const core = await loadAbemaProviderCore();
  const document = async <T>(target: Parameters<AbemaProviderCore['abemaRequestUrl']>[0], parse: (body: string) => T): Promise<T> => {
    const uri = core.abemaRequestUrl(target), operation = uri === null ? null : core.abemaRequestOperation(uri);
    // How much of each answer is read is the shared core's limit.
    const maximum = operation === null ? null : core.abemaResponseBytes(operation);
    if (uri === null || maximum === null) throw new AppEpisodesError('TEMPORARY');
    const reply = await get(uri, maximum);
    if (reply.status !== 200 || reply.body === undefined) throw await failure(reply.status);
    try { return parse(reply.body); } catch { throw new AppEpisodesError('TEMPORARY'); }
  };
  let chain: AbemaSeriesChain = { seasonId: request.seasonId ?? null, groupId: request.groupId ?? null,
      viewingTypes: request.viewingTypes === undefined ? null : [...request.viewingTypes], structureRead: false },
    groups: { id: string; name: string }[] | undefined, seasonName: string | undefined,
    contents: { entries: AppEpisodeEntry[]; more: boolean } = { entries: [], more: false };
  for (let next = core.abemaSeriesChainStep(chain); next.kind !== 'page'; next = core.abemaSeriesChainStep(chain)) {
    if (next.kind === 'structure') {
      const structure = await document({ kind: 'seriesStructure', seriesId: request.seriesId },
        body => core.abemaSeriesStructure(body, request.seriesId, request.seasonId ?? null, request.groupId ?? null));
      seasonName = structure.seasonName ?? undefined; groups = structure.groups;
      chain = { seasonId: structure.seasonId ?? null, groupId: structure.groupId ?? null, viewingTypes: null, structureRead: true };
    } else if (next.kind === 'sections') {
      const { groupId, seasonId } = next;
      chain = { ...chain, viewingTypes: await document({ kind: 'seriesSections', groupId, seasonId }, body => core.abemaSeriesSections(body)) };
    } else {
      const { groupId, seasonId, viewingTypes } = next;
      contents = await document({ kind: 'seriesContents', groupId, seasonId, newest: true, offset: request.offset, viewingTypes },
        body => { const page = core.abemaSeriesContents(body); return { entries: entriesOf(page), more: page.more }; });
      break;
    }
  }
  const seasonId = chain.seasonId ?? undefined, groupId = chain.groupId ?? undefined, viewingTypes = chain.viewingTypes ?? [];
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
    throw await abemaAppEpisodesFailure(failure === 'rateLimited' ? 'RATE_LIMITED' : failure === 'notFound' ? 'NOT_FOUND' : 'TEMPORARY');
  }
  try { const lengths = await guest.replayLengths(slots); guest.confirm(); return lengths; }
  catch { throw new AppEpisodesError('TEMPORARY'); }
  finally { guest.close(); }
};
interface Cursor { parent: string; request: CoreRequest; seen: CoreKey[]; groups: readonly { id: string; name: string }[] }
const resourceKey = (resource: AppResource) => resource.kind + '|' + resource.identity + '|' + resource.intent;
const request = (planned: CoreRequest): AbemaAppSeriesRequest => ({ seriesId: planned.seriesId, offset: planned.offset,
  ...(planned.seasonId !== null ? { seasonId: planned.seasonId } : {}), ...(planned.groupId !== null ? { groupId: planned.groupId } : {}),
  ...(planned.viewingTypes !== null ? { viewingTypes: planned.viewingTypes } : {}) });

// Cursors are single use and bound to their parent, group and listing. The
// shared core checks each answer, drops rows already shown (a newest-first
// group can gain items between pages) and plans the continuation, as on
// Android.
export class AbemaAppSeriesCatalog {
  private readonly cursors = new Map<string, Cursor>();
  private closed = false;
  private revision = 0;
  private readonly life = new AbortController();
  constructor(private readonly page: (request: AbemaAppSeriesRequest, signal: AbortSignal) => Promise<AbemaAppSeriesPage> = guestAbemaAppSeriesPage,
    private readonly lengths: AbemaAppReplayLengthRun = guestAbemaAppReplayLengths) {}
  async browse(parent: AppResource, group: string | undefined, cursor: string | undefined, signal: AbortSignal): Promise<AppEpisodePage> {
    const core = await loadAbemaProviderCore(), parentKey = coreKey(parent);
    if (core.abemaSeriesRequest(parentKey, group ?? null, null) === null) throw new AppEpisodesError('INVALID_INPUT');
    if (this.closed || signal.aborted) throw new AppEpisodesError('ACCESS_REQUIRED');
    const local = this.revision, key = resourceKey(parent);
    let saved: Cursor | undefined;
    if (cursor === undefined) this.cursors.clear();
    else {
      saved = this.cursors.get(cursor); this.cursors.delete(cursor);
      if (!saved || saved.parent !== key) throw new AppEpisodesError('INVALID_INPUT');
    }
    const planned = core.abemaSeriesRequest(parentKey, group ?? null, saved?.request ?? null);
    if (planned === null) throw new AppEpisodesError('INVALID_INPUT');
    const page = await this.page(request(planned), AbortSignal.any([signal, this.life.signal]));
    if (this.closed || this.revision !== local || signal.aborted) throw new AppEpisodesError('ACCESS_REQUIRED');
    const step = core.abemaSeriesStep(planned, { seriesId: page.seriesId, seasonId: page.seasonId ?? null, groupId: page.groupId ?? null,
      hasGroups: page.groups !== undefined, viewingTypes: [...page.viewingTypes], rows: page.entries.map(entry => coreKey(entry.resource)),
      more: page.more }, saved?.seen ?? []);
    if (step.kind === 'refused') { this.clear(); throw new AppEpisodesError(appFailure(step.failure)); }
    const groups = page.groups ?? saved?.groups ?? [];
    let next: string | undefined;
    if (step.next) {
      next = crypto.randomUUID();
      this.cursors.set(next, { parent: key, groups, seen: step.seen, request: step.next });
      while (this.cursors.size > core.abemaSeriesLimits().cursors) this.cursors.delete(this.cursors.keys().next().value!);
    }
    return { entries: step.fresh.map(index => structuredClone(page.entries[index])), ...(next ? { cursor: next } : {}),
      groups: groups.map(item => ({ id: item.id, title: item.name })), ...(page.groupId !== undefined ? { group: page.groupId } : {}) };
  }
  // Listed broadcasts' real lengths (#672), as Android's
  // AbemaSeriesChildrenCatalog.replayLengths: the shared core checks the
  // broadcasts (1 to 20 distinct) and plans up to three runs, each
  // continuing with the broadcasts the last never started. Lengths already
  // read are kept even if a later run fails or the caller cancels;
  // continuations are untouched.
  async replayLengths(resources: readonly AppResource[], signal: AbortSignal): Promise<AppReplayLength[]> {
    const core = await loadAbemaProviderCore();
    let runs = core.abemaReplayLengthRunsStart(resources.map(coreKey));
    if (runs === null) throw new AppEpisodesError('INVALID_INPUT');
    const local = this.revision, current = () => !this.closed && this.revision === local;
    if (!current()) throw new AppEpisodesError('ACCESS_REQUIRED');
    const life = AbortSignal.any([signal, this.life.signal]);
    let failure: AppEpisodesError | undefined;
    while (runs.result === null) {
      let error: AppEpisodesError | undefined;
      if (signal.aborted) error = new AppEpisodesError('TEMPORARY');
      else if (!current()) error = new AppEpisodesError('ACCESS_REQUIRED');
      else {
        const slots = runs.pending.map(index => runs!.slots[index]);
        try {
          const reply = await this.lengths(slots.map(({ channelId, slotId }) => ({ channelId, slotId })), life);
          runs = core.abemaReplayLengthRunsApply(runs, { kind: 'read', unread: reply.unread,
            lengths: reply.seconds.flatMap((seconds, index) => seconds === undefined ? [] : [{ index, seconds }]) });
          continue;
        } catch (thrown) { error = thrown instanceof AppEpisodesError ? thrown : new AppEpisodesError('TEMPORARY'); }
      }
      failure = error;
      runs = core.abemaReplayLengthRunsApply(runs, { kind: 'failed', failure: pageFailure(error.failure) });
    }
    if (!current()) throw new AppEpisodesError('ACCESS_REQUIRED');
    const result = runs.result;
    if (result.kind === 'failed') throw failure ?? new AppEpisodesError(appFailure(result.failure));
    return result.lengths.map(({ index, seconds }) => ({ resource: structuredClone(resources[index]), seconds }));
  }
  private clear() { this.revision++; this.cursors.clear(); }
  close(): void { this.closed = true; this.clear(); this.life.abort(); }
}
