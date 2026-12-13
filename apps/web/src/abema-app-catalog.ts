import type { AppResource, AppStream } from './app-config';
import { localPublicLink } from './app-public-links';
import { abemaAppExact } from './abema-app-json';

export type AbemaAppChannelEntry = Omit<AppStream, 'id'>;
export type AbemaAppChannelQuery = { collection: 'channels' } | { search: string };
export interface AbemaAppChannelPage { entries: AbemaAppChannelEntry[]; cursor?: string }
export type AbemaAppChannelFailure = 'INVALID_INPUT' | 'INVALID_RESPONSE' | 'RESPONSE_LIMIT' | 'POLICY_REFUSED' |
  'CANCELLED' | 'TIME_LIMIT_REACHED' | 'NETWORK_FAILED' | 'CLEANUP_FAILED' | 'NOT_FOUND' | 'RATE_LIMITED';
export class AbemaAppChannelError extends Error {
  constructor(readonly category: AbemaAppChannelFailure, readonly httpStatus?: number, readonly retryAtEpochMs?: number) {
    super('ABEMA channels unavailable.'); this.name = 'AbemaAppChannelError';
  }
}
function fail(category: AbemaAppChannelFailure): never { throw new AbemaAppChannelError(category); }

// The channel list is read by the shared core (#991), as on Android, which
// also builds its request URL (#1300), decides what its status means, which
// channels a search lists, the listing's 20-channel pages and a lookup's
// channel (AbemaChannelCatalog.kt).
// abema-app-series.ts also loads it to classify a refused metadata read.
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type AbemaChannelCore = Pick<Core, 'abemaChannelLookupId' | 'abemaChannelPage' | 'abemaChannelSearch' | 'abemaChannelStatusPlan' |
  'abemaChannels' | 'abemaIdentityValid' | 'abemaJsonContentType' | 'abemaMetadataReadFailure' | 'abemaRequestLimits' | 'abemaRequestUrl' | 'abemaResponseLimits' |
  'abemaRetryAtMs' | 'catalogRetryAtMs' | 'catalogSearchQuery' | 'playbackLimits'>;
let loadingCore: Promise<AbemaChannelCore> | undefined, loadedCore: AbemaChannelCore | undefined;
export function loadAbemaChannelCore(): Promise<AbemaChannelCore> {
  const loading = loadingCore ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return loadedCore = core;
  })();
  loading.catch(() => { if (loadingCore === loading) loadingCore = undefined; });
  return loading;
}

// Discard every provider field except the public channel identity and name.
// Membership establishes neither live state nor region/account entitlement.
// A refusal carries nothing from the body.
export function parseAbemaAppChannels(core: AbemaChannelCore, body: string): AbemaAppChannelEntry[] {
  if (typeof body !== 'string') fail('INVALID_RESPONSE');
  let channels: ReturnType<Core['abemaChannels']>;
  try { channels = core.abemaChannels(body); } catch (error) {
    fail((error as { detail?: { kind?: unknown } }).detail?.kind === 'responseLimit' ? 'RESPONSE_LIMIT' : 'INVALID_RESPONSE');
  }
  return channels.map(({ id, name }) => ({ resource: { kind: 'channel', identity: id, intent: 'CHANNEL' }, title: name, availability: 'UNKNOWN' }));
}
interface Active {
  controller: AbortController;
  response?: Response;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  cancellation?: Promise<void>;
}
const retained = new Set<Active>();

// One owner-local public catalogue. No provider cookies, account object, grant,
// playback token or route authority enters this adapter.
export class AbemaAppCatalog {
  private closed = false;
  private poisoned = false;
  private active?: Active;
  private snapshot?: { search?: string; entries: AbemaAppChannelEntry[]; offset: number; cursor: string };
  // The page's fetch, bound: called as this.fetcher, an unbound fetch throws
  // "Illegal invocation" before any request is sent.
  constructor(private readonly fetcher: typeof fetch = fetch.bind(globalThis)) {}
  private check(signal?: AbortSignal): void {
    if (this.poisoned) fail('CLEANUP_FAILED');
    if (this.closed || signal?.aborted) fail('CANCELLED');
  }
  private async cancel(active: Active): Promise<void> {
    if (!active.reader && !active.response?.body) return;
    active.cancellation ??= Promise.resolve().then(async () => {
      if (active.reader) await active.reader.cancel(); else await active.response!.body!.cancel();
    }).catch(() => { this.poisoned = true; retained.add(active); fail('CLEANUP_FAILED'); });
    return active.cancellation;
  }
  private async channels(signal?: AbortSignal): Promise<AbemaAppChannelEntry[]> {
    // The core's catalog request limit bounds the request; a core that cannot
    // load fails it as the request itself would.
    if (!loadedCore) { this.check(signal); await loadAbemaChannelCore().catch(() => fail('NETWORK_FAILED')); }
    const limitMs = loadedCore!.playbackLimits().catalogRequestMs;
    this.check(signal); if (this.active) fail('POLICY_REFUSED');
    const active: Active = { controller: new AbortController() }; this.active = active;
    let timedOut = false;
    const started = performance.now(), timer = setTimeout(() => { timedOut = true; active.controller.abort(); }, limitMs);
    const callerAbort = () => active.controller.abort(); signal?.addEventListener('abort', callerAbort, { once: true });
    const check = () => {
      if (timedOut || performance.now() - started >= limitMs || performance.now() < started) fail('TIME_LIMIT_REACHED');
      this.check(signal); if (active.controller.signal.aborted) fail('CANCELLED');
    };
    const abort = () => { void this.cancel(active).catch(() => {}); };
    active.controller.signal.addEventListener('abort', abort, { once: true });
    // Keep ownership until the actual fetch/body cleanup settles, even if an
    // injected transport ignores cancellation and the caller returns earlier.
    const work = Promise.resolve().then(async () => {
      try {
        // Once loaded, the core is used without waiting, so the request starts as before.
        const core = loadedCore ?? await loadAbemaChannelCore(), maximum = core.abemaResponseLimits().responseBytes;
        const endpoint = core.abemaRequestUrl({ kind: 'channels' });
        check(); if (endpoint === null) fail('POLICY_REFUSED');
        const response = active.response = await this.fetcher(endpoint, { method: 'GET', credentials: 'omit', redirect: 'error',
          cache: 'no-store', mode: 'cors', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }, signal: active.controller.signal });
        check();
        if (response.url !== endpoint || response.redirected || ['opaque', 'opaqueredirect'].includes(response.type)) fail('POLICY_REFUSED');
        // The core's Retry-After rule; without a usable value, a minute.
        const now = Date.now(), plan = core.abemaChannelStatusPlan(response.status,
          response.status === 429 ? core.abemaRetryAtMs(response.headers.get('retry-after'), now) : null, now);
        if (plan.kind === 'failed' && plan.failure === 'rateLimited') throw new AbemaAppChannelError('RATE_LIMITED', 429, plan.retryAtMs ?? undefined);
        if (plan.kind === 'failed') throw new AbemaAppChannelError('NETWORK_FAILED', response.status >= 100 && response.status <= 599 ? response.status : undefined);
        if (!core.abemaJsonContentType(response.headers.get('content-type')) || !response.body) fail('INVALID_RESPONSE');
        const rawLength = response.headers.get('content-length'); let length = -1;
        if (rawLength !== null) {
          if (!/^(?:-1|[0-9]+)$/.test(rawLength)) fail('INVALID_RESPONSE'); length = Number(rawLength);
          if (length > maximum) fail('RESPONSE_LIMIT'); if (!Number.isSafeInteger(length) || length === 0) fail('INVALID_RESPONSE');
        }
        const reader = active.reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
        for (;;) {
          check(); const part = await reader.read(); check(); if (part.done) break;
          bytes += part.value.byteLength; if (bytes > maximum) fail('RESPONSE_LIMIT'); chunks.push(part.value);
        }
        // Fetch exposes decoded bytes but may retain the compressed wire length.
        // The decoded byte cap remains mandatory for every content encoding.
        const encoding = response.headers.get('content-encoding');
        if ((!encoding || encoding.toLowerCase() === 'identity') && length >= 0 && length !== bytes) fail('INVALID_RESPONSE');
        const joined = new Uint8Array(bytes); let offset = 0;
        for (const part of chunks) { joined.set(part, offset); offset += part.byteLength; }
        let body: string; try { body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(joined); } catch { fail('INVALID_RESPONSE'); }
        const entries = parseAbemaAppChannels(core, body); check(); return entries;
      } catch (error) {
        if (error instanceof AbemaAppChannelError) throw error;
        check(); fail('NETWORK_FAILED');
      } finally {
        try { await this.cancel(active); active.reader?.releaseLock(); }
        catch { this.poisoned = true; retained.add(active); fail('CLEANUP_FAILED'); }
      }
    }).finally(() => {
      clearTimeout(timer); signal?.removeEventListener('abort', callerAbort); active.controller.signal.removeEventListener('abort', abort);
      if (this.active === active && !this.poisoned) this.active = undefined;
      if (!this.poisoned) retained.delete(active);
    });
    void work.catch(() => {});
    return new Promise((resolve, reject) => {
      const cancelled = () => { retained.add(active); reject(new AbemaAppChannelError(timedOut ? 'TIME_LIMIT_REACHED' : 'CANCELLED')); };
      active.controller.signal.addEventListener('abort', cancelled, { once: true });
      work.then(resolve, reject).finally(() => active.controller.signal.removeEventListener('abort', cancelled));
      if (active.controller.signal.aborted) cancelled();
    });
  }
  async browse(query: AbemaAppChannelQuery, cursor?: string, signal?: AbortSignal): Promise<AbemaAppChannelPage> {
    this.check(signal);
    if (!abemaAppExact(query, ['collection']) && !abemaAppExact(query, ['search'])) fail('INVALID_INPUT');
    const core = loadedCore ?? await loadAbemaChannelCore(); this.check(signal);
    let search: string | undefined;
    if ('search' in query) {
      const accepted = typeof query.search === 'string' ? core.catalogSearchQuery(query.search) : null;
      if (accepted === null) fail('INVALID_INPUT');
      search = accepted;
    } else if (query.collection !== 'channels') fail('INVALID_INPUT');
    // A page from `offset`, with a continuation when more follow.
    const slice = (entries: AbemaAppChannelEntry[], offset: number) => core.abemaChannelPage(offset, entries.length) ?? fail('INVALID_RESPONSE');
    if (cursor !== undefined) {
      const saved = this.snapshot;
      if (!saved || saved.cursor !== cursor || saved.search !== search) fail('INVALID_INPUT');
      const page = slice(saved.entries, saved.offset), entries = structuredClone(saved.entries.slice(saved.offset, page.end)); saved.offset = page.end;
      if (page.more) saved.cursor = crypto.randomUUID(); else this.snapshot = undefined;
      return { entries, ...(this.snapshot ? { cursor: this.snapshot.cursor } : {}) };
    }
    this.snapshot = undefined;
    const channels = await this.channels(signal);
    const entries = core.abemaChannelSearch(channels.map(entry => ({ id: entry.resource.identity, name: entry.title })), search ?? null).map(index => channels[index]);
    this.check(signal);
    const page = slice(entries, 0);
    if (page.more) this.snapshot = { search, entries, offset: page.end, cursor: crypto.randomUUID() };
    return { entries: structuredClone(entries.slice(0, page.end)), ...(this.snapshot ? { cursor: this.snapshot.cursor } : {}) };
  }
  async lookup(input: string, signal?: AbortSignal): Promise<AbemaAppChannelEntry> {
    this.check(signal); this.snapshot = undefined;
    if (typeof input !== 'string') fail('INVALID_INPUT');
    const imported = await localPublicLink('abema', input); this.check(signal);
    const core = loadedCore ?? await loadAbemaChannelCore(); this.check(signal);
    const identity = core.abemaChannelLookupId(input, imported?.resource.kind === 'channel' ? imported.resource.identity : null);
    if (identity === null) fail('INVALID_INPUT');
    const found = (await this.channels(signal)).find(entry => entry.resource.identity === identity); this.check(signal);
    if (found) return found;
    if (imported?.resource.kind === 'channel') return imported;
    fail('NOT_FOUND');
  }
  async refresh(resource: AppResource, signal?: AbortSignal): Promise<AbemaAppChannelEntry> {
    this.check(signal); this.snapshot = undefined;
    const core = loadedCore ?? await loadAbemaChannelCore(); this.check(signal);
    // The channel by the shared core's identity grammar (#1554).
    if (!abemaAppExact(resource, ['kind', 'identity', 'intent']) || resource.kind !== 'channel' || resource.intent !== 'CHANNEL' ||
      typeof resource.identity !== 'string' || !core.abemaIdentityValid('channel', resource.identity)) fail('INVALID_INPUT');
    const found = (await this.channels(signal)).find(entry => entry.resource.identity === resource.identity); this.check(signal);
    if (!found) fail('NOT_FOUND'); return found;
  }
  close(): void {
    this.closed = true; this.snapshot = undefined;
    if (this.active) { retained.add(this.active); this.active.controller.abort(); }
  }
}
