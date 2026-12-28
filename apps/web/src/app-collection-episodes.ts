import type { AppConfiguredSource, AppResource, AppService, ProviderReads } from './app-config';
import { listedReads, replayLengthReads } from './app-provider-data';
import { BEFORE_CORE, renderText } from './core-text';
import { collectionEpisodesFailureMessage, loadCatalogCore, pageFailure } from './app-catalog-paging';
import { AppEpisodesError, type AppEpisodeEntry, type AppEpisodePage, type AppEpisodesFailure, type AppReplayLength } from './app-services';
import type { CatalogResourceKey, CollectionEpisodesEvent, CollectionEpisodesOutcome, CollectionEpisodesPaging,
  ReplayLengthOutcome } from '../../../build/core/web/tachiai_core_web.js';

// One collection's episode list on the main picker (#550), newest first in the
// provider's own order, as Android's CollectionEpisodes. Pages already loaded
// stay for the session. groups are the provider's episode groups (tabs, #622)
// in its order, and group the one listed; both stay empty/undefined for
// collections without groups.
export interface CollectionEpisodesState {
  entries: AppEpisodeEntry[];
  loading: boolean;
  loaded: boolean;
  more: boolean;
  failure?: string;
  groups: { id: string; title: string }[];
  group?: string;
  // The account check's status while the first page waits for it (#966).
  status?: string;
}
const empty = (): CollectionEpisodesState => ({ entries: [], loading: false, loaded: false, more: false, groups: [] });

// A listed length in the shared core's English (#991), as on Android:
// `1h 58m`, `45m`, or `40s` under a minute; minutes round to the nearest
// (conformance/catalog/duration.json). Nothing outside 1 second to 7 days.
export type DurationCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'catalogDuration' | 'catalogDurationText'>;
export function formatCatalogDuration(core: DurationCore, seconds: number): string | undefined {
  const duration = core.catalogDuration(seconds);
  return duration ? renderText(core.catalogDurationText(duration)) : undefined;
}

// The shared core's paging rules (#991), as Android's: collection_episodes_apply;
// and its replay-length rules (#672): which broadcasts to ask for, which
// answered lengths to keep and which to ask for again.
export type EpisodesCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'collectionEpisodesApply' |
  'replayLengthNext' | 'replayLengthAccepted' | 'replayLengthFinish' | 'replayLengthLimits'>;
type LengthsCore = Pick<EpisodesCore, 'replayLengthNext' | 'replayLengthAccepted' | 'replayLengthFinish' | 'replayLengthLimits'>;

const coreKey = (service: AppService, resource: AppResource): CatalogResourceKey =>
  ({ provider: service, kind: resource.kind, identity: resource.identity, intent: resource.intent });
const cacheKey = (service: AppService, resource: AppResource) => JSON.stringify(coreKey(service, resource));

// Real replay lengths of listed broadcasts (#672), which a provider may list
// with their scheduled span, as Android's ReplayLengthCache: display metadata
// only, kept in memory for the page's session, as many of the most recently
// used as the shared core's replayLengthLimits keep (#1382).
export class ReplayLengthCache {
  static readonly session = new ReplayLengthCache();
  private readonly known = new Map<string, number>();
  constructor(private readonly capacity?: number) {}
  get(service: AppService, resource: AppResource): number | undefined {
    const key = cacheKey(service, resource), seconds = this.known.get(key);
    if (seconds !== undefined) { this.known.delete(key); this.known.set(key, seconds); }
    return seconds;
  }
  // The entry with its known length in place of its listed duration.
  withLength<T extends AppEpisodeEntry>(service: AppService, entry: T): T {
    const seconds = this.get(service, entry.resource);
    return seconds === undefined ? entry : { ...entry, durationSeconds: seconds };
  }
  // Keeps only lengths that were asked for and are valid display durations
  // (the shared core's rule, #991).
  record(core: LengthsCore, service: AppService, asked: readonly AppResource[], found: readonly AppReplayLength[]) {
    const lengths = found.filter(length => Number.isSafeInteger(length.seconds)), capacity = this.capacity ?? core.replayLengthLimits().cachedLengths;
    const kept = core.replayLengthAccepted(asked.map(resource => coreKey(service, resource)),
      lengths.map(length => ({ key: coreKey(service, length.resource), seconds: length.seconds })));
    for (const index of kept) {
      const key = cacheKey(service, lengths[index].resource);
      this.known.delete(key); this.known.set(key, lengths[index].seconds);
      while (this.known.size > capacity) this.known.delete(this.known.keys().next().value!);
    }
  }
}

// How a length request ended: the lengths read, or its failure; null when it
// never reached the provider.
export type ReplayLengthResult = { lengths: AppReplayLength[] } | { failure: AppEpisodesFailure } | null;

// One listing owner's length requests, as Android's ReplayLengthRequests: a
// page of listed broadcasts at a time, each tried once until the listing is
// reloaded. A broadcast without a length (live, upcoming or unreadable)
// keeps its span.
export class ReplayLengthRequests {
  private readonly tried = new Set<string>();
  constructor(readonly cache: ReplayLengthCache) {}
  // A reloaded listing tries its broadcasts again.
  reset() { this.tried.clear(); }
  // One broadcast is tried again (a refreshed configured item).
  retry(service: AppService, resource: AppResource) { this.tried.delete(cacheKey(service, resource)); }
  // The next request, marked tried: up to 20 listed broadcasts without a
  // known length (the shared core's choice, #991).
  next(core: LengthsCore, service: AppService, entries: readonly AppEpisodeEntry[]): AppResource[] {
    const candidates = entries.map(entry => ({ key: coreKey(service, entry.resource), known: this.cache.get(service, entry.resource) !== undefined,
      tried: this.tried.has(cacheKey(service, entry.resource)) }));
    const asked = core.replayLengthNext(candidates).map(index => entries[index].resource);
    for (const resource of asked) this.tried.add(cacheKey(service, resource));
    return asked;
  }
  // Records a request's outcome; current is false once it was cancelled.
  // Returns true when the owner can ask for the listing's next page of
  // broadcasts. Which broadcasts are tried again is the shared core's rule.
  finished(core: LengthsCore, service: AppService, asked: readonly AppResource[], result: ReplayLengthResult, current: boolean): boolean {
    let outcome: ReplayLengthOutcome;
    if (result === null) outcome = { kind: 'notSent' };
    else if ('lengths' in result) { this.cache.record(core, service, asked, result.lengths); outcome = { kind: 'read' }; }
    else outcome = { kind: 'failed', failure: pageFailure(result.failure) };
    const finish = core.replayLengthFinish(outcome, current);
    // A cancelled request may have returned only part of its page.
    if (finish.retry !== 'stayTried') for (const resource of asked)
      if (finish.retry === 'all' || this.cache.get(service, resource) === undefined) this.tried.delete(cacheKey(service, resource));
    return finish.nextPage;
  }
}

// Android's PickerCollectionEpisodes. A first page or Retry waits for the
// provider's account readiness when the host has one (the desktop app's
// saved ABEMA account, #966): its status shows while loading, and a refusal
// shows instead of the listing. The shared core decides each read, its single-use continuation, a group
// switch replacing a pending read and which episodes are listed; this keeps
// the entries and makes the requests. Each page and replay-length read also
// goes to record, for the provider-data store (#1995).
// The account check's refusal, shown in place of the listing.
class AccountRefused extends Error { constructor(readonly text: string) { super('Account unavailable.'); } }
export class PickerCollectionEpisodes {
  private readonly states = new Map<string, CollectionEpisodesState>();
  private readonly pagings = new Map<string, CollectionEpisodesPaging>();
  private readonly requests = new Map<string, AbortController>();
  private generation = 0;
  // Replay lengths (#672): a listed finished broadcast shows its scheduled
  // span until its real length arrives in the background, while its page is
  // shown. Known lengths stay for the page's session; a broadcast without
  // one keeps its span. Attempts are retried only when the listing is
  // reloaded.
  private readonly lengths: ReplayLengthRequests;
  // Each listing's provider, for its entries' lengths.
  private readonly services = new Map<string, AppService>();
  private shownKey?: string;
  private lengthsRun = 0;
  private lengthsRequest?: AbortController;
  constructor(
    private readonly browse: (source: AppConfiguredSource, group: string | undefined, cursor: string | undefined, signal: AbortSignal) => Promise<AppEpisodePage>,
    private readonly changed: () => void,
    // The picker's core, loaded before any collection is listed.
    private readonly core: () => EpisodesCore | undefined,
    // The real lengths of listed broadcasts, when the provider reads them.
    private readonly replayLengths?: (source: AppConfiguredSource, resources: AppResource[], signal: AbortSignal) => Promise<AppReplayLength[]>,
    cache: ReplayLengthCache = ReplayLengthCache.session,
    // Answers undefined to list, or the message to show instead; `status`
    // reports progress (renewing) while it runs.
    private readonly accountReady?: (source: AppConfiguredSource, signal: AbortSignal, status: (line: string) => void) => Promise<string | undefined>,
    // A provider read for the provider-data store, of the source's instance.
    private readonly record: (reads: ProviderReads) => void = () => {},
  ) { this.lengths = new ReplayLengthRequests(cache); }
  private key(source: AppConfiguredSource) { return [source.instanceId, source.resource.kind, source.resource.identity].join('|'); }
  state(source: AppConfiguredSource): CollectionEpisodesState { return this.states.get(this.key(source)) ?? empty(); }
  // more = false (re)loads the current group from the newest page; true
  // appends the next page.
  load(source: AppConfiguredSource, more: boolean) { this.request(source, { kind: 'load', more }); }
  // Lists another of the collection's groups from its newest page.
  selectGroup(source: AppConfiguredSource, group: string) { this.request(source, { kind: 'selectGroup', group }); }
  private apply(core: EpisodesCore, key: string, event: CollectionEpisodesEvent): CollectionEpisodesOutcome {
    const applied = core.collectionEpisodesApply(this.pagings.get(key) ?? null, [event]);
    this.pagings.set(key, applied.state); return applied.outcomes[0];
  }
  private request(source: AppConfiguredSource, event: CollectionEpisodesEvent) {
    const core = this.core();
    if (!core) return;
    const key = this.key(source), read = this.apply(core, key, event);
    if (read.kind !== 'read') return;
    this.services.set(key, source.service);
    if (read.cursor === null) this.lengths.reset();
    // The listing comes first: a background length run yields to it.
    this.stopLengths();
    const current = this.state(source), paging = this.pagings.get(key)!;
    this.states.set(key, { ...current, ...(read.cleared ? { entries: [] } : {}), group: paging.group ?? undefined, loading: true, more: paging.more, failure: undefined,
      status: undefined });
    this.requests.get(key)?.abort();
    const controller = new AbortController(), local = this.generation;
    this.requests.set(key, controller);
    const latest = () => local === this.generation && this.pagings.get(key)?.request === read.request;
    this.changed();
    const keyOf = (entry: AppEpisodeEntry) => ({ provider: source.service, kind: entry.resource.kind, identity: entry.resource.identity, intent: entry.resource.intent });
    // Later pages continue an already admitted listing.
    const ready = read.cursor !== null || !this.accountReady ? Promise.resolve(undefined) : this.accountReady(source, controller.signal, status => {
      const waiting = this.states.get(key);
      if (latest() && waiting?.loading) { this.states.set(key, { ...waiting, status }); this.changed(); }
    });
    void ready.then(refused => {
      if (refused !== undefined) throw new AccountRefused(refused);
      const waiting = this.states.get(key);
      if (latest() && waiting?.status !== undefined) { this.states.set(key, { ...waiting, status: undefined }); this.changed(); }
      return this.browse(source, read.group ?? undefined, read.cursor ?? undefined, controller.signal);
    }).then(page => {
      this.record(listedReads(source.instanceId, source.service, page.entries));
      if (local !== this.generation) return;
      const previous = this.states.get(key) ?? empty();
      const listed = this.apply(core, key, { kind: 'page', request: read.request, keys: page.entries.map(keyOf), nextCursor: page.cursor ?? null,
        groups: page.groups.map(group => group.id), group: page.group ?? null });
      if (listed.kind !== 'listed') return;
      const paging = this.pagings.get(key)!, entries = page.entries.map(entry => this.lengths.cache.withLength(source.service, entry));
      this.states.set(key, { entries: listed.entries.map(from => from.kind === 'previous' ? previous.entries[from.index] : entries[from.index]),
        loading: false, loaded: true, more: paging.more, groups: page.groups, ...(paging.group !== null ? { group: paging.group } : {}) });
      this.changed();
      this.fetchLengths(source);
    }, async error => {
      // Android's collectionEpisodesFailureMessage: the shared core's rule
      // and English (#991), loaded with the picker.
      const reason = error instanceof AppEpisodesError ? error.failure : 'TEMPORARY';
      const failure = error instanceof AccountRefused ? error.text :
        await loadCatalogCore().then(core => collectionEpisodesFailureMessage(core, reason), () => BEFORE_CORE.episodesUnloaded);
      if (!latest() || this.apply(core, key, { kind: 'failed', request: read.request }).kind !== 'failureShown') return;
      const previous = this.states.get(key) ?? empty();
      this.states.set(key, { ...previous, loading: false, loaded: true, more: false, failure, status: undefined });
      this.changed();
    });
  }
  // The collection's page is shown (true) or left (false). Replay lengths
  // (#672) load in the background only while it is shown.
  shown(source: AppConfiguredSource, visible: boolean) {
    const key = this.key(source);
    if (visible) { this.shownKey = key; this.fetchLengths(source); }
    else if (this.shownKey === key) { this.shownKey = undefined; this.stopLengths(); }
  }
  // Ends a running length request; its broadcasts can be tried again.
  private stopLengths() {
    this.lengthsRun++;
    this.lengthsRequest?.abort(); this.lengthsRequest = undefined;
  }
  // One page of the shown listing's broadcasts at a time, once it has loaded.
  private fetchLengths(source: AppConfiguredSource) {
    const key = this.key(source), state = this.states.get(key), core = this.core(), read = this.replayLengths;
    if (!core || !read || this.shownKey !== key || !state || state.loading || !state.loaded) return;
    const wanted = this.lengths.next(core, source.service, state.entries);
    if (!wanted.length) return;
    const run = ++this.lengthsRun, local = this.generation, controller = new AbortController();
    const current = () => this.lengthsRun === run;
    this.lengthsRequest = controller;
    void Promise.resolve().then((): Promise<ReplayLengthResult> | null => !current() ? null :
      read(source, wanted, controller.signal).then(lengths => ({ lengths }),
        error => ({ failure: error instanceof AppEpisodesError ? error.failure : 'TEMPORARY' as const }))).then(result => {
      if (this.lengthsRequest === controller) this.lengthsRequest = undefined;
      if (result && 'lengths' in result) this.record(replayLengthReads(source.instanceId, result.lengths));
      if (local !== this.generation) return;
      const next = this.lengths.finished(core, source.service, wanted, result, current());
      if (result && 'lengths' in result) {
        for (const [other, value] of this.states) {
          const service = this.services.get(other);
          if (service) this.states.set(other, { ...value, entries: value.entries.map(entry => this.lengths.cache.withLength(service, entry)) });
        }
        this.changed();
      }
      if (next) this.fetchLengths(source);
    });
  }
  // Ends every listing; loaded pages are discarded with the session.
  close() {
    this.generation++;
    this.stopLengths();
    for (const request of this.requests.values()) request.abort();
    this.states.clear(); this.pagings.clear(); this.requests.clear(); this.services.clear();
    this.lengths.reset(); this.shownKey = undefined;
  }
}
