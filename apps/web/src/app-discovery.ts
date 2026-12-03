import type { AppProvider, AppStream } from './app-config';
import { samePublicResource } from './app-public-links';
import { AppCatalogError, type AppAccounts, type AppCatalogAccess, type AppCatalogCapabilities, type AppCatalogFailure, type AppCatalogPage,
  type AppCatalogQuery } from './app-services';

type Entry = Omit<AppStream, 'id'>;
interface Frame { query: AppCatalogQuery; title?: string; entries: Entry[]; cursor?: string; seen: Set<string> }
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
  const value = document.createElement(tag); if (text !== undefined) value.textContent = text; return value;
};
const button = (title: string, run: () => void) => { const value = node('button', title); value.type = 'button'; value.onclick = run; return value; };

// Android's entryDetails (StreamManagementScreen.kt). Web catalog entries do
// not yet carry a known availability, schedule or length, so only the intent
// and Availability unknown apply.
const intentDetails = { CHANNEL: 'Ongoing channel', BROADCAST: 'Specific broadcast', VIDEO: 'On-demand video',
  COLLECTION: 'Show / series · choose an item before playback' } as const;
const availabilityDetails = { UNKNOWN: 'Availability unknown', UPCOMING: 'Upcoming', LIVE: 'Live', OFFLINE: 'Offline', AVAILABLE: 'Available',
  EXPIRED: 'Expired', UNAVAILABLE: 'Unavailable' } as const;
export const entryDetails = (entry: Entry) => `${intentDetails[entry.resource.intent]} · ${availabilityDetails[entry.availability]}`;
// Android's stream_plus and stream_check drawables.
const icon = (path: string) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '24'); svg.setAttribute('height', '24'); svg.setAttribute('aria-hidden', 'true');
  shape.setAttribute('d', path); shape.setAttribute('fill', 'currentColor'); svg.append(shape); return svg;
};
const PLUS = 'M11,5H13V11H19V13H13V19H11V13H5V11H11Z', CHECK = 'M9,16.2L4.8,12L3.4,13.4L9,19L21,7L19.6,5.6Z';

// Android's catalogAccessExplanation and catalogFailureExplanation
// (StreamManagementScreen.kt), for collections that need separate access.
// CHECKING reads as Android's not-yet-loaded access.
export const catalogAccessExplanation = (access: AppCatalogAccess) => ({
  AVAILABLE: 'Available',
  AUTHORIZATION_REQUIRED: 'Connect a catalog account to access this list.',
  RECONNECT_REQUIRED: 'Reconnect the catalog account to access this list.',
  NOT_VERIFIED: 'Access to this list has not been verified.',
  CHECKING: 'Access to this list has not been verified.',
} as const)[access];
export function catalogFailureExplanation(failure: AppCatalogFailure, retryAtMs?: number): string {
  switch (failure) {
    case 'ACCESS_REQUIRED': return 'Catalog account access is required. Your configured streams are retained.';
    case 'NOT_VERIFIED': return 'Provider catalog access has not been verified.';
    case 'INVALID_INPUT': return 'The input or catalog selection is invalid.';
    case 'RATE_LIMITED': return 'The provider asked us to wait.' + (retryAtMs === undefined ? ' Try again later.' : ` Retry after ${new Date(retryAtMs).toLocaleString()}.`);
    case 'TEMPORARY': return 'The catalog could not be loaded. Retry; your configured streams are retained.';
  }
}
// Android's controller refuses a collection it cannot access before any request.
const unavailable = (access: AppCatalogAccess): AppCatalogFailure => access === 'NOT_VERIFIED' || access === 'CHECKING' ? 'NOT_VERIFIED' : 'ACCESS_REQUIRED';
const collectionAccess = (capabilities: AppCatalogCapabilities | undefined, query: AppCatalogQuery) =>
  'collection' in query ? capabilities?.collections.find(collection => collection.id === query.collection)?.access : undefined;

// Account-derived discovery is memory-only. Leaving the instance or losing its
// validated account erases results, continuations and drafts together.
export class AppStreamDiscovery {
  private provider?: AppProvider;
  private frame?: Frame;
  private parent?: Frame;
  private request?: AbortController;
  private serial = 0;
  private loading = false;
  private saving = false;
  private message = '';
  // Android's failure behind the message, when the catalog reported one.
  private failure?: { failure: AppCatalogFailure; retryAtMs?: number };
  // A collection shown without access, browsed again once it has access.
  private blocked?: string;
  private search = '';
  constructor(private readonly accounts: AppAccounts, private readonly add: (provider: AppProvider, entry: Entry) => Promise<boolean>,
    private readonly changed: () => void) {}
  leave() {
    this.serial++; this.request?.abort(); this.request = undefined; this.provider = undefined; this.frame = this.parent = undefined;
    this.loading = this.saving = false; this.search = this.message = ''; this.failure = this.blocked = undefined;
  }
  private available(provider: AppProvider) { return this.accounts.canDiscover?.(provider) ?? this.accounts.observe(provider)?.connected === true; }
  private async load(query: AppCatalogQuery, title?: string, more = false) {
    const provider = this.provider;
    if (!provider || !this.accounts.browse || this.saving || !this.available(provider)) return;
    this.request?.abort(); const request = this.request = new AbortController(), serial = ++this.serial;
    const frame = more ? this.frame! : { query, title, entries: [], seen: new Set<string>() };
    this.frame = frame; this.message = ''; this.failure = this.blocked = undefined;
    const access = collectionAccess(this.accounts.catalog?.(provider), query);
    if (access !== undefined && access !== 'AVAILABLE') {
      this.request = undefined; this.loading = false; this.fail(unavailable(access)); this.blocked = (query as { collection: string }).collection;
      frame.entries = []; frame.cursor = undefined; this.changed(); return;
    }
    this.loading = true; this.changed();
    try {
      const page: AppCatalogPage = await this.accounts.browse(provider, query, more ? frame.cursor : undefined, AbortSignal.any([request.signal, AbortSignal.timeout(30000)]));
      if (request.signal.aborted || serial !== this.serial || this.provider?.id !== provider.id || !this.available(provider)) return;
      if (page.cursor && frame.seen.has(page.cursor)) throw Error('Repeated continuation');
      if (page.cursor) frame.seen.add(page.cursor);
      const merged = [...frame.entries];
      for (const entry of page.entries) if (!merged.some(existing => samePublicResource(existing.resource, entry.resource))) merged.push(entry);
      frame.entries = merged.slice(0, 500); frame.cursor = merged.length >= 500 ? undefined : page.cursor;
      if (merged.length >= 500) this.message = 'Showing the first 500 results. Narrow your search for more.';
    } catch (error) {
      if (request.signal.aborted || serial !== this.serial) return;
      if (!(error instanceof AppCatalogError)) { this.message = 'Streams could not be read. Check the provider connection and retry.'; return; }
      this.fail(error.failure, error.retryAtMs);
      // As on Android, lost access or a refused continuation clears the results.
      if (error.failure === 'ACCESS_REQUIRED' || error.failure === 'INVALID_INPUT') { frame.entries = []; frame.cursor = undefined; }
    }
    finally { if (serial === this.serial) { this.loading = false; this.request = undefined; this.changed(); } }
  }
  private fail(failure: AppCatalogFailure, retryAtMs?: number) {
    this.failure = { failure, retryAtMs }; this.message = catalogFailureExplanation(failure, retryAtMs);
  }
  private save(entry: Entry) {
    const provider = this.provider, query = this.frame?.query;
    if (!provider || this.loading || this.saving) return;
    // Entries of an account collection are added as listed, as on Android.
    const listed = !!query && this.accounts.addsListed?.(provider, query) === true;
    if (!listed && !this.accounts.refresh) return;
    const request = this.request = new AbortController(), serial = ++this.serial;
    this.saving = true; this.message = ''; this.failure = undefined; this.changed();
    void (listed ? Promise.resolve(entry) : this.accounts.refresh!(provider, entry.resource, AbortSignal.any([request.signal, AbortSignal.timeout(30000)]))).then(async checked => {
      if (request.signal.aborted || serial !== this.serial || !samePublicResource(entry.resource, checked.resource)) return;
      if (!await this.add(provider, checked)) throw Error('Save refused');
    }).catch(() => { if (!request.signal.aborted && serial === this.serial) this.message = 'Stream could not be added. Your configured streams are kept.'; })
      .finally(() => { if (serial === this.serial) { this.saving = false; this.request = undefined; this.changed(); } });
  }
  render(container: HTMLElement, provider: AppProvider) {
    if (this.provider?.id !== provider.id || JSON.stringify(this.provider.routes) !== JSON.stringify(provider.routes)) { this.leave(); this.provider = structuredClone(provider); }
    else this.provider = structuredClone(provider);
    const capabilities = this.accounts.catalog?.(provider) ?? { browse: { id: 'live', title: 'Live channels' }, collections: [{ id: 'following', title: 'Following' }], initial: 'following', search: true,
      children: { kind: 'broadcaster', label: 'Browse videos', heading: 'Videos from' } };
    if (!this.accounts.browse || !this.available(provider)) {
      if (this.frame) { this.leave(); this.provider = structuredClone(provider); }
      container.append(node('p', 'Connect the provider account to browse or search streams.')); return;
    }
    // Results from a collection that lost its access are erased; it is read
    // again once access returns.
    const shown = this.frame && !this.parent ? collectionAccess(capabilities, this.frame.query) : undefined;
    if (this.frame && shown !== undefined && shown !== 'AVAILABLE' && this.blocked === undefined) {
      this.serial++; this.request?.abort(); this.request = undefined; this.loading = false;
      this.frame.entries = []; this.frame.cursor = undefined; this.fail(unavailable(shown)); this.blocked = (this.frame.query as { collection: string }).collection;
    } else if (this.frame && shown === 'AVAILABLE' && this.blocked !== undefined && !this.loading && !this.saving) {
      const query = this.frame.query; this.blocked = undefined; queueMicrotask(() => { void this.load(query); });
    }
    const controls = node('div'); controls.className = 'discovery-controls';
    const tabs = node('div'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Stream collections');
    for (const { id: collection, title, access } of [capabilities.browse as { id: string; title: string; access?: AppCatalogAccess }, ...capabilities.collections]) {
      const tab = button(title, () => { this.parent = undefined; void this.load({ collection }); }); tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(!!this.frame && 'collection' in this.frame.query && this.frame.query.collection === collection));
      tab.disabled = this.saving || access === 'CHECKING';
      // Android's tab marks a list it cannot access with an info icon and explains it.
      if (access !== undefined) {
        tab.setAttribute('aria-description', catalogAccessExplanation(access));
        if (access !== 'AVAILABLE') { const icon = node('span', ' ⓘ'); icon.setAttribute('aria-hidden', 'true'); tab.append(icon); }
      }
      tabs.append(tab);
    }
    controls.append(tabs);
    const field = node('label'), input = node('input'); input.type = 'search'; input.maxLength = 160; input.value = this.search; input.disabled = this.saving;
    input.oninput = () => { this.search = input.value; }; field.append(node('span', 'Search streams'), input);
    const search = button('Search streams', () => { const query = input.value.trim(); if (query) { this.search = query; this.parent = undefined; void this.load({ search: query }, 'Search results'); } }); search.disabled = this.saving;
    input.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); search.click(); } };
    if (capabilities.search) controls.append(field, search); container.append(controls);
    if (!this.frame && !this.loading) { this.frame = { query: { collection: capabilities.initial }, entries: [], seen: new Set() }; queueMicrotask(() => { void this.load({ collection: capabilities.initial }); }); }
    const frame = this.frame;
    if (this.parent) container.append(button('Back to streams', () => { this.request?.abort(); this.serial++; this.loading = false; this.frame = this.parent; this.parent = undefined; this.message = ''; this.changed(); }));
    if (frame?.title) container.append(node('h3', frame.title));
    if (this.loading || this.saving) { const status = node('p', this.saving ? 'Saving stream…' : 'Reading streams…'); status.setAttribute('role', 'status'); container.append(status); }
    if (this.message) {
      const status = node('p', this.message); status.setAttribute('role', 'status'); container.append(status);
      // Android offers Retry catalog for a temporary, rate-limited or access failure, after any requested wait.
      const failure = this.failure;
      if (!failure || ['TEMPORARY', 'RATE_LIMITED', 'ACCESS_REQUIRED'].includes(failure.failure)) {
        const retry = button('Retry catalog', () => { if (frame) void this.load(frame.query, frame.title); });
        const wait = failure?.retryAtMs === undefined ? 0 : failure.retryAtMs - Date.now();
        if (wait > 0) { retry.disabled = true; setTimeout(this.changed, Math.min(wait, 1000)); }
        container.append(retry);
      }
    }
    if (frame && !frame.entries.length && !this.loading && !this.message) container.append(node('p', 'No catalog items found.'));
    for (const entry of frame?.entries ?? []) {
      // Android's catalog row: the title and details browse its children, with
      // the action beside the details, a primary Add icon and a divider below.
      const row = node('div'); row.className = 'settings-row catalog-row'; const children = entry.resource.kind === capabilities.children?.kind ? capabilities.children : undefined;
      const copy = children ? node('button') : node('div'); copy.className = 'row-copy';
      const details = node('span'); details.className = 'row-details'; details.append(node('small', entryDetails(entry)));
      copy.append(node('strong', entry.title), details);
      if (children && copy instanceof HTMLButtonElement) {
        copy.type = 'button'; copy.setAttribute('aria-label', 'Browse ' + entry.title); copy.setAttribute('aria-description', children.label);
        copy.onclick = () => { this.parent = this.frame; void this.load({ parent: entry.resource }, children.heading + ' ' + entry.title); };
        copy.disabled = this.loading || this.saving;
        const action = node('small', children.label + ' ›'); action.className = 'row-action'; action.setAttribute('aria-hidden', 'true'); details.append(action);
      }
      const already = provider.streams.some(stream => samePublicResource(stream.resource, entry.resource));
      const add = button('', () => this.save(entry)); add.className = 'icon-button'; add.append(icon(already ? CHECK : PLUS));
      add.setAttribute('aria-label', 'Add ' + entry.title); add.setAttribute('aria-description', already ? 'Already added' : 'Not added');
      add.disabled = already || provider.streams.length >= 32 || this.loading || this.saving;
      row.append(copy, add); container.append(row);
    }
    if (frame?.cursor) { const more = button('More items', () => { void this.load(frame.query, frame.title, true); }); more.disabled = this.loading || this.saving; container.append(more); }
  }
}
