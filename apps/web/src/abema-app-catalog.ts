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
const endpoint = 'https://api.abema.io/v1/channels';
const maximum = 512 * 1024, limit = 500;
const channelId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
const title = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(value);
function fail(category: AbemaAppChannelFailure): never { throw new AbemaAppChannelError(category); }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// Native Channels preflight: strict JSON, duplicate decoded keys, valid Unicode,
// at most 32 nested levels and 16,000 values including ignored metadata.
function channelJson(body: string): unknown {
  let cursor = 0, values = 0;
  const space = () => { while (cursor < body.length && /[\x20\t\r\n]/.test(body[cursor])) cursor++; };
  const string = (): string => {
    const start = cursor++;
    while (cursor < body.length) {
      const character = body[cursor++];
      if (character === '\\') cursor++;
      else if (character === '"') {
        const value: string = JSON.parse(body.slice(start, cursor));
        for (let index = 0; index < value.length; index++) {
          const code = value.charCodeAt(index);
          if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(++index); if (!(next >= 0xdc00 && next <= 0xdfff)) fail('INVALID_RESPONSE'); }
          else if (code >= 0xdc00 && code <= 0xdfff) fail('INVALID_RESPONSE');
        }
        return value;
      }
    }
    fail('INVALID_RESPONSE');
  };
  const visit = (depth: number): void => {
    if (++values > 16000 || depth > 32) fail('INVALID_RESPONSE'); space();
    if (body[cursor] === '"') { string(); return; }
    if (body[cursor] === '{' || body[cursor] === '[') {
      const object = body[cursor++] === '{', end = object ? '}' : ']', keys = new Set<string>();
      space(); if (body[cursor] === end) { cursor++; return; }
      for (;;) {
        space();
        if (object) {
          if (body[cursor] !== '"') fail('INVALID_RESPONSE');
          const key = string(); if (keys.has(key)) fail('INVALID_RESPONSE'); keys.add(key);
          space(); if (body[cursor++] !== ':') fail('INVALID_RESPONSE');
        }
        visit(depth + 1); space(); if (body[cursor] === end) { cursor++; return; }
        if (body[cursor++] !== ',') fail('INVALID_RESPONSE');
      }
    }
    const scalar = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(body.slice(cursor));
    if (!scalar) fail('INVALID_RESPONSE'); cursor += scalar[0].length;
  };
  visit(0); space(); if (cursor !== body.length) fail('INVALID_RESPONSE'); return JSON.parse(body);
}

// Discard every provider field except the public channel identity and name.
// Membership establishes neither live state nor region/account entitlement.
export function parseAbemaAppChannels(body: string): AbemaAppChannelEntry[] {
  if (typeof body !== 'string') fail('INVALID_RESPONSE');
  if (body.length > maximum || new TextEncoder().encode(body).byteLength > maximum) fail('RESPONSE_LIMIT');
  let value: unknown;
  try { value = channelJson(body); } catch { fail('INVALID_RESPONSE'); }
  if (!record(value) || !Array.isArray(value.channels)) fail('INVALID_RESPONSE');
  if (value.channels.length > limit) fail('RESPONSE_LIMIT');
  const seen = new Set<string>();
  return value.channels.map(row => {
    if (!record(row) || !channelId(row.id) || seen.has(row.id) || !title(row.name) || !row.name.trim()) fail('INVALID_RESPONSE');
    seen.add(row.id);
    return { resource: { kind: 'channel', identity: row.id, intent: 'CHANNEL' }, title: row.name.trim(), availability: 'UNKNOWN' };
  });
}
function jsonContentType(value: string | null): boolean {
  if (value === null || value.length > 128) return false;
  const parts = value.split(';');
  return parts.length >= 1 && parts.length <= 2 && parts[0].trim().toLowerCase() === 'application/json' &&
    (parts.length === 1 || /^charset\s*=\s*(?:utf-?8|"utf-?8")$/i.test(parts[1].trim()));
}
function retryAt(response: Response): number {
  const now = Date.now(), header = response.headers.get('retry-after');
  if (header !== null && header.length <= 128) {
    const value = header.trim();
    if (/^[0-9]{1,19}$/.test(value)) return now + Number(BigInt(value) > 86400n ? 86400n : BigInt(value)) * 1000;
    if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), /.test(value)) {
      const parsed = Date.parse(value); if (Number.isFinite(parsed)) return Math.max(now, Math.min(now + 86400000, parsed));
    }
  }
  return now + 60000;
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
  constructor(private readonly fetcher: typeof fetch = fetch) {}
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
    this.check(signal); if (this.active) fail('POLICY_REFUSED');
    const active: Active = { controller: new AbortController() }; this.active = active;
    let timedOut = false;
    const started = performance.now(), timer = setTimeout(() => { timedOut = true; active.controller.abort(); }, 30000);
    const callerAbort = () => active.controller.abort(); signal?.addEventListener('abort', callerAbort, { once: true });
    const check = () => {
      if (timedOut || performance.now() - started >= 30000 || performance.now() < started) fail('TIME_LIMIT_REACHED');
      this.check(signal); if (active.controller.signal.aborted) fail('CANCELLED');
    };
    const abort = () => { void this.cancel(active).catch(() => {}); };
    active.controller.signal.addEventListener('abort', abort, { once: true });
    // Keep ownership until the actual fetch/body cleanup settles, even if an
    // injected transport ignores cancellation and the caller returns earlier.
    const work = Promise.resolve().then(async () => {
      try {
        check();
        const response = active.response = await this.fetcher(endpoint, { method: 'GET', credentials: 'omit', redirect: 'error',
          cache: 'no-store', mode: 'cors', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }, signal: active.controller.signal });
        check();
        if (response.url !== endpoint || response.redirected || ['opaque', 'opaqueredirect'].includes(response.type)) fail('POLICY_REFUSED');
        if (response.status === 429) throw new AbemaAppChannelError('RATE_LIMITED', 429, retryAt(response));
        if (response.status !== 200) throw new AbemaAppChannelError('NETWORK_FAILED', response.status >= 100 && response.status <= 599 ? response.status : undefined);
        if (!jsonContentType(response.headers.get('content-type')) || !response.body) fail('INVALID_RESPONSE');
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
        const entries = parseAbemaAppChannels(body); check(); return entries;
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
    let search: string | undefined;
    if ('search' in query) {
      if (typeof query.search !== 'string' || query.search.length > 160 || !query.search.trim() || /[\p{Cc}\p{Cf}]/u.test(query.search)) fail('INVALID_INPUT');
      search = query.search.trim();
    } else if (query.collection !== 'channels') fail('INVALID_INPUT');
    if (cursor !== undefined) {
      const saved = this.snapshot;
      if (!saved || saved.cursor !== cursor || saved.search !== search) fail('INVALID_INPUT');
      const entries = structuredClone(saved.entries.slice(saved.offset, saved.offset + 20)); saved.offset += entries.length;
      if (saved.offset < saved.entries.length) saved.cursor = crypto.randomUUID(); else this.snapshot = undefined;
      return { entries, ...(this.snapshot ? { cursor: this.snapshot.cursor } : {}) };
    }
    this.snapshot = undefined;
    const entries = (await this.channels(signal)).filter(entry => search === undefined || entry.title.toLowerCase().includes(search.toLowerCase()) || entry.resource.identity.toLowerCase().includes(search.toLowerCase()));
    this.check(signal);
    if (entries.length > 20) this.snapshot = { search, entries, offset: 20, cursor: crypto.randomUUID() };
    return { entries: structuredClone(entries.slice(0, 20)), ...(this.snapshot ? { cursor: this.snapshot.cursor } : {}) };
  }
  async lookup(input: string, signal?: AbortSignal): Promise<AbemaAppChannelEntry> {
    this.check(signal); this.snapshot = undefined;
    if (typeof input !== 'string') fail('INVALID_INPUT');
    const imported = await localPublicLink('abema', input); this.check(signal);
    const identity = imported?.resource.kind === 'channel' ? imported.resource.identity : input.replace(/^ +| +$/g, '');
    if (!channelId(identity)) fail('INVALID_INPUT');
    const found = (await this.channels(signal)).find(entry => entry.resource.identity === identity); this.check(signal);
    if (found) return found;
    if (imported?.resource.kind === 'channel') return imported;
    fail('NOT_FOUND');
  }
  async refresh(resource: AppResource, signal?: AbortSignal): Promise<AbemaAppChannelEntry> {
    this.check(signal); this.snapshot = undefined;
    if (!abemaAppExact(resource, ['kind', 'identity', 'intent']) || resource.kind !== 'channel' || resource.intent !== 'CHANNEL' || !channelId(resource.identity)) fail('INVALID_INPUT');
    const found = (await this.channels(signal)).find(entry => entry.resource.identity === resource.identity); this.check(signal);
    if (!found) fail('NOT_FOUND'); return found;
  }
  close(): void {
    this.closed = true; this.snapshot = undefined;
    if (this.active) { retained.add(this.active); this.active.controller.abort(); }
  }
}
