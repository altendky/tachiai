import { appLimits, type AppProvider, type AppResource, type AppStream } from './app-config';
import { samePublicResource } from './app-public-links';
import { BEFORE_CORE } from './core-text';
import type { CatalogEntryIntent, SettingsLine, StreamAvailability } from '../../../build/core/web/tachiai_core_web.js';
import { AppCatalogError, type AppAccounts, type AppCatalogAccess, type AppCatalogCapabilities, type AppCatalogFailure, type AppCatalogPage,
  type AppCatalogQuery } from './app-services';
import { catalogAccessExplanation, catalogCapabilities, catalogFailureClears, catalogFailureExplanation, catalogNavigation, catalogPage, catalogPageEvent, catalogPageState,
  catalogListingKind, catalogRefusal, catalogShownListing, loadCatalogCore, metadataRefreshExplanation, pageFailure, pageFailureExplanation, resolveEntries, type CatalogCore,
  type CatalogPageFailure, type CatalogPageState } from './app-catalog-paging';
import { renderText } from './core-text';
import { diagnostic } from './diagnostics';
import { ReplayLengthCache, ReplayLengthRequests, type ReplayLengthResult } from './app-collection-episodes';
import { AppEpisodesError } from './app-services';

type Entry = Omit<AppStream, 'id'>;
// One listing (Android's DiscoveryFrame): a tab's root, search results or a
// browsed parent's children, with the header that returns from it.
// `requested` is the next page being read as the user nears the end (#1179)
// and `pageFailure` why the last one failed: the shared core's paging.
// `groups`: a browsed parent's provider groups (#622) and the one listed.
interface Frame { query: AppCatalogQuery; heading?: string; backLabel?: string; entries: Entry[]; cursor?: string; truncated: boolean;
  failure?: { failure: AppCatalogFailure; retryAtMs?: number }; requested?: string; pageFailure?: CatalogPageFailure;
  groups?: { id: string; title: string }[]; group?: string }
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
  const value = document.createElement(tag); if (text !== undefined) value.textContent = text; if (className) value.className = className; return value;
};
const button = (title: string, run: () => void) => { const value = node('button', title); value.type = 'button'; value.onclick = run; return value; };

// The core's details line, as Android's entryDetails (StreamManagementScreen.kt):
// the intent, or a browsable row's action, then availability, a known
// scheduled start and a known length.
export const entryDetails = (core: Pick<CatalogCore, 'catalogEntryDetailsText'>, entry: Entry, actionLabel?: string) =>
  renderText(core.catalogEntryDetailsText({ intent: entry.resource.intent.toLowerCase() as CatalogEntryIntent, action: actionLabel || null,
    availability: entry.availability.toLowerCase() as StreamAvailability, scheduledStartEpochMs: entry.scheduledStartMs ?? null,
    durationSeconds: entry.durationSeconds ?? null }));
// The settings screens' English (#1317), once the catalog's core has loaded.
const say = (core: Pick<CatalogCore, 'settingsText'>, line: SettingsLine) => renderText(core.settingsText(line));
// Android's stream_plus, stream_check, stream_search and stream_remove drawables.
export const icon = (path: string, size = 24) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size)); svg.setAttribute('aria-hidden', 'true');
  shape.setAttribute('d', path); shape.setAttribute('fill', 'currentColor'); svg.append(shape); return svg;
};
const PLUS = 'M11,5H13V11H19V13H13V19H11V13H5V11H11Z', CHECK = 'M9,16.2L4.8,12L3.4,13.4L9,19L21,7L19.6,5.6Z';
const SEARCH = 'M9.5,3a6.5,6.5 0,1 0,3.97 11.65L19.82,21 21,19.82l-6.35,-6.35A6.5,6.5 0,0 0,9.5 3zM5,9.5a4.5,4.5 0,1 1,9 0,4.5 4.5,0 0,1 -9,0z';
export const CLOSE = 'M6.4,5L12,10.6L17.6,5L19,6.4L13.4,12L19,17.6L17.6,19L12,13.4L6.4,19L5,17.6L10.6,12L5,6.4Z';
export const REFRESH = 'M18,6L21,3V10H14L16.6,7.4A6,6 0,1 0,18 14H20A8,8 0,1 1,18 6Z', BACK = 'M20,11H7.83L13.42,5.41L12,4L4,12L12,20L13.42,18.59L7.83,13H20Z';
// Android's settings_info drawable, the tab's access icon (even-odd fill).
const INFO = 'M12,2A10,10 0,1 0,12 22A10,10 0,1 0,12 2ZM12,4A8,8 0,1 1,12 20A8,8 0,1 1,12 4ZM11,10H13V17H11ZM11,7H13V9H11Z';

const failureOf = (error: unknown) => error instanceof AppCatalogError ? { failure: error.failure, retryAtMs: error.retryAtMs } : { failure: 'TEMPORARY' as const };
// A catalog read's diagnostic line (#1206): its provider, read, outcome or
// failure, entries listed and duration; never the query, cursor or titles.
async function diagnosed<T>(provider: AppProvider, read: 'LIST' | 'PAGE' | 'REBUILD' | 'REFRESH', signal: AbortSignal,
  run: () => Promise<T>, count: (value: T) => number | undefined): Promise<T> {
  const began = Date.now();
  const line = (outcome: string, entries?: number) => diagnostic('catalog', [['provider', provider.service], ['read', read],
    ['outcome', outcome], ['count', entries], ['elapsedMs', Date.now() - began]]);
  try { const value = await run(); line('OK', count(value)); return value; }
  catch (error) { line(signal.aborted ? 'CANCELLED' : failureOf(error).failure); throw error; }
}
const emptyFrame = (query: AppCatalogQuery, heading?: string, backLabel?: string): Frame =>
  ({ query, heading, backLabel, entries: [], truncated: false });
const framePaging = (provider: AppProvider, frame: Frame) =>
  catalogPageState(provider, frame.entries, frame.cursor, frame.truncated, frame.requested, frame.pageFailure);
// The core's paging for a listing; its entries are discovery's.
const applyPaging = (frame: Frame, paging: CatalogPageState) => {
  frame.cursor = paging.nextCursor ?? undefined; frame.truncated = paging.truncated;
  frame.requested = paging.requested ?? undefined; frame.pageFailure = paging.failed ?? undefined;
};
// Keyboard focus keys for Find streams' controls, kept across a re-render.
const FOCUS_RETRY = 'discovery-retry';
const focusKey = <T extends HTMLElement>(control: T, key: string): T => { control.dataset.focus = key; return control; };

// Android's StreamManagementController for Find streams. Account-derived
// discovery is memory-only: leaving the instance, changing its routes or its
// account access erases results, continuations and drafts together.
export class AppStreamDiscovery {
  private provider?: AppProvider;
  private key = '';
  private frame?: Frame;
  // Android's parents: the listings a child list returns to, innermost last.
  private parents: Frame[] = [];
  // Android's roots: each tab's last listing, shown again when it is chosen.
  private readonly roots = new Map<string, Frame>();
  // The chosen tab; none while search results show.
  private tab?: string;
  private request?: AbortController;
  private serial = 0;
  private loading = false;
  private saving = false;
  private message = '';
  private failure?: { failure: AppCatalogFailure; retryAtMs?: number };
  private dismissed?: string;
  // A refresh a Retry repeats (Android's lastRefreshId).
  private lastRefresh?: { id: string; resource: AppResource };
  // A collection shown without access, browsed again once it has access.
  private blocked?: string;
  private search = '';
  // The shared core's paging rules, once loaded.
  private core?: CatalogCore;
  private coreFailed = false;
  // Listings whose continuation may be discarded (Android's
  // staleContinuations): another catalog call ran since their last page, so
  // their next page rebuilds them from their first page.
  private readonly stale = new WeakSet<Frame>();
  // Reports that the user nears the shown listing's end.
  private nearEnd?: IntersectionObserver;
  // Replay lengths (#672), as on the picker's Episodes: a browsed
  // collection's listed finished broadcasts show their real length when it
  // arrives in the background. Navigation and every other catalog call come
  // first; they end a running request, and its broadcasts are asked again
  // after them. Configured broadcasts without a saved real length (#713) are
  // asked after the shown listing, once per visit, and the lengths are saved
  // with their items; a listing reload does not ask them again.
  private lengths: ReplayLengthRequests;
  private configuredLengths: ReplayLengthRequests;
  private lengthsRun = 0;
  private lengthsActive?: AbortController;
  // Each visit's own requests; one left ignores their answers.
  private visit = 0;
  private lengthsWrite = false;
  private lengthsWriteAgain = false;
  private foreground = 0;
  constructor(private readonly accounts: AppAccounts,
    // Adds an entry, with a broadcast's real length when known.
    private readonly add: (provider: AppProvider, entry: Entry, replayLengthSeconds?: number) => Promise<boolean>,
    private readonly changed: () => void,
    // Saves a refreshed item's title, availability, start and length, and a
    // broadcast's real length when known.
    private readonly update: (provider: AppProvider, id: string, entry: Entry, replayLengthSeconds?: number) => Promise<boolean> = async () => false,
    // Saves real lengths of configured broadcasts lacking one, in the
    // background (Android's recordReplayLengths).
    private readonly record: (provider: AppProvider, lengths: { resource: AppResource; seconds: number }[]) => Promise<void> = async () => {},
    private readonly cache: ReplayLengthCache = ReplayLengthCache.session) {
    this.lengths = new ReplayLengthRequests(cache); this.configuredLengths = new ReplayLengthRequests(cache);
    loadCatalogCore().then(core => { this.core = core; }, () => { this.coreFailed = true; })
      .finally(() => { if (this.provider) this.changed(); });
  }
  leave() {
    this.stopLengths(); this.visit++;
    this.lengths = new ReplayLengthRequests(this.cache); this.configuredLengths = new ReplayLengthRequests(this.cache);
    this.nearEnd?.disconnect(); this.nearEnd = undefined;
    this.serial++; this.request?.abort(); this.request = undefined; this.provider = undefined; this.frame = undefined; this.parents = []; this.roots.clear();
    this.tab = undefined; this.loading = this.saving = false; this.search = this.message = ''; this.failure = this.blocked = this.lastRefresh = this.dismissed = undefined; this.key = '';
  }
  // Whether discovery or a stream write runs, when configured items wait as on Android.
  get pending() { return this.loading || this.saving; }
  private available(provider: AppProvider) { return this.accounts.canDiscover?.(provider) ?? this.accounts.observe(provider)?.connected === true; }
  // The instance's account access, which the browse list, search, children and refresh need.
  access(provider: AppProvider): AppCatalogAccess {
    return this.available(provider) ? 'AVAILABLE' : this.accounts.access?.(provider) ?? 'NOT_VERIFIED';
  }
  // The instance's catalog capabilities; without an accounts' catalog,
  // Twitch's live channels and Following with the shared core's labels
  // (#1382). Undefined until the labels load.
  capabilities(provider: AppProvider): AppCatalogCapabilities | undefined {
    if (this.accounts.catalog) return this.accounts.catalog(provider);
    return this.core && catalogCapabilities(this.core.twitchCatalogLabels(), 'live', id => id === 'following' ? undefined : false);
  }
  // Android's tabs: the browse list, then each collection, with its access.
  private tabs(provider: AppProvider) {
    const capabilities = this.capabilities(provider), account = this.access(provider);
    return capabilities ? [capabilities.browse, ...capabilities.collections].map(({ id, title, access }) => ({ id, title, access: access ?? account })) : [];
  }
  // Whether the instance's capabilities are still loading (a list's access
  // is being checked), as Android's null capabilities: every tab and search
  // wait, and each tab shows its icon as not verified.
  private checking(provider: AppProvider) { return !this.capabilities(provider) || this.tabs(provider).some(tab => tab.access === 'CHECKING'); }
  // Android's controller refuses a list it cannot access before any request,
  // as the shared core decides: a list the capabilities do not name (a
  // collection, search or a kind's child list) is unsupported.
  private refusal(provider: AppProvider, query: AppCatalogQuery): AppCatalogFailure | undefined {
    const capabilities = this.capabilities(provider);
    const access = 'collection' in query ? this.tabs(provider).find(tab => tab.id === query.collection)?.access
      : 'search' in query ? capabilities?.search ? this.access(provider) : undefined
      : capabilities?.children?.some(item => item.kind === query.parent.kind && item.intent === query.parent.intent) ? this.access(provider) : undefined;
    return catalogRefusal(this.core!, !!capabilities, access);
  }
  // Android's Find streams help: each list this instance cannot access and why.
  // Both wait for the shared core's English, which loads with the page.
  accessHelp(provider: AppProvider) {
    const core = this.core; if (!core || this.checking(provider)) return '';
    return this.tabs(provider).filter(tab => tab.access !== 'AVAILABLE').map(tab => `\n\n${tab.title}: ${catalogAccessExplanation(core, tab.access)}`).join('');
  }
  // Android's metadataRefreshExplanation, for the Configured streams help.
  refreshHelp(provider: AppProvider) { return this.core && metadataRefreshExplanation(this.core, this.access(provider)); }
  // A row's child listing (Browse videos ›), Android's childrenFor: the
  // capability for its kind and intent, when its access allows it.
  childrenOf(provider: AppProvider, resource: AppResource) {
    const children = this.capabilities(provider)?.children?.find(item => item.kind === resource.kind && item.intent === resource.intent);
    return children && this.access(provider) === 'AVAILABLE' ? children : undefined;
  }
  private fail(failure: AppCatalogFailure, retryAtMs?: number) { this.failure = { failure, retryAtMs }; if (this.frame) this.frame.failure = this.failure; }
  // A failure clears discovery or shows with the listing kept, as the core decides.
  private failed(failure: AppCatalogFailure, retryAtMs?: number, cursor?: string, paging?: CatalogPageState) {
    if (this.core && catalogFailureClears(this.core, failure, cursor, paging)) this.clear(failure, retryAtMs); else this.fail(failure, retryAtMs);
  }
  // Every catalog call may discard the continuations of the listings shown
  // and kept, as Android's adapters may; a listed page renews its own.
  private staleAll() {
    for (const frame of [this.frame, ...this.parents, ...this.roots.values()]) if (frame) this.stale.add(frame);
  }
  // A catalog call (Android's catalogCall): it may discard continuations,
  // and it ends a running length request first. The returned function ends
  // the call; replay lengths are then asked again.
  catalogCall(): () => void {
    this.staleAll(); this.foreground++; this.stopLengths();
    let ended = false;
    return () => { if (ended) return; ended = true; this.foreground--; this.fetchLengths(); };
  }
  // Ends a running length request early; its broadcasts can be asked again.
  private stopLengths() { this.lengthsRun++; this.lengthsActive?.abort(); this.lengthsActive = undefined; }
  // Browse episodes: a browsed collection's listing, like the picker's Episodes.
  private episodes(frame?: Frame) { return !!frame && 'parent' in frame.query && frame.query.parent.intent === 'COLLECTION'; }
  // A broadcast's real length already read this session, if any.
  knownReplayLength(provider: AppProvider, resource: AppResource) {
    return resource.intent === 'BROADCAST' ? this.cache.get(provider.service, resource) : undefined;
  }
  // One page of the shown episode listing's broadcasts at a time, once it
  // has loaded and no other catalog call is pending, then configured
  // broadcasts without a saved length. Known lengths apply at once.
  private fetchLengths() {
    const provider = this.provider, core = this.core, frame = this.frame, read = this.accounts.replayLengths;
    if (!provider || !core || this.foreground > 0 || this.loading) return;
    const listing = this.episodes(frame), service = provider.service;
    if (listing) {
      const shown = frame!.entries.map(entry => this.cache.withLength(service, entry));
      if (shown.some((entry, index) => entry !== frame!.entries[index])) { frame!.entries = shown; this.changed(); }
    }
    this.storeLengths();
    if (this.lengthsActive || !read) return;
    const listed = listing ? this.lengths.next(core, service, frame!.entries) : [];
    const owner = listed.length ? this.lengths : this.configuredLengths;
    const asked = owner === this.lengths ? listed :
      this.configuredLengths.next(core, service, provider.streams.filter(stream => stream.replayLengthSeconds === undefined));
    if (!asked.length) return;
    const run = ++this.lengthsRun, visit = this.visit, controller = this.lengthsActive = new AbortController();
    const current = () => this.visit === visit && this.lengthsRun === run;
    void read.call(this.accounts, provider, asked, controller.signal).then((lengths): ReplayLengthResult => ({ lengths }),
      (error): ReplayLengthResult => ({ failure: error instanceof AppEpisodesError ? error.failure : 'TEMPORARY' })).then(result => {
      if (this.lengthsActive === controller) this.lengthsActive = undefined;
      if (this.visit !== visit) return;
      const completed = current(), next = owner.finished(core, service, asked, result, completed);
      if (result && 'lengths' in result && this.episodes(this.frame)) {
        const shown = this.frame!.entries.map(entry => this.cache.withLength(service, entry));
        if (shown.some((entry, index) => entry !== this.frame!.entries[index])) { this.frame!.entries = shown; this.changed(); }
      }
      if (next || !completed) this.fetchLengths(); else if (result && 'lengths' in result) this.storeLengths();
    });
  }
  // Saves known real lengths of configured broadcasts that lack one, in the
  // background and without the saving state; one write at a time.
  private storeLengths() {
    const provider = this.provider; if (!provider) return;
    const known = provider.streams.filter(stream => stream.replayLengthSeconds === undefined).flatMap(stream => {
      const seconds = this.cache.get(provider.service, stream.resource);
      return seconds === undefined ? [] : [{ resource: structuredClone(stream.resource), seconds }];
    });
    if (!known.length) return;
    if (this.lengthsWrite) { this.lengthsWriteAgain = true; return; }
    this.lengthsWrite = true;
    void this.record(provider, known).catch(() => {}).finally(() => {
      this.lengthsWrite = false;
      const again = this.lengthsWriteAgain; this.lengthsWriteAgain = false;
      if (again) this.storeLengths();
    });
  }
  // Android's clearDiscovery: lost access erases every listing and Back step.
  private clear(failure: AppCatalogFailure, retryAtMs?: number) {
    this.parents = []; this.roots.clear(); this.lastRefresh = undefined;
    this.frame = emptyFrame(this.tab !== undefined ? { collection: this.tab } : this.frame?.query ?? { collection: '' });
    this.fail(failure, retryAtMs);
  }
  // Ends the running request; a next page being read is no longer requested.
  private cancel() { this.serial++; this.request?.abort(); this.request = undefined; this.loading = false; if (this.frame) this.frame.requested = undefined; }
  private async load(query: AppCatalogQuery, frame: Frame) {
    const provider = this.provider, core = this.core;
    if (!provider || !core || !this.accounts.browse || this.saving) return;
    this.cancel(); const request = this.request = new AbortController(), serial = this.serial;
    this.frame = frame; this.message = ''; this.failure = this.blocked = undefined; this.lastRefresh = undefined;
    frame.entries = []; frame.cursor = undefined; frame.truncated = false; frame.requested = frame.pageFailure = undefined;
    frame.failure = undefined;
    const refusal = this.refusal(provider, query);
    if (refusal) {
      this.request = undefined; this.failed(refusal);
      if ('collection' in query) this.blocked = query.collection;
      this.changed(); return;
    }
    this.loading = true; this.lengths.reset(); this.changed();
    const ended = this.catalogCall();
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(core.playbackLimits().catalogRequestMs)]);
      const page: AppCatalogPage = await diagnosed(provider, 'LIST', request.signal, () => this.accounts.browse!(provider, query, undefined, signal), page => page.entries.length);
      if (request.signal.aborted || serial !== this.serial || this.provider?.id !== provider.id) return;
      const [paging, outcome] = catalogPage(core, null, catalogPageEvent(provider, undefined, page.entries, page.cursor));
      if (outcome.kind !== 'listed') throw Error('Unexpected first page');
      frame.entries = resolveEntries(outcome.entries, [], page.entries); applyPaging(frame, paging); this.stale.delete(frame);
      if ('parent' in query) { frame.groups = page.groups ?? []; frame.group = page.group; }
    } catch (error) {
      if (request.signal.aborted || serial !== this.serial) return;
      const { failure, retryAtMs } = failureOf(error);
      this.failed(failure, retryAtMs);
    }
    finally { if (serial === this.serial) { this.loading = false; this.request = undefined; this.changed(); } ended(); }
  }
  // The next page failed, directly or while its listing was rebuilt
  // (`paging`): the core keeps the shown entries and waits for a retry,
  // unless the failure clears discovery.
  private pageFailed(frame: Frame, failure: AppCatalogFailure, retryAtMs: number | undefined, cursor: string | undefined, paging?: CatalogPageState) {
    const provider = this.provider, core = this.core; if (!provider || !core) return;
    const [applied, outcome] = catalogPage(core, paging ?? framePaging(provider, frame), { kind: 'failed', failure: pageFailure(failure), cursor: cursor ?? null });
    if (outcome.kind === 'cleared') this.clear(failure, retryAtMs); else { applyPaging(frame, applied); this.fail(failure, retryAtMs); }
  }
  // The next page of the shown listing. Its rows stay usable meanwhile;
  // another listing or action cancels it.
  private async page(frame: Frame, cursor: string, requested: CatalogPageState) {
    const provider = this.provider, core = this.core;
    if (!provider || !core || !this.accounts.browse) return;
    this.cancel(); const request = this.request = new AbortController(), serial = this.serial;
    applyPaging(frame, requested);
    const refusal = this.refusal(provider, frame.query);
    if (refusal) {
      this.request = undefined; this.pageFailed(frame, refusal, undefined, cursor);
      if ('collection' in frame.query) this.blocked = frame.query.collection;
      this.changed(); return;
    }
    this.changed();
    const ended = this.catalogCall();
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(core.playbackLimits().catalogRequestMs)]);
      const page: AppCatalogPage = await diagnosed(provider, 'PAGE', request.signal, () => this.accounts.browse!(provider, frame.query, cursor, signal), page => page.entries.length);
      if (request.signal.aborted || serial !== this.serial || this.provider?.id !== provider.id) return;
      const [paging, outcome] = catalogPage(core, framePaging(provider, frame), catalogPageEvent(provider, cursor, page.entries, page.cursor));
      applyPaging(frame, paging);
      // The provider repeated the continuation it was sent: the core failed the page as temporary.
      if (outcome.kind !== 'listed') this.fail('TEMPORARY');
      else { frame.entries = resolveEntries(outcome.entries, frame.entries, page.entries); this.stale.delete(frame); }
    } catch (error) {
      if (request.signal.aborted || serial !== this.serial) return;
      const { failure, retryAtMs } = failureOf(error);
      this.pageFailed(frame, failure, retryAtMs, cursor);
    }
    finally { if (serial === this.serial) { this.request = undefined; this.changed(); } ended(); }
  }
  // The next page of a listing whose continuation may be discarded: the
  // shown rows stay while the core rebuilds the listing from its first page.
  private async rebuild(frame: Frame, requested: CatalogPageState) {
    const provider = this.provider, core = this.core;
    if (!provider || !core || !this.accounts.browse) return;
    this.cancel(); const request = this.request = new AbortController(), serial = this.serial;
    applyPaging(frame, requested);
    let paging = requested, cursor: string | undefined, rebuilt: Entry[] = [];
    this.changed();
    const ended = this.catalogCall();
    try {
      for (;;) {
        const refusal = this.refusal(provider, frame.query);
        if (refusal) {
          this.pageFailed(frame, refusal, undefined, cursor, paging);
          if ('collection' in frame.query) this.blocked = frame.query.collection;
          return;
        }
        this.staleAll();
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(core.playbackLimits().catalogRequestMs)]);
        const page: AppCatalogPage = await diagnosed(provider, 'REBUILD', request.signal, () => this.accounts.browse!(provider, frame.query, cursor, signal), page => page.entries.length);
        if (request.signal.aborted || serial !== this.serial || this.provider?.id !== provider.id) return;
        const [applied, outcome] = catalogPage(core, paging, catalogPageEvent(provider, cursor, page.entries, page.cursor, true));
        paging = applied;
        if (outcome.kind === 'rebuildNext') { rebuilt = resolveEntries(outcome.entries, rebuilt, page.entries); cursor = outcome.cursor; continue; }
        applyPaging(frame, applied);
        // A repeated continuation or the page limit: the core failed the page as temporary.
        if (outcome.kind !== 'listed') { this.fail('TEMPORARY'); return; }
        frame.entries = resolveEntries(outcome.entries, rebuilt, page.entries); this.stale.delete(frame); return;
      }
    } catch (error) {
      if (request.signal.aborted || serial !== this.serial) return;
      const { failure, retryAtMs } = failureOf(error);
      this.pageFailed(frame, failure, retryAtMs, cursor, paging);
    }
    finally { if (serial === this.serial) { this.request = undefined; this.changed(); } ended(); }
  }
  // The user nears the end of the listing, or retries its failed next page
  // (#1179): the shared core decides whether to read the next page now, a
  // rebuild once the continuation may be discarded.
  private nextPage(frame: Frame, kind: 'nearEnd' | 'retryPage') {
    const provider = this.provider, core = this.core;
    if (!provider || !core || frame !== this.frame || this.loading || this.saving) return;
    if (kind === 'retryPage' && this.retryWait() > 0) return;
    const [paging, outcome] = catalogPage(core, framePaging(provider, frame), { kind });
    if (outcome.kind !== 'request') return;
    // A retry replaces the failure it shows.
    if (kind === 'retryPage') this.failure = frame.failure = undefined;
    if (this.stale.has(frame)) void this.rebuild(frame, paging); else void this.page(frame, outcome.cursor, paging);
  }
  // The shown listing, as the core's navigation reads it.
  private shownListing(core: CatalogCore) {
    const query = this.frame?.query ?? { collection: this.tab ?? '' };
    return catalogShownListing(core, this.tab, query, this.loading, !!this.frame?.entries.length, this.parents[0]?.query);
  }
  // Keeps the shown tab's root listing as the core decided: the first Back
  // step under a child list, otherwise the shown listing.
  private keepRoot(kept: boolean, evicted: readonly string[]) {
    const root = this.parents[0] ?? this.frame;
    if (kept && this.tab !== undefined && root) { this.roots.delete(this.tab); this.roots.set(this.tab, root); }
    for (const tab of evicted) this.roots.delete(tab);
  }
  // Android's selectTab: the current tab again reloads it; another shows its
  // kept results, or reads them the first time.
  private select(id: string) {
    const core = this.core;
    if (this.saving || !core) return;
    const outcome = catalogNavigation(core, this.parents.length, this.roots.keys(), { kind: 'selectTab', tab: id, shown: this.shownListing(core) });
    if (outcome.kind === 'reload') { const query = this.frame?.query ?? { collection: id }; void this.load(query, emptyFrame(query)); return; }
    if (outcome.kind !== 'restore' && outcome.kind !== 'load') throw Error('Unexpected tab selection');
    this.keepRoot(outcome.kept, outcome.evicted); this.cancel(); this.parents = []; this.lastRefresh = undefined;
    const cached = outcome.kind === 'restore' ? this.roots.get(id) : undefined; this.tab = id;
    if (cached) { this.frame = cached; this.failure = cached.failure; this.message = ''; this.blocked = undefined; this.changed(); }
    else void this.load({ collection: id }, emptyFrame({ collection: id }));
  }
  // Android's search: the shared core trims and checks the text.
  private searchFor(text: string) {
    const core = this.core;
    if (this.saving || this.loading || !core) return;
    this.lastRefresh = undefined;
    const input = core.catalogSearchInput(text);
    if (input.kind !== 'search') { this.fail('INVALID_INPUT'); this.changed(); return; }
    const query = input.text;
    const outcome = catalogNavigation(core, this.parents.length, this.roots.keys(), { kind: 'leave', shown: this.shownListing(core) });
    if (outcome.kind !== 'left') throw Error('Unexpected search');
    this.search = query; this.keepRoot(outcome.kept, outcome.evicted); this.cancel(); this.parents = []; this.tab = undefined;
    void this.load({ search: query }, emptyFrame({ search: query }, say(core, { kind: 'searchResults' })));
  }
  // Android's children: the shown listing becomes a Back step with its label.
  children(resource: AppResource, title: string) {
    const provider = this.provider, frame = this.frame, core = this.core, children = provider && this.childrenOf(provider, resource);
    if (!provider || !frame || !core || !children || this.loading || this.saving) return;
    if (catalogNavigation(core, this.parents.length, this.roots.keys(), { kind: 'openChildren' }).kind === 'tooDeep') {
      this.fail('INVALID_INPUT'); this.changed(); return;
    }
    const place = 'parent' in frame.query ? frame.heading : this.tabs(provider).find(tab => tab.id === (frame.query as { collection: string }).collection)?.title;
    const label = say(core, core.catalogBackLine(catalogListingKind(core, frame.query), place ?? null));
    this.parents.push(frame); this.lastRefresh = undefined;
    void this.load({ parent: resource }, emptyFrame({ parent: resource }, renderText(core.catalogChildHeadingText(children.heading, title)), label));
  }
  // Lists another of the browsed parent's provider groups (#622). Like a
  // Find streams tab it replaces this listing without adding a Back step;
  // the parent's groups stay with the requested one selected.
  private childGroup(id: string) {
    const frame = this.frame;
    if (!frame || !('parent' in frame.query) || this.saving || id === frame.group || !frame.groups?.some(group => group.id === id)) return;
    const query = { parent: frame.query.parent, group: id };
    void this.load(query, { ...emptyFrame(query, frame.heading, frame.backLabel), groups: frame.groups, group: id });
  }
  // Back from a child list, as Android's Back does first. False when none is shown.
  back(): boolean {
    const frame = this.parents.pop(); if (!frame) return false;
    this.cancel(); this.frame = frame; this.failure = frame.failure; this.message = ''; this.lastRefresh = undefined; this.changed();
    this.fetchLengths(); return true;
  }
  // A configured stream's title, availability, start and length (Android's
  // refresh): the listing is cleared while it runs; a failure offers Retry.
  refresh(provider: AppProvider, stream: AppStream) {
    const core = this.core;
    if (this.provider?.id !== provider.id || this.loading || this.saving || this.retryWait() > 0 || !this.accounts.refresh || !core) return;
    const refusal = catalogRefusal(core, true, this.access(provider));
    if (refusal) { this.lastRefresh = undefined; this.fail(refusal); this.changed(); return; }
    this.cancel(); const request = this.request = new AbortController(), serial = this.serial;
    this.parents = []; this.roots.clear(); this.message = ''; this.failure = undefined;
    this.frame = emptyFrame(this.tab !== undefined ? { collection: this.tab } : this.frame?.query ?? { collection: '' });
    const target = { id: stream.id, resource: structuredClone(stream.resource) }; this.lastRefresh = target;
    this.loading = true; const ended = this.catalogCall(); this.changed();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(core.playbackLimits().catalogRequestMs)]);
    void diagnosed(provider, 'REFRESH', request.signal, () => this.accounts.refresh!(provider, target.resource, signal), () => undefined).then(async entry => {
      if (request.signal.aborted || serial !== this.serial) return;
      if (!samePublicResource(entry.resource, target.resource)) throw Error('Resource changed');
      this.loading = false; this.saving = true; this.changed();
      // A missing real length is asked again after the refresh.
      this.configuredLengths.retry(provider.service, entry.resource);
      if (!await this.update(provider, target.id, entry, this.knownReplayLength(provider, entry.resource))) throw Error('Refresh not saved');
      if (serial === this.serial) this.lastRefresh = undefined;
    }).catch(error => {
      if (request.signal.aborted || serial !== this.serial) return;
      const { failure, retryAtMs } = failureOf(error);
      // Lost access clears discovery and drops the refresh, as Android's
      // clearDiscovery drops lastRefreshId: Retry then reloads the listing.
      this.lastRefresh = target; this.failed(failure, retryAtMs);
    }).finally(() => { if (serial === this.serial) { this.loading = this.saving = false; this.request = undefined; this.changed(); } ended(); });
  }
  // A configured-stream write that failed (Android's mutate message).
  saveFailed() { this.message = BEFORE_CORE.streamsSaveFailed; this.dismissed = undefined; this.changed(); }
  private save(entry: Entry) {
    const provider = this.provider;
    if (!provider || this.loading || this.saving) return;
    // Entries are added as listed, as on Android.
    const serial = this.serial; this.saving = true; this.message = ''; this.failure = undefined; this.changed();
    void this.add(provider, structuredClone(entry), this.knownReplayLength(provider, entry.resource))
      .then(saved => { if (!saved && serial === this.serial) this.message = BEFORE_CORE.streamsSaveFailed; },
        () => { if (serial === this.serial) this.message = BEFORE_CORE.streamsSaveFailed; })
      // An added broadcast may still need its real length.
      .finally(() => { if (serial === this.serial) { this.saving = false; this.changed(); this.fetchLengths(); } });
  }
  private retryWait() { const at = this.failure?.retryAtMs; return at === undefined ? 0 : at - Date.now(); }
  // Android's retry, in the shared core's order: the refresh a failure
  // interrupted, unless lost access cleared it; the capabilities when they
  // are unknown; a failed next page; the next page of a listing whose
  // continuation may be discarded, by rebuilding; otherwise the listing shown.
  // Configured streams are always read here, and lookups are Add link's.
  private retry() {
    const provider = this.provider, core = this.core, frame = this.frame, refresh = this.lastRefresh;
    if (!provider || !core) return;
    const action = core.catalogRetryAction({ busy: this.loading || this.saving, waiting: this.retryWait() > 0, streamsRead: true,
      streamsUnreadable: false, refreshFailed: !!refresh, capabilitiesKnown: !!this.capabilities(provider), lookupFailed: false,
      pageFailed: !!frame?.pageFailure, continuationStale: !!frame && !!frame.cursor && this.stale.has(frame) });
    if (action == null) return;
    if (action === 'refresh') {
      const stream = provider.streams.find(item => item.id === refresh!.id && samePublicResource(item.resource, refresh!.resource));
      // As Android's refresh, a stream no longer configured is refused.
      if (stream) this.refresh(provider, stream); else { this.lastRefresh = undefined; this.fail('INVALID_INPUT'); this.changed(); }
      return;
    }
    if (!frame) return;
    if ('collection' in frame.query) this.blocked = undefined;
    if (action === 'retryPage') this.nextPage(frame, 'retryPage');
    else if (action === 'nextPage') this.nextPage(frame, 'nearEnd');
    else {
      // Android's load reads the capabilities again.
      if (action === 'load') this.accounts.readCatalog?.(provider);
      void this.load(frame.query, frame);
    }
  }
  // The failure the shown listing's next page shows in place, with its retry time.
  private shownPageFailure() {
    const page = this.frame?.pageFailure, failure = this.failure;
    return page && failure && pageFailure(failure.failure) === page ? failure : undefined;
  }
  // The text the snackbar shows (Android's feedback), and whether Retry catalog
  // applies. A failed next page and the end of a listing show in place (#1179).
  private feedback() {
    const failure = this.shownPageFailure() ? undefined : this.failure;
    const text = this.message || (failure && this.core ? catalogFailureExplanation(this.core, failure.failure, failure.retryAtMs) : '');
    // Android's retry (the shared core's): offered beside any notice.
    const retry = !!this.core && this.core.catalogRetryLine(false, failure ? pageFailure(failure.failure) : null, !!this.provider && !!this.capabilities(this.provider)) != null;
    return { text, retry };
  }
  // Keeps keyboard focus on the same Find streams control after a re-render;
  // after a retry, on the last row.
  restoreFocus(container: HTMLElement, key: string) {
    const target = container.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`) ??
      (key === FOCUS_RETRY ? [...container.querySelectorAll<HTMLButtonElement>('.catalog-row button:not(:disabled)')].at(-1) : null);
    target?.focus({ preventScroll: true });
  }
  // The end of the listing (#1179), as the shared core decides: a failed next
  // page with its retry, or the end of a complete or truncated listing. The
  // next page is read once the user nears the end: one of the last entries,
  // or the end itself, is on screen, by scrolling or keyboard focus.
  private renderEnd(container: HTMLElement, provider: AppProvider, frame: Frame) {
    const core = this.core!, tail = core.catalogPageTail(framePaging(provider, frame));
    if (tail.kind === 'failed') {
      const end = node('div', undefined, 'discovery-end'), shown = this.shownPageFailure();
      const status = node('p', pageFailureExplanation(core, tail.failure, shown?.retryAtMs)); status.setAttribute('role', 'status'); end.append(status);
      if (tail.retry) {
        const again = focusKey(button(say(core, { kind: 'retryCatalog' }), () => this.nextPage(frame, 'retryPage')), FOCUS_RETRY), wait = this.retryWait();
        again.className = 'text-button'; again.disabled = this.loading || this.saving || wait > 0;
        if (wait > 0) setTimeout(this.changed, Math.min(wait, core.catalogLimits().retryTickMs));
        end.append(again);
      }
      container.append(end);
    } else if (tail.kind === 'ended') container.append(node('p', renderText(core.catalogPageEndText(tail.end)), 'discovery-end'));
    if (tail.kind !== 'more' || typeof IntersectionObserver === 'undefined') return;
    const rows = container.querySelectorAll('.catalog-row'), count = core.catalogLimits().nearEndEntries;
    const target = rows[Math.max(0, rows.length - count)] ?? container.lastElementChild;
    if (!target) return;
    const observer = this.nearEnd = new IntersectionObserver(entries => {
      if (observer === this.nearEnd && entries.some(entry => entry.isIntersecting)) this.nextPage(frame, 'nearEnd');
    });
    // The listing is attached to the page once rendering returns.
    queueMicrotask(() => { if (observer === this.nearEnd) observer.observe(target); });
  }
  render(container: HTMLElement, provider: AppProvider) {
    this.nearEnd?.disconnect(); this.nearEnd = undefined;
    const tabs = this.tabs(provider), key = JSON.stringify([provider.id, provider.routes, this.access(provider)]);
    if (this.key !== key) { this.leave(); this.key = key; this.accounts.readCatalog?.(provider); }
    this.provider = structuredClone(provider);
    // The shared core's paging rules and labels load with the page; reading
    // waits for them.
    const capabilities = this.capabilities(provider);
    if (!this.core || !capabilities) {
      if (this.coreFailed) { const status = node('p', BEFORE_CORE.catalogUnloaded); status.setAttribute('role', 'status'); container.append(status); }
      else { const bar = node('div', undefined, 'discovery-progress'); bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', BEFORE_CORE.readingStreams); container.append(bar); }
      return;
    }
    const core = this.core;
    // Results from a collection that lost its access are erased; it is read
    // again once access returns.
    const shown = this.frame && !this.parents.length && 'collection' in this.frame.query ? tabs.find(tab => tab.id === (this.frame!.query as { collection: string }).collection)?.access : undefined;
    if (this.frame && shown !== undefined && shown !== 'AVAILABLE' && this.blocked === undefined) {
      this.cancel(); const collection = (this.frame.query as { collection: string }).collection;
      const refusal = catalogRefusal(core, true, shown)!;
      if (catalogFailureClears(core, refusal)) this.clear(refusal); else { this.frame.entries = []; this.frame.cursor = undefined; this.fail(refusal); }
      this.blocked = collection;
    } else if (this.frame && shown === 'AVAILABLE' && this.blocked !== undefined && !this.loading && !this.saving) {
      const query = this.frame.query; this.blocked = undefined; queueMicrotask(() => { void this.load(query, emptyFrame(query)); });
    }
    if (!this.frame && !this.loading) {
      this.tab = capabilities.initial; const query = { collection: capabilities.initial };
      this.frame = emptyFrame(query); queueMicrotask(() => { if (this.provider?.id === provider.id && this.frame?.entries.length === 0 && !this.loading) void this.load(query, this.frame); });
    }
    const controls = node('div', undefined, 'discovery-controls'), checking = this.checking(provider);
    const tabList = node('div'); tabList.setAttribute('role', 'tablist'); tabList.setAttribute('aria-label', say(core, { kind: 'streamCollections' }));
    for (const { id, title, access } of tabs) {
      const tab = button(title, () => this.select(id)); tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(id === this.tab));
      tab.disabled = this.saving || checking;
      // Android's tab keeps a slot for its access icon, shown unless the list
      // is available, and explains its access.
      const shownAccess = checking ? 'NOT_VERIFIED' : access;
      tab.setAttribute('aria-description', catalogAccessExplanation(this.core, shownAccess));
      const mark = icon(INFO, 16); mark.classList.add('tab-access'); mark.firstElementChild!.setAttribute('fill-rule', 'evenodd'); mark.style.opacity = shownAccess === 'AVAILABLE' ? '0' : '1';
      const label = node('span', title); tab.textContent = ''; tab.append(label, mark);
      tabList.append(tab);
    }
    controls.append(tabList);
    if (capabilities.search) {
      // Android's search field submits with its trailing icon or the keyboard's Search.
      const mutable = !this.saving && !this.loading && !checking;
      const field = node('div', undefined, 'search-field'), input = node('input'); input.type = 'search'; input.maxLength = core.catalogLimits().searchUnits; input.value = this.search;
      input.disabled = !mutable; input.setAttribute('enterkeyhint', 'search'); input.setAttribute('aria-label', say(core, { kind: 'searchStreams' }));
      const submit = button('', () => this.searchFor(input.value)); submit.className = 'icon-button'; submit.setAttribute('aria-label', say(core, { kind: 'searchStreams' }));
      // Search waits for text other than white space, as the core trims it.
      const blank = (text: string) => core.catalogSearchInput(text).kind === 'blank';
      submit.append(icon(SEARCH)); submit.disabled = !mutable || blank(this.search);
      input.oninput = () => { this.search = input.value; submit.disabled = !mutable || blank(input.value); };
      input.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); if (!submit.disabled) submit.click(); } };
      const box = node('span', undefined, 'search-box'); box.append(input, submit);
      const label = node('span', say(core, { kind: 'searchStreams' })); label.setAttribute('aria-hidden', 'true'); field.append(label, box); controls.append(field);
    }
    container.append(controls);
    const frame = this.frame;
    if (frame?.backLabel) {
      // Android's page header for a child list: Back, then its heading.
      const header = node('div', undefined, 'discovery-header'), back = button('', () => { this.back(); }); back.append(icon(BACK));
      back.className = 'icon-button'; back.setAttribute('aria-label', frame.backLabel);
      header.append(back, node('h3', frame.heading ?? say(core, { kind: 'findStreams' }))); container.append(header);
    } else if (frame?.heading) container.append(node('h3', frame.heading));
    // A parent's provider groups (#622) use the Find streams tab style.
    if (frame && 'parent' in frame.query && frame.groups?.length) {
      const box = node('div', undefined, 'discovery-controls child-groups'), list = node('div'); list.setAttribute('role', 'tablist');
      for (const group of frame.groups) {
        const tab = button(group.title, () => this.childGroup(group.id)); tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(group.id === frame.group)); tab.disabled = this.saving; list.append(tab);
      }
      box.append(list); container.append(box);
    }
    if (frame && !frame.entries.length && !this.loading && !this.failure) container.append(node('p', renderText(this.core.catalogNoticeText('noItems'))));
    for (const entry of frame?.entries ?? []) {
      // Android's catalog row: the title and details browse its children, with
      // the action beside the details, a primary Add icon and a divider below.
      const row = node('div', undefined, 'settings-row catalog-row'), children = this.childrenOf(provider, entry.resource);
      const identity = `${entry.resource.kind}|${entry.resource.identity}|${entry.resource.intent}`;
      const copy = children ? node('button', undefined, 'row-copy') : node('div', undefined, 'row-copy');
      const details = node('span', undefined, 'row-details'); details.append(node('small', entryDetails(this.core, entry)));
      copy.append(node('strong', entry.title), details);
      if (children && copy instanceof HTMLButtonElement) {
        copy.type = 'button'; copy.setAttribute('aria-label', say(core, { kind: 'browse', title: entry.title })); copy.setAttribute('aria-description', children.label);
        focusKey(copy, 'discovery-browse:' + identity);
        copy.onclick = () => this.children(entry.resource, entry.title);
        copy.disabled = this.loading || this.saving;
        const action = node('small', children.label + ' ›', 'row-action'); action.setAttribute('aria-hidden', 'true'); details.append(action);
      }
      const already = provider.streams.some(stream => samePublicResource(stream.resource, entry.resource));
      const add = focusKey(button('', () => this.save(entry)), 'discovery-add:' + identity); add.className = 'icon-button'; add.append(icon(already ? CHECK : PLUS));
      add.setAttribute('aria-label', say(core, { kind: 'addStream', title: entry.title }));
      add.setAttribute('aria-description', say(core, { kind: already ? 'alreadyAdded' : 'notAdded' }));
      add.disabled = already || provider.streams.length >= appLimits().streams || this.loading || this.saving;
      row.append(copy, add); container.append(row);
    }
    if (frame) this.renderEnd(container, provider, frame);
    // Android's top progress bar and bottom snackbar overlay the page.
    if (this.loading || this.saving || frame?.requested !== undefined) {
      const bar = node('div', undefined, 'discovery-progress'); bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', say(core, { kind: this.saving ? 'savingConfiguredStreams' : 'readingStreams' })); container.append(bar);
    }
    const { text, retry } = this.feedback();
    if (!text) this.dismissed = undefined;
    if (text && this.dismissed !== text) {
      const bar = node('div', undefined, 'snackbar'), status = node('p', text); status.setAttribute('role', 'status'); bar.append(status);
      const actions = node('div', undefined, 'snackbar-actions');
      if (retry) {
        const again = button(say(core, { kind: 'retryCatalog' }), () => this.retry()), wait = this.retryWait();
        again.className = 'text-button'; again.disabled = this.loading || this.saving || wait > 0;
        if (wait > 0) setTimeout(this.changed, Math.min(wait, core.catalogLimits().retryTickMs));
        actions.append(again);
      }
      const dismiss = button('', () => { this.dismissed = text; this.changed(); }); dismiss.className = 'icon-button';
      dismiss.setAttribute('aria-label', say(core, { kind: 'dismissStreamNotice' })); dismiss.append(icon(CLOSE)); actions.append(dismiss);
      bar.append(actions); container.append(bar);
    }
  }
}
