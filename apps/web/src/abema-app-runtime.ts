import { abemaAppExact, abemaAppJson } from './abema-app-json';
import type { AbemaAppWorkerHost } from './abema-app-worker-host';

export const ABEMA_APP_PINS = [
  ['application.js', 1801875, '1fa2860d7ec94db123ce7e8f321b4de9b4663dd1733410757d4f1559bba35e73'],
  ['support.js', 326334, 'eefb65e83c3fb1f82af5ce599f154c6e422bd7d3dab2aaa19c3ac9b5425e8412'],
  ['legacy.js', 18618, 'aabc84d2af5da5ccd259fee7d28df295eb5e40f43d66e2b235db9d40b6747b41'],
  ['utilities.js', 186525, '24ec3275b74ebc9bca669255a121bb182944a6b5466ae21ba312752cf7d04da8'],
] as const;
export const ABEMA_APP_STATIC_PINS = [...ABEMA_APP_PINS,
  ['dash.js', 617926, '988f8bc1a196ae74faf5c9650ddce0d1104c4816a663e9ab534c6b2a1c87cab8'] as const] as const;
export interface AbemaAppRuntimeOptions { signal: AbortSignal; deadlineMs: number; fetch?: typeof fetch }
const refused = () => Error('ABEMA runtime unavailable.');

async function readPinned(fetcher: typeof fetch, root: URL, pin: readonly [string, number, string], signal: AbortSignal, active: () => void): Promise<ArrayBuffer> {
  const [name, size, digest] = pin; active();
  const response = await fetcher(new URL(name, root), { credentials: 'omit', redirect: 'error', cache: 'no-store', signal });
  active(); if (response.status !== 200 || response.redirected || !response.body) throw refused();
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
  const abort = () => { void reader.cancel().catch(() => {}); }; signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      const next = await reader.read(); active(); if (next.done) break;
      length += next.value.length; if (length > size || chunks.length >= 4096) throw refused(); chunks.push(next.value);
    }
  } finally { signal.removeEventListener('abort', abort); await reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (length !== size) throw refused();
  const bytes = new Uint8Array(length); let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); active();
  if ([...hash].map(value => value.toString(16).padStart(2, '0')).join('') !== digest) throw refused();
  return bytes.buffer;
}

// The desktop shell serves the same build from its own secure app scheme.
const APP_PROTOCOLS = ['https:', 'http:', 'tachiai:'];

// Public static capability only. This performs no provider operation and does
// not imply account, route, CORS, entitlement or playback availability.
export async function abemaAppRuntimeAvailable(options: { signal: AbortSignal; fetch?: typeof fetch }): Promise<boolean> {
  const life = new AbortController(), signal = AbortSignal.any([options.signal, life.signal]);
  const deadline = performance.now() + 15000, timer = setTimeout(() => life.abort(), 15000);
  try {
    if (!isSecureContext || !APP_PROTOCOLS.includes(location.protocol)) throw refused();
    const active = () => { if (signal.aborted || performance.now() >= deadline) throw refused(); }; active();
    const root = new URL(import.meta.env.BASE_URL + 'abema-app-runtime/', location.origin), fetcher = options.fetch ?? fetch.bind(window);
    const response = await fetcher(new URL('manifest.json', root), { credentials: 'omit', redirect: 'error', cache: 'no-store', signal });
    active(); if (response.status !== 200 || response.redirected) throw refused();
    const manifest = abemaAppJson(await abemaAppBody(response, 2048, signal), 2048);
    if (JSON.stringify(manifest) !== JSON.stringify({ schema: 1, pins: ABEMA_APP_STATIC_PINS.map(([name, size, sha256]) => ({ name, size, sha256 })) })) throw refused();
    for (const pin of ABEMA_APP_STATIC_PINS) new Uint8Array(await readPinned(fetcher, root, pin, signal, active)).fill(0);
    active(); return true;
  } catch { return false; } finally { clearTimeout(timer); life.abort(); }
}

export async function abemaAppBody(response: Response, maximum: number, signal: AbortSignal): Promise<string> {
  if (!response.body || signal.aborted) throw refused();
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      const next = await reader.read(); if (signal.aborted) throw refused(); if (next.done) break;
      size += next.value.byteLength; if (size > maximum || chunks.length >= 4096) throw refused(); chunks.push(next.value);
    }
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally { signal.removeEventListener('abort', abort); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// One source-attempt lifetime. Public chunk bytes may be reused across its
// fresh computation workers; no guest/user/license value enters persistent data.
export class AbemaAppRuntime {
  readonly signal: AbortSignal;
  private readonly life = new AbortController();
  private readonly fetch: typeof fetch;
  private readonly frame: HTMLIFrameElement;
  private readonly artifacts: Array<{ name: string; bytes: ArrayBuffer }> = [];
  private readonly jobs = new Set<{ stop(): void }>();
  private readonly timer: ReturnType<typeof setTimeout>;
  private host?: AbemaAppWorkerHost;
  private hostDocument?: Document;
  private closed = false;
  private readonly deadline: number;
  private readonly externalAbort = () => this.close();

  private constructor(private readonly options: AbemaAppRuntimeOptions) {
    const now = performance.now();
    if (!Number.isFinite(options.deadlineMs) || options.deadlineMs <= now || options.deadlineMs > now + 120000 ||
        options.signal.aborted || !isSecureContext || !APP_PROTOCOLS.includes(location.protocol)) throw refused();
    this.deadline = options.deadlineMs; this.fetch = options.fetch ?? fetch.bind(window);
    this.signal = AbortSignal.any([this.life.signal, options.signal]);
    this.frame = document.createElement('iframe'); this.frame.hidden = true; this.frame.title = 'ABEMA computation owner';
    this.timer = setTimeout(() => this.close(), Math.max(1, this.deadline - now));
    options.signal.addEventListener('abort', this.externalAbort, { once: true });
  }
  static async create(options: AbemaAppRuntimeOptions): Promise<AbemaAppRuntime> {
    const runtime = new AbemaAppRuntime(options);
    try { await runtime.prepare(); runtime.active(); return runtime; } catch { runtime.close(); throw refused(); }
  }
  private active(): void {
    if (this.closed || this.signal.aborted || performance.now() >= this.deadline) throw refused();
    if (this.host && (!this.frame.isConnected || this.frame.contentDocument !== this.hostDocument ||
      this.frame.contentWindow?.abemaAppWorkerHost !== this.host)) throw refused();
  }
  private async prepare(): Promise<void> {
    const root = new URL(import.meta.env.BASE_URL, location.origin);
    for (const pin of ABEMA_APP_PINS) {
      // Provider source stays unchanged bytes through both integrity checks.
      const bytes = await readPinned(this.fetch, new URL('abema-app-runtime/', root), pin, this.signal, () => this.active());
      this.artifacts.push({ name: pin[0], bytes });
    }
    const url = new URL('abema-app-worker-host.html', root).href;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        this.signal.removeEventListener('abort', aborted); this.frame.removeEventListener('load', loaded);
        this.frame.removeEventListener('error', failed); error ? reject(error) : resolve();
      };
      const aborted = () => finish(refused()), failed = () => finish(refused());
      const loaded = () => {
        try {
          const host = this.frame.contentWindow?.abemaAppWorkerHost, doc = this.frame.contentDocument;
          if (!doc || doc.URL !== url || !host || !Object.isFrozen(host) || typeof host.createWorker !== 'function') throw refused();
          this.host = host; this.hostDocument = doc; finish();
        } catch { finish(refused()); }
      };
      this.signal.addEventListener('abort', aborted, { once: true }); this.frame.addEventListener('load', loaded);
      this.frame.addEventListener('error', failed); this.frame.src = url; document.body.append(this.frame);
    });
  }
  async run(phase: 'guest' | 'metadata' | 'selection', input: unknown): Promise<unknown> {
    this.active(); if (!this.host || this.jobs.size) throw refused();
    if (new TextEncoder().encode(JSON.stringify(input)).byteLength > 2 * 1024 * 1024) throw refused();
    const worker = this.host.createWorker(), id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value?: unknown, error?: Error) => {
        if (settled) return; settled = true;
        worker.terminate(); worker.onmessage = worker.onerror = worker.onmessageerror = null;
        this.signal.removeEventListener('abort', job.stop); this.jobs.delete(job);
        error ? reject(error) : resolve(value);
      };
      const job = { stop: () => finish(undefined, refused()) }; this.jobs.add(job);
      worker.onerror = event => { event.preventDefault(); finish(undefined, refused()); };
      worker.onmessageerror = () => finish(undefined, refused());
      worker.onmessage = event => {
        try {
          this.active();
          if (typeof event.data !== 'string') throw refused();
          // This worker belongs to the child host realm. A bounded JSON wire
          // avoids adopting that realm's object prototypes or raw payloads.
          const value = abemaAppJson(event.data, 65536);
          if (abemaAppExact(value, ['id', 'outcome', 'reason']) && value.id === id && value.outcome === 'REFUSED' &&
            ['INPUT', 'INTEGRITY', 'GLOBALS', 'REGISTRATION', 'FACTORY', 'GUEST_DTO', 'SOURCE'].includes(value.reason as string)) {
            finish(undefined, Object.assign(refused(), { abemaStage: value.reason })); return;
          }
          if (!abemaAppExact(value, ['id', 'outcome', 'wire']) || value.id !== id || value.outcome !== 'READY' || typeof value.wire !== 'string') throw refused();
          finish(abemaAppJson(value.wire, 32768));
        } catch { finish(undefined, refused()); }
      };
      this.signal.addEventListener('abort', job.stop, { once: true });
      try { worker.postMessage({ id, phase, input, artifacts: this.artifacts.map(item => ({ name: item.name, bytes: item.bytes.slice(0) })) }); }
      catch { finish(undefined, refused()); }
    });
  }
  close(): void {
    if (this.closed) return; this.closed = true; this.life.abort(); clearTimeout(this.timer);
    this.options.signal.removeEventListener('abort', this.externalAbort);
    for (const job of [...this.jobs]) job.stop(); this.jobs.clear();
    for (const artifact of this.artifacts) new Uint8Array(artifact.bytes).fill(0); this.artifacts.length = 0;
    this.frame.remove(); this.host = undefined; this.hostDocument = undefined;
  }
}
