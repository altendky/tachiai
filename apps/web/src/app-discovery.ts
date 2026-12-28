import { appLimits, type AppProvider, type AppResource, type AppStream, type ProviderReads } from './app-config';
import { localPublicLink, samePublicResource } from './app-public-links';
import { BEFORE_CORE } from './core-text';
import type { CatalogAccess as CoreAccess, CatalogEntryIntent, CatalogResourceKey, FindStreamsAnswer, FindStreamsCapabilities, FindStreamsEffect,
  FindStreamsEntry, FindStreamsEvent, FindStreamsField, FindStreamsLink, FindStreamsListing, FindStreamsQuery, FindStreamsState, FindStreamsStream, FindStreamsUpdate,
  SettingsLine, StreamAvailability } from '../../../build/core/web/tachiai_core_web.js';
import { AppCatalogError, AppEpisodesError, type AppAccounts, type AppCatalogAccess, type AppCatalogCapabilities,
  type AppCatalogEntry, type AppCatalogPage, type AppCatalogQuery } from './app-services';
import { catalogAccessExplanation, catalogCapabilities, loadCatalogCore, metadataRefreshExplanation, pageFailure,
  pageFailureExplanation, type CatalogCore, type CatalogPageState } from './app-catalog-paging';
import { renderText } from './core-text';
import { diagnostic } from './diagnostics';
import { ReplayLengthCache } from './app-collection-episodes';
import { forStream, type ProviderTextSource, type ProviderTextTranslation } from './app-provider-text';
import { listedReads, refreshedReads, replayLengthReads } from './app-provider-data';

type Entry = AppCatalogEntry;
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
  const value = document.createElement(tag); if (text !== undefined) value.textContent = text; if (className) value.className = className; return value;
};
const button = (title: string, run: () => void) => { const value = node('button', title); value.type = 'button'; value.onclick = run; return value; };

// The core's details line, as Android's entryDetails (StreamManagementScreen.kt):
// the intent, or a browsable row's action, then availability, a known
// scheduled start, a listed broadcast's times and a known length.
export const entryDetails = (core: Pick<CatalogCore, 'catalogEntryDetailsText'>, entry: Entry, actionLabel?: string) =>
  renderText(core.catalogEntryDetailsText({ intent: entry.resource.intent.toLowerCase() as CatalogEntryIntent, action: actionLabel || null,
    availability: entry.availability.toLowerCase() as StreamAvailability, scheduledStartEpochMs: entry.scheduledStartMs ?? null,
    durationSeconds: entry.durationSeconds ?? null, broadcastTimes: entry.broadcastTimes ?? null, nowEpochMs: Date.now() }));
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
// Keyboard focus keys for Find streams' controls, kept across a re-render.
const FOCUS_RETRY = 'discovery-retry';
const focusKey = <T extends HTMLElement>(control: T, key: string): T => { control.dataset.focus = key; return control; };

// The session's browse list tab; the web lists it under its own collection ID.
const ALL_TAB = '@all';
// The session's records and the web's, both ways (#1555). An entry's key is
// its provider service with its resource's kind, identity and intent.
const coreKey = (service: string, resource: AppResource): CatalogResourceKey =>
  ({ provider: service, kind: resource.kind, identity: resource.identity, intent: resource.intent });
const appResource = (key: CatalogResourceKey): AppResource => ({ kind: key.kind, identity: key.identity, intent: key.intent as AppResource['intent'] });
const coreEntry = (service: string, entry: Entry): FindStreamsEntry => ({ key: coreKey(service, entry.resource), title: entry.title,
  availability: entry.availability.toLowerCase() as StreamAvailability, scheduledStartMs: entry.scheduledStartMs ?? null,
  durationSeconds: entry.durationSeconds ?? null, broadcastTimes: entry.broadcastTimes ?? null });
const appEntry = (entry: FindStreamsEntry): Entry => ({ title: entry.title, resource: appResource(entry.key),
  availability: entry.availability.toUpperCase() as Entry['availability'],
  ...(entry.scheduledStartMs === null ? {} : { scheduledStartMs: entry.scheduledStartMs }),
  ...(entry.durationSeconds === null ? {} : { durationSeconds: entry.durationSeconds }),
  ...(entry.broadcastTimes === null ? {} : { broadcastTimes: entry.broadcastTimes }) });
const coreStreams = (provider: AppProvider, streams: readonly AppStream[]): FindStreamsStream[] => streams.map(stream => ({ id: stream.id,
  instance: provider.id, entry: coreEntry(provider.service, stream), replayLengthSeconds: stream.replayLengthSeconds ?? null }));
const coreAccess = (access: Exclude<AppCatalogAccess, 'CHECKING'>) =>
  access.toLowerCase().replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as CoreAccess;
const appAccess = (access: CoreAccess) => access.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AppCatalogAccess;
const coreFailure = (error: unknown): FindStreamsAnswer => {
  const { failure, retryAtMs } = failureOf(error);
  return { kind: 'failed', failure: pageFailure(failure), retryAtMs: retryAtMs ?? null };
};
// A listing's paging, as the core reads its end.
const paging = (listing: FindStreamsListing): CatalogPageState => ({ keys: listing.entries.map(entry => entry.key), nextCursor: listing.nextCursor,
  truncated: listing.truncated, rebuild: null, requested: listing.requested, failed: listing.pageFailure });

// A configured-stream write the session asked for, with a broadcast's real
// length when it is known.
export type AppDiscoveryWrite = { kind: 'add'; entry: Entry; replayLengthSeconds?: number }
  | { kind: 'refresh'; id: string; entry: Entry; unread: FindStreamsField[]; replayLengthSeconds?: number }
  | { kind: 'remove'; id: string } | { kind: 'move'; id: string; delta: number } | { kind: 'reorder'; ids: string[] };

// Find streams for one provider instance: the shared core's session (#1555),
// as Android's StreamManagementController uses it, decides every listing,
// Back step, kept tab, rebuild, retry, replay-length request, link dialog
// step and which actions wait; this reads and writes for it and renders it.
// Every provider read also goes through the provider-data store (#1995).
// Account-derived discovery is memory-only: leaving the instance, changing
// its routes or its account access erases results, continuations and drafts
// together. Without accounts only Add link and the configured streams'
// writes use it.
export class AppStreamDiscovery {
  // Each session counts its privacy revisions and listing contexts above every earlier one's.
  private static revisions = 0;
  // Each instance's writes still saving, which a later session's read of the
  // configured streams waits for, as Android's StreamManagementWrites.
  private static readonly writes = new Map<string, Set<Promise<unknown>>>();
  private provider?: AppProvider;
  private key = '';
  private session?: FindStreamsState;
  // Answers from an earlier session are ignored.
  private epoch = 0;
  private streams = '';
  // The capabilities last given to the session.
  private given = '';
  // A capability read waiting for the accounts' capabilities to be checked.
  private capabilitiesCall?: number;
  private readonly requests = new Map<number, AbortController>();
  private lengthsActive?: AbortController;
  private depth = 0;
  private rendering = false;
  private privacy?: number;
  private search = '';
  private dismissed?: string;
  // Display-only translation of the listing's provider text (#643, #950),
  // as Android's StreamManagementScreen shows it; none in a browser.
  providerText?: Pick<ProviderTextTranslation, 'display' | 'displayTitle'>;
  // The shared core, once loaded.
  private core?: CatalogCore;
  private coreFailed = false;
  // Reports that the user nears the shown listing's end.
  private nearEnd?: IntersectionObserver;
  // Redraws an open Add link dialog.
  private linkView?: () => void;
  constructor(private readonly accounts: AppAccounts | undefined,
    // Saves a configured-stream change: the instance's streams after it, or
    // undefined when it was not saved.
    private readonly write: (provider: AppProvider, write: AppDiscoveryWrite) => Promise<AppStream[] | undefined>,
    private readonly changed: () => void,
    // Saves real lengths of configured broadcasts lacking one, in the
    // background (Android's recordReplayLengths): the instance's streams after.
    private readonly record: (provider: AppProvider, lengths: { resource: AppResource; seconds: number }[]) => Promise<AppStream[] | undefined> = async () => undefined,
    private readonly cache: ReplayLengthCache = ReplayLengthCache.session,
    // Merges a provider read into the provider-data store (#1995), and its
    // newer reads into the instance's saved streams.
    private readonly providerData: (reads: ProviderReads) => Promise<void> = async () => {}) {
    loadCatalogCore().then(core => { this.core = core; }, () => { this.coreFailed = true; })
      .finally(() => { if (this.provider) this.changed(); });
  }
  // Ends the session: its reads stop and their answers are ignored; a write
  // already started still saves.
  leave() {
    this.epoch++; this.session = undefined; this.capabilitiesCall = undefined; this.given = '';
    for (const request of this.requests.values()) request.abort();
    this.requests.clear(); this.lengthsActive?.abort(); this.lengthsActive = undefined;
    this.nearEnd?.disconnect(); this.nearEnd = undefined;
    this.provider = undefined; this.search = ''; this.dismissed = this.privacy = undefined; this.key = '';
    this.showLink();
  }
  // Whether discovery reads or saves, when configured items wait as on Android.
  get pending() { return !!this.session && (this.session.loading || this.session.saving); }
  private available(provider: AppProvider) { return this.accounts?.canDiscover?.(provider) ?? this.accounts?.observe(provider)?.connected === true; }
  // The instance's account access, which the browse list, search, children and refresh need.
  access(provider: AppProvider): AppCatalogAccess {
    return this.available(provider) ? 'AVAILABLE' : this.accounts?.access?.(provider) ?? 'NOT_VERIFIED';
  }
  // The instance's catalog capabilities; without an accounts' catalog,
  // Twitch's live channels and Following with the shared core's labels
  // (#1382). Undefined until the labels load.
  capabilities(provider: AppProvider): AppCatalogCapabilities | undefined {
    if (!this.accounts) return undefined;
    if (this.accounts.catalog) return this.accounts.catalog(provider);
    return this.core && catalogCapabilities(this.core.twitchCatalogLabels(), 'live', id => id === 'following' ? undefined : false);
  }
  // Android's tabs: the browse list, then each collection, with its access.
  private tabs(provider: AppProvider) {
    const capabilities = this.capabilities(provider), account = this.access(provider);
    return capabilities ? [capabilities.browse, ...capabilities.collections].map(({ id, title, access }) => ({ id, title, access: access ?? account })) : [];
  }
  // Whether the accounts still check a list's access.
  private checking(provider: AppProvider) { return !this.capabilities(provider) || this.tabs(provider).some(tab => tab.access === 'CHECKING'); }
  // The session's capabilities: each list's access as the accounts give it,
  // once none is still being checked. Without accounts only Add link's
  // lookup is offered, by the shared model's link parsers.
  private sessionCapabilities(provider: AppProvider): FindStreamsCapabilities | undefined {
    if (!this.accounts) return { browse: 'unsupported', search: 'unsupported', lookup: 'available', refresh: 'unsupported', collections: [], children: [],
      browseTitle: '', initialCollection: null };
    const capabilities = this.capabilities(provider), account = this.access(provider);
    if (!capabilities || this.checking(provider) || account === 'CHECKING') return undefined;
    const access = (value?: AppCatalogAccess) => coreAccess((value ?? account) as Exclude<AppCatalogAccess, 'CHECKING'>);
    return { browse: access(capabilities.browse.access), search: capabilities.search ? access() : 'unsupported',
      lookup: capabilities.lookup === false ? 'unsupported' : 'available', refresh: this.accounts.refresh ? access() : 'unsupported',
      collections: capabilities.collections.map(({ id, title, access: own }) => ({ id, title, access: access(own) })),
      children: (capabilities.children ?? []).map(({ kind, intent, heading }) => ({ kind, intent, access: access(), headingPrefix: heading })),
      browseTitle: capabilities.browse.title, initialCollection: capabilities.initial === capabilities.browse.id ? null : capabilities.initial };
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

  // One event: the session's next state, then its effects; the page is
  // drawn again once the outermost event is done.
  private send(event: FindStreamsEvent): FindStreamsUpdate | undefined {
    const core = this.core, session = this.session; if (!core || !session) return undefined;
    const update = core.findStreamsNext(session, event);
    this.session = update.state;
    this.depth++;
    try { for (const effect of update.effects) this.perform(effect); }
    finally { this.depth--; }
    if (this.depth === 0 && this.session) {
      if (this.privacy !== this.session.privacy) { this.privacy = this.session.privacy; this.search = ''; this.dismissed = undefined; }
      // While the page is drawn it shows the result; the link dialog is drawn after.
      if (!this.rendering) { this.changed(); this.showLink(); } else queueMicrotask(() => this.showLink());
    }
    return update;
  }
  // Draws the link dialog again; it is forgotten once closed.
  private showLink() { const view = this.linkView; if (!this.session?.link) this.linkView = undefined; view?.(); }
  // Answers a read once, unless its session has ended.
  private answer(call: number, run: (signal: AbortSignal) => Promise<FindStreamsAnswer>) {
    const request = new AbortController(), epoch = this.epoch; this.requests.set(call, request);
    void (async () => {
      let answer: FindStreamsAnswer;
      try { answer = await run(request.signal); } catch (error) { answer = coreFailure(error); }
      if (request.signal.aborted) answer = { kind: 'cancelled' };
      if (this.requests.get(call) === request) this.requests.delete(call);
      if (epoch === this.epoch) this.send({ kind: 'answer', call, answer });
    })();
  }
  private timeout(signal: AbortSignal) { return AbortSignal.any([signal, AbortSignal.timeout(this.core!.playbackLimits().catalogRequestMs)]); }
  // The session's query as the accounts list it.
  private query(provider: AppProvider, query: FindStreamsQuery): AppCatalogQuery {
    if (query.parent) return { parent: appResource(query.parent), ...(query.group === null ? {} : { group: query.group }) };
    if (query.search !== null) return { search: query.search };
    return { collection: query.collection ?? this.capabilities(provider)?.browse.id ?? '' };
  }
  private perform(effect: FindStreamsEffect) {
    const provider = this.provider; if (!provider) return;
    const service = provider.service, accounts = this.accounts, epoch = this.epoch;
    switch (effect.kind) {
      case 'readStreams': this.answer(effect.call, async () => {
        for (let pending = AppStreamDiscovery.writes.get(provider.id); pending?.size; pending = AppStreamDiscovery.writes.get(provider.id)) {
          await Promise.allSettled([...pending]);
        }
        return { kind: 'streams', streams: coreStreams(provider, this.provider?.streams ?? []) };
      }); break;
      // Android's load reads the capabilities again: a capability whose
      // access needs a proof proves it again.
      case 'readCapabilities': this.capabilitiesCall = effect.call; accounts?.readCatalog?.(provider); queueMicrotask(() => this.answerCapabilities()); break;
      case 'browse': {
        const step = this.session?.read?.step.kind, read = step === 'rebuild' ? 'REBUILD' : step === 'page' ? 'PAGE' : 'LIST';
        const query = this.query(provider, effect.query), cursor = effect.cursor ?? undefined;
        this.answer(effect.call, async signal => {
          if (!accounts?.browse) throw new AppCatalogError('UNSUPPORTED');
          const page: AppCatalogPage = await diagnosed(provider, read, signal, () => accounts.browse!(provider, query, cursor, this.timeout(signal)), page => page.entries.length);
          await this.recordReads(listedReads(provider.id, service, page.entries));
          return { kind: 'page', entries: page.entries.map(entry => coreEntry(service, entry)), nextCursor: page.cursor ?? null,
            groups: page.groups ?? [], group: page.group ?? null };
        });
        break;
      }
      case 'lookup': this.answer(effect.call, async signal => {
        const entry = await this.lookup(provider, effect.input, signal);
        await this.recordReads(listedReads(provider.id, service, [entry]));
        return { kind: 'entry', entry: coreEntry(service, entry) };
      }); break;
      case 'refresh': {
        const resource = appResource(effect.key);
        this.answer(effect.call, async signal => {
          if (!accounts?.refresh) throw new AppCatalogError('UNSUPPORTED');
          const entry = await diagnosed(provider, 'REFRESH', signal, () => accounts.refresh!(provider, resource, this.timeout(signal)), () => undefined);
          if (!samePublicResource(entry.resource, resource)) throw Error('Resource changed');
          // The desktop's refreshes read every field (#1990).
          await this.recordReads(refreshedReads(provider.id, service, entry, []));
          return { kind: 'refreshed', entry: coreEntry(service, entry), unread: [] };
        });
        break;
      }
      case 'cancel':
        if (effect.call === this.capabilitiesCall) {
          const call = effect.call; this.capabilitiesCall = undefined;
          queueMicrotask(() => { if (epoch === this.epoch) this.send({ kind: 'answer', call, answer: { kind: 'cancelled' } }); });
        }
        this.requests.get(effect.call)?.abort(); this.requests.delete(effect.call); break;
      case 'write': {
        const known = effect.lengthOf ? this.cache.get(service, appResource(effect.lengthOf)) : undefined, length = known === undefined ? {} : { replayLengthSeconds: known };
        const write = effect.write, change: AppDiscoveryWrite = write.kind === 'add' ? { kind: 'add', entry: appEntry(write.entry), ...length }
          : write.kind === 'refresh' ? { kind: 'refresh', id: write.id, entry: appEntry(write.entry), unread: write.unread, ...length } : structuredClone(write);
        // It starts once this event is done, as Android's, and outlives the session.
        const saving = Promise.resolve().then(() => this.write(provider, change)).catch(() => undefined);
        const pending = AppStreamDiscovery.writes.get(provider.id) ?? new Set(); pending.add(saving); AppStreamDiscovery.writes.set(provider.id, pending);
        void saving.then(streams => {
          pending.delete(saving); if (!pending.size && AppStreamDiscovery.writes.get(provider.id) === pending) AppStreamDiscovery.writes.delete(provider.id);
          if (epoch === this.epoch) this.send({ kind: 'written', mutation: effect.mutation, streams: streams ? coreStreams(provider, streams) : null });
        });
        break;
      }
      case 'lookUpLengths': this.send({ kind: 'knownLengths', lengths: effect.keys.flatMap(key => {
        const seconds = this.cache.get(service, appResource(key)); return seconds === undefined ? [] : [{ key, seconds }];
      }) }); break;
      case 'readLengths': {
        const read = accounts?.replayLengths, asked = effect.keys.map(appResource), controller = new AbortController();
        if (!read) { queueMicrotask(() => { if (epoch === this.epoch) this.send({ kind: 'lengthsAnswered', run: effect.run, answer: { kind: 'notSent' } }); }); break; }
        this.lengthsActive = controller;
        void read.call(accounts, provider, asked, controller.signal).then(async lengths => {
          await this.recordReads(replayLengthReads(provider.id, lengths));
          return { kind: 'read' as const, lengths: lengths.map(length => ({ key: coreKey(service, length.resource), seconds: length.seconds })) };
        },
        error => ({ kind: 'failed' as const, failure: pageFailure(error instanceof AppEpisodesError ? error.failure : 'TEMPORARY') })).then(answer => {
          if (this.lengthsActive === controller) this.lengthsActive = undefined;
          if (epoch === this.epoch) this.send({ kind: 'lengthsAnswered', run: effect.run, answer: controller.signal.aborted ? { kind: 'notSent' } : answer });
        });
        break;
      }
      // Ends a running length request early; its broadcasts are asked again later.
      case 'cancelLengths': this.lengthsActive?.abort(); this.lengthsActive = undefined; break;
      case 'cacheLengths': if (this.core) this.cache.record(this.core, service, effect.lengths.map(length => appResource(length.key)),
        effect.lengths.map(length => ({ resource: appResource(length.key), seconds: length.seconds }))); break;
      case 'storeLengths':
        void Promise.resolve().then(() => this.record(provider, effect.lengths.map(length => ({ resource: appResource(length.key), seconds: length.seconds }))))
          .catch(() => undefined).then(streams => {
          if (epoch === this.epoch) this.send({ kind: 'lengthsStored', saved: streams ? coreStreams(provider, streams) : null });
        });
        break;
      // The saved lengths show once the setup is read again.
      case 'streamLengths': break;
    }
  }
  // A provider read goes through the provider-data store's one merge before
  // the session sees it, so a stream saved from the read is never newer than
  // the store. The store is a cache: a failed merge changes nothing shown and
  // is not a catalog failure.
  private async recordReads(reads: ProviderReads) { await this.providerData(reads).catch(() => {}); }
  // Answers the waiting capability read once the accounts have checked each list.
  private answerCapabilities() {
    const call = this.capabilitiesCall, provider = this.provider; if (call === undefined || !provider) return;
    const capabilities = this.sessionCapabilities(provider); if (!capabilities) return;
    this.capabilitiesCall = undefined; this.given = JSON.stringify(capabilities);
    this.send({ kind: 'answer', call, answer: { kind: 'capabilities', capabilities } });
  }
  // Add link's lookup: the accounts' metadata when discovery is available,
  // otherwise the shared model's link parsers. ABEMA refuses what is neither
  // a public link nor a channel ID before any request.
  private async lookup(provider: AppProvider, text: string, signal: AbortSignal): Promise<Entry> {
    const metadata = this.available(provider) && this.accounts?.lookup;
    if (provider.service === 'abema' && !await localPublicLink('abema', text) && this.core!.abemaChannelLookupId(text, null) === null) throw new AppCatalogError('INVALID_INPUT');
    const resolved = metadata ? await metadata.call(this.accounts, provider, text, signal) : await localPublicLink(provider.service, text);
    if (!resolved) throw new AppCatalogError('INVALID_INPUT');
    return resolved;
  }
  // Keeps the session for the shown instance: a new one when the instance,
  // its routes or its account access change, and the configured streams as
  // the setup now has them. The page being drawn shows the result.
  sync(provider: AppProvider) {
    const rendering = this.rendering; this.rendering = true;
    try { this.follow(provider); } finally { this.rendering = rendering; }
  }
  private follow(provider: AppProvider) {
    const key = JSON.stringify([provider.id, provider.routes, this.access(provider)]);
    if (this.key !== key) { this.leave(); this.key = key; }
    this.provider = structuredClone(provider);
    const core = this.core; if (!core) return;
    const streams = JSON.stringify(provider.streams);
    if (!this.session) {
      const base = AppStreamDiscovery.revisions += 2 ** 32;
      this.session = core.findStreamsStart({ provider: provider.service, instance: provider.id, allTab: ALL_TAB, maxStreams: appLimits().streams,
        privacy: base, context: base });
      this.streams = streams; this.send({ kind: 'load' });
    // A write's own result comes with it.
    } else if (this.streams !== streams && !this.session.saving) {
      this.streams = streams; this.send({ kind: 'streamsChanged', streams: coreStreams(provider, provider.streams) });
    }
    this.answerCapabilities();
    // The accounts changed a list's access (forgotten, checking again) or
    // its lists: as Android's load, every listing goes and the capabilities
    // are read again, once checked.
    if (this.session?.capabilities && this.capabilitiesCall === undefined &&
      JSON.stringify(this.sessionCapabilities(provider) ?? null) !== this.given) this.send({ kind: 'load' });
  }

  // User actions.
  private tabId(provider: AppProvider, id: string) { return id === this.capabilities(provider)?.browse.id ? ALL_TAB : id; }
  children(resource: AppResource) { if (this.provider) this.send({ kind: 'children', key: coreKey(this.provider.service, resource) }); }
  back(): boolean { return !!this.send({ kind: 'back' })?.accepted; }
  // A configured stream's title, availability, start and length (Android's refresh).
  refresh(provider: AppProvider, stream: AppStream) { if (this.provider?.id === provider.id) this.send({ kind: 'refresh', id: stream.id, nowMs: Date.now() }); }
  // Configured streams' removal and order, which wait while Find streams reads or saves.
  remove(id: string) { return !!this.send({ kind: 'remove', id })?.accepted; }
  reorder(ids: string[]) { return !!this.send({ kind: 'reorder', ids: [...ids] })?.accepted; }
  // Whether a session runs: configured streams are then saved through it.
  get active() { return !!this.session; }
  // Add link (Android's link dialog): `view` draws it again whenever it changes.
  get link(): FindStreamsLink | undefined { return this.session?.link ?? undefined; }
  // Whether Add link may open: the configured streams and capabilities are
  // read, lookup is offered and nothing else reads or saves.
  get linkReady() {
    const session = this.session;
    return !!session?.capabilities && session.capabilities.lookup !== 'unsupported' && session.streams !== null && !session.streamsUnreadable &&
      !session.loading && !session.saving;
  }
  openLink(view: () => void): boolean {
    this.send({ kind: 'openLink' });
    if (!this.session?.link) return false;
    this.linkView = view; return true;
  }
  // The dialog closed: it may not while it saves.
  dismissLink() { this.send({ kind: 'dismissLink' }); if (!this.session?.link) this.linkView = undefined; return !this.session?.link; }
  editLink() { this.send({ kind: 'editLink' }); }
  // The shared model's rule: the trimmed input, or null when it is refused.
  resolveLink(link: string | null) { this.send({ kind: 'resolveLink', link, nowMs: Date.now() }); }
  addLink() { this.send({ kind: 'addLink' }); }
  // The resolved link's entry.
  linkEntry(): Entry | undefined { const entry = this.session?.link?.entry; return entry ? appEntry(entry) : undefined; }

  private retryWait() { const at = this.session?.shown.failure?.retryAtMs; return at == null ? 0 : at - Date.now(); }
  // The failure the shown listing's next page shows in place, with its retry time.
  private shownPageFailure() {
    const shown = this.session?.shown, page = shown?.pageFailure, failure = shown?.failure;
    return page && failure && failure.failure === page ? failure : undefined;
  }
  // The text the snackbar shows (Android's feedback), and whether Retry catalog
  // applies. A failed next page and the end of a listing show in place (#1179).
  private feedback(core: CatalogCore, session: FindStreamsState) {
    const failure = this.shownPageFailure() ? undefined : session.shown.failure;
    const text = session.notice ? renderText(core.catalogNoticeText(session.notice))
      : failure ? pageFailureExplanation(core, failure.failure, failure.retryAtMs ?? undefined) : '';
    // Android's retry (the shared core's): offered beside any notice.
    const retry = core.catalogRetryLine(session.streamsUnreadable, failure?.failure ?? null, !!session.capabilities, session.noRoute) != null;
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
  private renderEnd(container: HTMLElement, core: CatalogCore, session: FindStreamsState) {
    const listing = session.shown.id, tail = core.catalogPageTail(paging(session.shown));
    if (tail.kind === 'failed') {
      const end = node('div', undefined, 'discovery-end'), shown = this.shownPageFailure();
      const status = node('p', pageFailureExplanation(core, tail.failure, shown?.retryAtMs ?? undefined)); status.setAttribute('role', 'status'); end.append(status);
      if (tail.retry) {
        const again = focusKey(button(say(core, { kind: 'retryCatalog' }), () => this.send({ kind: 'retryPage', nowMs: Date.now() })), FOCUS_RETRY), wait = this.retryWait();
        again.className = 'text-button'; again.disabled = session.loading || session.saving || wait > 0;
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
      if (observer === this.nearEnd && this.session?.shown.id === listing && entries.some(entry => entry.isIntersecting)) this.send({ kind: 'nearEnd' });
    });
    // The listing is attached to the page once rendering returns.
    queueMicrotask(() => { if (observer === this.nearEnd) observer.observe(target); });
  }
  render(container: HTMLElement, provider: AppProvider) {
    this.nearEnd?.disconnect(); this.nearEnd = undefined;
    this.sync(provider);
    // The shared core's session and labels load with the page; reading
    // waits for them.
    const capabilities = this.capabilities(provider), core = this.core, session = this.session;
    if (!core || !capabilities || !session) {
      if (this.coreFailed) { const status = node('p', BEFORE_CORE.catalogUnloaded); status.setAttribute('role', 'status'); container.append(status); }
      else { const bar = node('div', undefined, 'discovery-progress'); bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', BEFORE_CORE.readingStreams); container.append(bar); }
      return;
    }
    const shown = session.shown, known = session.capabilities, checking = !known, busy = session.loading || session.saving;
    const controls = node('div', undefined, 'discovery-controls');
    const tabList = node('div'); tabList.setAttribute('role', 'tablist'); tabList.setAttribute('aria-label', say(core, { kind: 'streamCollections' }));
    // Android's tabs, with the access its capabilities read.
    const tabs = known ? [{ id: capabilities.browse.id, title: known.browseTitle, access: appAccess(known.browse) },
      ...known.collections.map(({ id, title, access }) => ({ id, title, access: appAccess(access) }))] : this.tabs(provider);
    const selected = session.tab === ALL_TAB ? capabilities.browse.id : session.tab;
    for (const { id, title, access } of tabs) {
      const tab = button(title, () => this.send({ kind: 'selectTab', tab: this.tabId(provider, id) })); tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(id === selected));
      tab.disabled = session.saving || checking;
      // Android's tab keeps a slot for its access icon, shown unless the list
      // is available, and explains its access.
      const shownAccess = checking ? 'NOT_VERIFIED' : access;
      tab.setAttribute('aria-description', catalogAccessExplanation(core, shownAccess));
      const mark = icon(INFO, 16); mark.classList.add('tab-access'); mark.firstElementChild!.setAttribute('fill-rule', 'evenodd'); mark.style.opacity = shownAccess === 'AVAILABLE' ? '0' : '1';
      const label = node('span', title); tab.textContent = ''; tab.append(label, mark);
      tabList.append(tab);
    }
    controls.append(tabList);
    if (capabilities.search) {
      // Android's search field submits with its trailing icon or the keyboard's Search.
      const mutable = !busy && !checking;
      const field = node('div', undefined, 'search-field'), input = node('input'); input.type = 'search'; input.maxLength = core.catalogLimits().searchUnits; input.value = this.search;
      input.disabled = !mutable; input.setAttribute('enterkeyhint', 'search'); input.setAttribute('aria-label', say(core, { kind: 'searchStreams' }));
      const submit = button('', () => this.send({ kind: 'search', text: input.value })); submit.className = 'icon-button'; submit.setAttribute('aria-label', say(core, { kind: 'searchStreams' }));
      // Search waits for text other than white space, as the core trims it.
      const blank = (text: string) => core.catalogSearchInput(text).kind === 'blank';
      submit.append(icon(SEARCH)); submit.disabled = !mutable || blank(this.search);
      input.oninput = () => { this.search = input.value; submit.disabled = !mutable || blank(input.value); };
      input.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); if (!submit.disabled) submit.click(); } };
      const box = node('span', undefined, 'search-box'); box.append(input, submit);
      const label = node('span', say(core, { kind: 'searchStreams' })); label.setAttribute('aria-hidden', 'true'); field.append(label, box); controls.append(field);
    }
    container.append(controls);
    // A browsed parent's groups and children are its stream's text (#1771).
    const translation = this.providerText, textSource: ProviderTextSource = { service: provider.service, instance: provider.id, streamNames: [] };
    const browsed = forStream(textSource, shown.title ?? undefined, shown.query.parent?.identity);
    // A child list's heading ends with its parent's title, shown as provider text.
    const childHeading = translation && shown.heading !== null && shown.title !== null && shown.query.parent && shown.heading.endsWith(shown.title)
      ? shown.heading.slice(0, shown.heading.length - shown.title.length) + translation.displayTitle(textSource, appResource(shown.query.parent), shown.title)
      : shown.heading;
    const heading = childHeading ?? (shown.query.search !== null ? say(core, { kind: 'searchResults' }) : undefined);
    if (shown.backLabel) {
      // Android's page header for a child list: Back, then its heading.
      const header = node('div', undefined, 'discovery-header'), back = button('', () => { this.back(); }); back.append(icon(BACK));
      back.className = 'icon-button'; back.setAttribute('aria-label', say(core, shown.backLabel));
      header.append(back, node('h3', heading ?? say(core, { kind: 'findStreams' }))); container.append(header);
    } else if (heading) container.append(node('h3', heading));
    // A parent's provider groups (#622) use the Find streams tab style.
    if (shown.query.parent && shown.groups.length) {
      const box = node('div', undefined, 'discovery-controls child-groups'), list = node('div'); list.setAttribute('role', 'tablist');
      for (const group of shown.groups) {
        const tab = button(translation?.display(group.title, browsed) ?? group.title, () => this.send({ kind: 'childGroup', group: group.id })); tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(group.id === shown.group)); tab.disabled = session.saving; list.append(tab);
      }
      box.append(list); container.append(box);
    }
    if (!shown.entries.length && !session.loading && !shown.failure) container.append(node('p', renderText(core.catalogNoticeText('noItems'))));
    const configured = session.streams ?? [];
    for (const item of shown.entries) {
      // Android's catalog row: the title and details browse its children, with
      // the action beside the details, a primary Add icon and a divider below.
      const entry = appEntry(item), row = node('div', undefined, 'settings-row catalog-row'), children = this.childrenOf(provider, entry.resource);
      const identity = `${entry.resource.kind}|${entry.resource.identity}|${entry.resource.intent}`;
      const copy = children ? node('button', undefined, 'row-copy') : node('div', undefined, 'row-copy');
      const details = node('span', undefined, 'row-details'); details.append(node('small', entryDetails(core, entry)));
      const shownTitle = translation?.displayTitle(browsed, entry.resource, entry.title) ?? entry.title;
      copy.append(node('strong', shownTitle), details);
      if (children && copy instanceof HTMLButtonElement) {
        copy.type = 'button'; copy.setAttribute('aria-label', say(core, { kind: 'browse', title: shownTitle })); copy.setAttribute('aria-description', children.label);
        focusKey(copy, 'discovery-browse:' + identity);
        copy.onclick = () => this.children(entry.resource);
        copy.disabled = busy;
        const action = node('small', children.label + ' ›', 'row-action'); action.setAttribute('aria-hidden', 'true'); details.append(action);
      }
      const already = configured.some(stream => stream.entry.key.kind === item.key.kind && stream.entry.key.identity === item.key.identity &&
        stream.entry.key.intent === item.key.intent);
      const add = focusKey(button('', () => this.send({ kind: 'add', entry: item })), 'discovery-add:' + identity); add.className = 'icon-button'; add.append(icon(already ? CHECK : PLUS));
      add.setAttribute('aria-label', say(core, { kind: 'addStream', title: shownTitle }));
      add.setAttribute('aria-description', say(core, { kind: already ? 'alreadyAdded' : 'notAdded' }));
      add.disabled = already || configured.length >= session.setup.maxStreams || busy;
      row.append(copy, add); container.append(row);
    }
    this.renderEnd(container, core, session);
    // Android's top progress bar and bottom snackbar overlay the page.
    if (busy || shown.requested !== null) {
      const bar = node('div', undefined, 'discovery-progress'); bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', say(core, { kind: session.saving ? 'savingConfiguredStreams' : 'readingStreams' })); container.append(bar);
    }
    const { text, retry } = this.feedback(core, session);
    if (!text) this.dismissed = undefined;
    if (text && this.dismissed !== text) {
      const bar = node('div', undefined, 'snackbar'), status = node('p', text); status.setAttribute('role', 'status'); bar.append(status);
      const actions = node('div', undefined, 'snackbar-actions');
      if (retry) {
        const again = button(say(core, { kind: 'retryCatalog' }), () => this.send({ kind: 'retry', nowMs: Date.now() })), wait = this.retryWait();
        again.className = 'text-button'; again.disabled = busy || wait > 0;
        if (wait > 0) setTimeout(this.changed, Math.min(wait, core.catalogLimits().retryTickMs));
        actions.append(again);
      }
      const dismiss = button('', () => { this.dismissed = text; this.changed(); }); dismiss.className = 'icon-button';
      dismiss.setAttribute('aria-label', say(core, { kind: 'dismissStreamNotice' })); dismiss.append(icon(CLOSE)); actions.append(dismiss);
      bar.append(actions); container.append(bar);
    }
  }
  // What the link dialog shows for a refused link or a failed lookup or save.
  linkFeedback(): string {
    const core = this.core, link = this.session?.link; if (!core || !link) return '';
    if (link.failure) return pageFailureExplanation(core, link.failure.failure, link.failure.retryAtMs ?? undefined);
    return link.notice ? renderText(core.catalogNoticeText(link.notice)) : '';
  }
}
