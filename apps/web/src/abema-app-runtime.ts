import { abemaAppExact, abemaAppJson } from './abema-app-json';
import { ABEMA_APP_PINS, ABEMA_APP_STATIC_PINS } from './abema-bundles';
import { awaitProviderFrame, providerFrameOrigin, type ProviderFramePort } from './provider-frame-channel';
import { ABEMA_WORKER_STAGES } from './playback-failure';

export { ABEMA_APP_PINS, ABEMA_APP_STATIC_PINS };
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
    if (!isSecureContext || !APP_PROTOCOLS.includes(location.protocol) || !providerFrameOrigin('abema')) throw refused();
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
// The workers run inside a host frame at ABEMA's own origin, reached only
// through its port, so provider code never shares the app origin.
export class AbemaAppRuntime {
  readonly signal: AbortSignal;
  private readonly life = new AbortController();
  private readonly fetch: typeof fetch;
  private readonly frame: HTMLIFrameElement;
  private readonly artifacts: Array<{ name: string; bytes: ArrayBuffer }> = [];
  private readonly jobs = new Set<{ stop(): void }>();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly origin: string;
  private port?: ProviderFramePort;
  private closed = false;
  private readonly deadline: number;
  private readonly externalAbort = () => this.close();

  private constructor(private readonly options: AbemaAppRuntimeOptions) {
    const now = performance.now();
    if (!Number.isFinite(options.deadlineMs) || options.deadlineMs <= now || options.deadlineMs > now + 120000 ||
        options.signal.aborted || !isSecureContext || !APP_PROTOCOLS.includes(location.protocol)) throw refused();
    const origin = providerFrameOrigin('abema'); if (!origin) throw refused(); this.origin = origin;
    this.deadline = options.deadlineMs; this.fetch = options.fetch ?? fetch.bind(window);
    this.signal = AbortSignal.any([this.life.signal, options.signal]);
    this.frame = document.createElement('iframe'); this.frame.hidden = true; this.frame.title = 'ABEMA computation owner';
    // Provider code may run scripts but never navigate, open or submit anything.
    // It keeps its own origin, which is already separate from the app's.
    this.frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    this.timer = setTimeout(() => this.close(), Math.max(1, this.deadline - now));
    options.signal.addEventListener('abort', this.externalAbort, { once: true });
  }
  static async create(options: AbemaAppRuntimeOptions): Promise<AbemaAppRuntime> {
    const runtime = new AbemaAppRuntime(options);
    try { await runtime.prepare(); runtime.active(); return runtime; } catch { runtime.close(); throw refused(); }
  }
  private active(): void {
    if (this.closed || this.signal.aborted || performance.now() >= this.deadline) throw refused();
    if (this.port && (!this.frame.isConnected || !this.port.open)) throw refused();
  }
  private async prepare(): Promise<void> {
    const root = new URL(import.meta.env.BASE_URL, location.origin);
    for (const pin of ABEMA_APP_PINS) {
      // Provider source stays unchanged bytes through both integrity checks.
      const bytes = await readPinned(this.fetch, new URL('abema-app-runtime/', root), pin, this.signal, () => this.active());
      this.artifacts.push({ name: pin[0], bytes });
    }
    const url = new URL('abema-app-worker-host.html', new URL(import.meta.env.BASE_URL, this.origin)).href;
    const connected = awaitProviderFrame(this.frame, this.origin, this.signal);
    this.frame.src = url; document.body.append(this.frame);
    this.port = await connected;
  }
  async run(phase: 'guest' | 'metadata' | 'selection' | 'live' | 'length', input: unknown): Promise<unknown> {
    this.active(); const port = this.port; if (!port || this.jobs.size) throw refused();
    if (new TextEncoder().encode(JSON.stringify(input)).byteLength > 2 * 1024 * 1024) throw refused();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value?: unknown, error?: Error) => {
        if (settled) return; settled = true;
        this.signal.removeEventListener('abort', job.stop); this.jobs.delete(job);
        error ? reject(error) : resolve(value);
      };
      const job = { stop: () => { port.send('cancel'); finish(undefined, refused()); } }; this.jobs.add(job);
      const received = (data: unknown) => {
        try {
          this.active();
          if (typeof data !== 'string') throw refused();
          // The reply crosses from ABEMA's frame origin. A bounded JSON wire
          // avoids adopting that realm's objects or raw payloads.
          const value = abemaAppJson(data, 65536);
          if (abemaAppExact(value, ['id', 'outcome', 'reason']) && value.id === id && value.outcome === 'REFUSED' &&
            (ABEMA_WORKER_STAGES as readonly unknown[]).includes(value.reason)) {
            finish(undefined, Object.assign(refused(), { abemaStage: value.reason })); return;
          }
          if (!abemaAppExact(value, ['id', 'outcome', 'wire']) || value.id !== id || value.outcome !== 'READY' || typeof value.wire !== 'string') throw refused();
          finish(abemaAppJson(value.wire, 32768));
        } catch { finish(undefined, refused()); }
      };
      this.signal.addEventListener('abort', job.stop, { once: true });
      const artifacts = this.artifacts.map(item => ({ name: item.name, bytes: item.bytes.slice(0) }));
      port.call('run', { id, phase, input, artifacts }, artifacts.map(item => item.bytes))
        .then(received, () => finish(undefined, refused()));
    });
  }
  close(): void {
    if (this.closed) return; this.closed = true; this.life.abort(); clearTimeout(this.timer);
    this.options.signal.removeEventListener('abort', this.externalAbort);
    for (const job of [...this.jobs]) job.stop(); this.jobs.clear();
    for (const artifact of this.artifacts) new Uint8Array(artifact.bytes).fill(0); this.artifacts.length = 0;
    this.port?.close(); this.port = undefined; this.frame.remove();
  }
}
