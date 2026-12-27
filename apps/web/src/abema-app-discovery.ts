import type { AppStream } from './app-config';
import { AppCatalogError, type AppCatalogEntry, type AppCatalogPage } from './app-services';
import { AbemaAppGuest } from './abema-app-guest';
import { loadAbemaChannelCore } from './abema-app-catalog';
import { loadAbemaProviderCore, type AbemaProviderCore } from './abema-media-core';

// ABEMA's Schedule and search on Find streams (#946), as Android's
// AbemaScheduleCatalog and AbemaSearchCatalog: each first page (and each
// search page) reads through one fresh anonymous metadata guest, closed
// afterwards. The shared core builds the requests, reads the timetable and
// search answers as Android's metadata runtime does, pages the schedule and
// decides where a search continues. Only public identities, titles and
// lengths leave.
type Entry = Omit<AppStream, 'id'>;
// A channel's scheduled program: its public title and times.
export interface AppScheduledProgram { title: string; startEpochMs: number; endEpochMs: number }
// A channel's scheduled program now and next (#560), as Android's CatalogAiring.
export interface AppChannelAiring { current: AppScheduledProgram | null; next: AppScheduledProgram | null }
type Request = Parameters<AbemaProviderCore['abemaRequestUrl']>[0];
type Position = NonNullable<Parameters<AbemaProviderCore['abemaSearchRequest']>[0]>;

// One metadata GET through the guest: the body, or a closed failure.
export type AbemaAppRead = (uri: string, maximum: number) => Promise<{ status?: number; body?: string }>;
// Runs `work` with a fresh metadata guest's reads, within the core's
// metadata run time from the guest's start, as Android's metadata runtime
// runs it: a run past it fails as temporary.
export type AbemaAppGuestReads = <T>(signal: AbortSignal, work: (read: AbemaAppRead) => Promise<T>) => Promise<T>;
export const abemaAppGuestReads: AbemaAppGuestReads = async (signal, work) => {
  let guest: AbemaAppGuest;
  try {
    const limits = (await loadAbemaChannelCore()).abemaRequestLimits();
    guest = await AbemaAppGuest.prepare({ signal, metadata: true, requestMs: limits.requestMs, lifetimeMs: limits.metadataRunMs });
  } catch { throw new AppCatalogError('TEMPORARY'); }
  try { const value = await work((uri, maximum) => guest.read(uri, maximum)); guest.confirm(); return value; }
  catch (error) { throw error instanceof AppCatalogError ? error : new AppCatalogError('TEMPORARY'); }
  finally { guest.close(); }
};

// One document: the core's URL, its answer read by `parse` up to the core's
// limit for it. The shared core decides what a refusal's status means
// (#1229) and, as Android's metadata outcome, when a rate limit ABEMA states
// no time for retries.
async function document<T>(read: AbemaAppRead, kind: 'schedule' | 'search', request: Request, parse: (body: string) => T): Promise<T> {
  const provider = await loadAbemaProviderCore(), uri = provider.abemaRequestUrl(request);
  if (uri === null) throw new AppCatalogError('INVALID_INPUT');
  const operation = provider.abemaRequestOperation(uri), maximum = operation === null ? null : provider.abemaResponseBytes(operation);
  if (maximum === null) throw new AppCatalogError('INVALID_INPUT');
  const reply = await read(uri, maximum);
  if (reply.status !== 200 || reply.body === undefined) {
    const core = await loadAbemaChannelCore(), failure = core.abemaMetadataReadFailure(kind, reply.status ?? null);
    throw failure === 'rateLimited' ? new AppCatalogError('RATE_LIMITED', core.catalogRetryAtMs(null, Date.now())) :
      new AppCatalogError(failure === 'notFound' ? 'NOT_FOUND' : 'TEMPORARY');
  }
  try { return parse(reply.body); } catch { throw new AppCatalogError('TEMPORARY'); }
}

const key = (entry: Entry) => ({ provider: 'abema', kind: entry.resource.kind, identity: entry.resource.identity, intent: entry.resource.intent });

// The timetable's broadcasts, as Android's AbemaScheduleCatalog: one snapshot
// per first page, of every channel (the Schedule tab) or one channel (its
// programs), 100 slots a page. A continuation is single use and bound to
// its listing.
export class AbemaAppScheduleCatalog {
  private snapshot?: { channel?: string; entries: AppCatalogEntry[]; offset: number; cursor: string };
  private closed = false;
  private revision = 0;
  private readonly life = new AbortController();
  constructor(private readonly reads: AbemaAppGuestReads = abemaAppGuestReads) {}
  async browse(channel: string | undefined, cursor: string | undefined, signal: AbortSignal): Promise<AppCatalogPage> {
    // A channel by the shared core's identity grammar (#1554).
    const core = await loadAbemaProviderCore();
    if (channel !== undefined && !core.abemaIdentityValid('channel', channel)) { this.clear(); throw new AppCatalogError('INVALID_INPUT'); }
    if (this.closed || signal.aborted) throw new AppCatalogError('ACCESS_REQUIRED');
    let snapshot: { entries: AppCatalogEntry[]; offset: number };
    if (cursor === undefined) {
      this.clear(); const local = this.revision;
      const projection = await this.reads(AbortSignal.any([signal, this.life.signal]), read =>
        document(read, 'schedule', { kind: 'timetable' }, body => core.abemaTimetable(body, channel ?? null)));
      if (this.closed || this.revision !== local || signal.aborted) throw new AppCatalogError('ACCESS_REQUIRED');
      // Each row shows its slot's times (#1754).
      snapshot = { offset: 0, entries: projection.slots.map(slot => ({ resource: { kind: 'slot', identity: `${slot.channelId}/${slot.slotId}`, intent: 'BROADCAST' },
        title: slot.title, availability: 'UNKNOWN', ...(slot.durationSeconds !== null ? { durationSeconds: slot.durationSeconds } : {}),
        ...(slot.startAt !== null && slot.endAt !== null ? { broadcastTimes: { startEpochMs: slot.startAt * 1000, endEpochMs: slot.endAt * 1000 } } : {}) })) };
    } else {
      const saved = this.snapshot; this.snapshot = undefined;
      if (!saved || saved.cursor !== cursor || saved.channel !== channel) { this.clear(); throw new AppCatalogError('INVALID_INPUT'); }
      snapshot = saved;
    }
    // The shared core's page of the snapshot (#991).
    const page = core.abemaSchedulePage(snapshot.offset, snapshot.entries.length);
    if (!page) { this.clear(); throw new AppCatalogError('INVALID_INPUT'); }
    const entries = structuredClone(snapshot.entries.slice(snapshot.offset, page.end)), next = page.more ? crypto.randomUUID() : undefined;
    this.snapshot = next ? { channel, entries: snapshot.entries, offset: page.end, cursor: next } : undefined;
    return { entries, ...(next ? { cursor: next } : {}) };
  }
  // A channel's scheduled program now and next (#560), from one fresh
  // channel-filtered timetable, as Android's AbemaScheduleCatalog.airing: the
  // shared core picks them. A Schedule listing being paged is left alone.
  async airing(channel: string, signal: AbortSignal): Promise<AppChannelAiring> {
    const core = await loadAbemaProviderCore();
    if (!core.abemaIdentityValid('channel', channel)) throw new AppCatalogError('INVALID_INPUT');
    if (this.closed || signal.aborted) throw new AppCatalogError('ACCESS_REQUIRED');
    const projection = await this.reads(AbortSignal.any([signal, this.life.signal]), read =>
      document(read, 'schedule', { kind: 'timetable' }, body => core.abemaTimetable(body, channel)));
    if (this.closed || signal.aborted) throw new AppCatalogError('ACCESS_REQUIRED');
    const slots = projection.slots, nowEpochMs = Date.now();
    const airing = core.abemaChannelAiring(slots.map(slot => slot.startAt !== null && slot.endAt !== null ?
      { startEpochSeconds: slot.startAt, endEpochSeconds: slot.endAt } : null), nowEpochMs);
    const program = (at: number | null): AppScheduledProgram | null => {
      const slot = at === null ? undefined : slots[at];
      return slot && slot.startAt !== null && slot.endAt !== null ? { title: slot.title, startEpochMs: slot.startAt * 1000, endEpochMs: slot.endAt * 1000 } : null;
    };
    return { current: program(airing.current), next: program(airing.next) };
  }
  private clear() { this.revision++; this.snapshot = undefined; }
  close(): void { this.closed = true; this.clear(); this.life.abort(); }
}

// ABEMA's search, as Android's AbemaSearchCatalog: the summary of every
// result group, then 20 rows at a time through the groups with more, where
// the shared core decides. Provider offsets may overlap or omit changing
// results; the pages do not claim a snapshot.
export class AbemaAppSearchCatalog {
  private continuation?: { token: string; query: string; position: Position };
  private closed = false;
  private revision = 0;
  private readonly life = new AbortController();
  constructor(private readonly reads: AbemaAppGuestReads = abemaAppGuestReads) {}
  async browse(query: string, cursor: string | undefined, signal: AbortSignal): Promise<AppCatalogPage> {
    if (this.closed || signal.aborted) throw new AppCatalogError('ACCESS_REQUIRED');
    const core = await loadAbemaProviderCore();
    if (cursor === undefined) this.clear();
    const local = this.revision, saved = cursor === undefined ? undefined : this.continuation;
    this.continuation = undefined;
    if (cursor !== undefined && (!saved || saved.token !== cursor || saved.query !== query)) { this.clear(); throw new AppCatalogError('INVALID_INPUT'); }
    const plan = core.abemaSearchRequest(saved?.position ?? null);
    if (plan.kind === 'refused') { this.clear(); throw new AppCatalogError('TEMPORARY'); }
    const moduleId = plan.kind === 'group' ? plan.groupId : null;
    const modules = await this.reads(AbortSignal.any([signal, this.life.signal]), read =>
      document(read, 'search', { kind: 'search', query, moduleId, offset: plan.kind === 'group' ? plan.offset : 0 },
        body => core.abemaSearchModules(body, moduleId).map(module => ({ id: module.id, total: module.total, entries: module.entries.map(row => {
          // What a hit is listed as, its identity checked per kind: the
          // shared core's rule (Android's abemaSearchResource).
          const intent = core.abemaSearchIntent(row.kind, row.id); if (intent === null) throw Error('Unknown kind');
          return { resource: { kind: row.kind, identity: row.id, intent: intent.toUpperCase() as AppStream['resource']['intent'] },
            title: row.title, availability: 'UNKNOWN' } satisfies Entry;
        }) }))));
    if (this.closed || this.revision !== local || signal.aborted) throw new AppCatalogError('ACCESS_REQUIRED');
    const rows = modules.flatMap(module => module.entries);
    const step = core.abemaSearchStep(saved?.position ?? null, modules.map(module => ({ id: module.id, total: module.total, rows: module.entries.map(key) })));
    if (step.kind !== 'listed') { this.clear(); throw new AppCatalogError('TEMPORARY'); }
    const next = step.next ? crypto.randomUUID() : undefined;
    this.continuation = next && step.next ? { token: next, query, position: step.next } : undefined;
    return { entries: step.rows.map(index => structuredClone(rows[index])), ...(next ? { cursor: next } : {}) };
  }
  private clear() { this.revision++; this.continuation = undefined; }
  close(): void { this.closed = true; this.clear(); this.life.abort(); }
}
