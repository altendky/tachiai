import type { AppProvider, AppStream } from './app-config';
import { samePublicResource } from './app-public-links';
import type { AppAccounts, AppCatalogPage, AppCatalogQuery } from './app-services';

type Entry = Omit<AppStream, 'id'>;
interface Frame { query: AppCatalogQuery; title?: string; entries: Entry[]; cursor?: string; seen: Set<string> }
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
  const value = document.createElement(tag); if (text !== undefined) value.textContent = text; return value;
};
const button = (title: string, run: () => void) => { const value = node('button', title); value.type = 'button'; value.onclick = run; return value; };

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
  private search = '';
  constructor(private readonly accounts: AppAccounts, private readonly add: (provider: AppProvider, entry: Entry) => Promise<boolean>,
    private readonly changed: () => void) {}
  leave() {
    this.serial++; this.request?.abort(); this.request = undefined; this.provider = undefined; this.frame = this.parent = undefined;
    this.loading = this.saving = false; this.search = this.message = '';
  }
  private available(provider: AppProvider) { return this.accounts.canDiscover?.(provider) ?? this.accounts.observe(provider)?.connected === true; }
  private async load(query: AppCatalogQuery, title?: string, more = false) {
    const provider = this.provider;
    if (!provider || !this.accounts.browse || this.saving || !this.available(provider)) return;
    this.request?.abort(); const request = this.request = new AbortController(), serial = ++this.serial;
    const frame = more ? this.frame! : { query, title, entries: [], seen: new Set<string>() };
    this.frame = frame; this.loading = true; this.message = ''; this.changed();
    try {
      const page: AppCatalogPage = await this.accounts.browse(provider, query, more ? frame.cursor : undefined, AbortSignal.any([request.signal, AbortSignal.timeout(30000)]));
      if (request.signal.aborted || serial !== this.serial || this.provider?.id !== provider.id || !this.available(provider)) return;
      if (page.cursor && frame.seen.has(page.cursor)) throw Error('Repeated continuation');
      if (page.cursor) frame.seen.add(page.cursor);
      const merged = [...frame.entries];
      for (const entry of page.entries) if (!merged.some(existing => samePublicResource(existing.resource, entry.resource))) merged.push(entry);
      frame.entries = merged.slice(0, 500); frame.cursor = merged.length >= 500 ? undefined : page.cursor;
      if (merged.length >= 500) this.message = 'Showing the first 500 results. Narrow your search for more.';
    } catch { if (!request.signal.aborted && serial === this.serial) this.message = 'Streams could not be read. Check the provider connection and retry.'; }
    finally { if (serial === this.serial) { this.loading = false; this.request = undefined; this.changed(); } }
  }
  private save(entry: Entry) {
    const provider = this.provider;
    if (!provider || this.loading || this.saving || !this.accounts.refresh) return;
    const request = this.request = new AbortController(), serial = ++this.serial;
    this.saving = true; this.message = ''; this.changed();
    void this.accounts.refresh(provider, entry.resource, AbortSignal.any([request.signal, AbortSignal.timeout(30000)])).then(async checked => {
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
    const controls = node('div'); controls.className = 'discovery-controls';
    const tabs = node('div'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Stream collections');
    for (const { id: collection, title } of [capabilities.browse, ...capabilities.collections]) {
      const tab = button(title, () => { this.parent = undefined; void this.load({ collection }); }); tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(!!this.frame && 'collection' in this.frame.query && this.frame.query.collection === collection)); tab.disabled = this.saving; tabs.append(tab);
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
    if (this.message) { const status = node('p', this.message); status.setAttribute('role', 'status'); container.append(status, button('Retry catalog', () => { if (frame) void this.load(frame.query, frame.title); })); }
    if (frame && !frame.entries.length && !this.loading && !this.message) container.append(node('p', 'No catalog items found.'));
    for (const entry of frame?.entries ?? []) {
      const row = node('div'); row.className = 'settings-row'; const copy = node('div'); copy.className = 'row-copy'; copy.append(node('strong', entry.title), node('small', 'Availability unknown'));
      if (entry.resource.kind === capabilities.children?.kind) {
        const browse = button(capabilities.children.label, () => { this.parent = this.frame; void this.load({ parent: entry.resource }, capabilities.children!.heading + ' ' + entry.title); }); browse.disabled = this.loading || this.saving; copy.append(browse);
      }
      const already = provider.streams.some(stream => samePublicResource(stream.resource, entry.resource));
      const add = button(already ? '✓' : '+', () => this.save(entry)); add.setAttribute('aria-label', 'Add ' + entry.title); add.disabled = already || provider.streams.length >= 32 || this.loading || this.saving;
      row.append(copy, add); container.append(row);
    }
    if (frame?.cursor) { const more = button('More items', () => { void this.load(frame.query, frame.title, true); }); more.disabled = this.loading || this.saving; container.append(more); }
  }
}
