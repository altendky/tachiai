// ABEMA's pinned public runtime files (#886), fetched at run time the way
// Android fetches its public bundles (AbemaPublicBundleHttp and
// AbemaPublicBundleCache), so no build ships ABEMA's code. Main fetches each
// file from its own pinned URL through ABEMA's route, verifies its exact size
// and SHA-256, keeps it in a cache under the profile directory, and serves
// only verified bytes at abema-app-runtime/, the same files and capability
// manifest that apps/web/scripts/prepare-abema-app-runtime.mjs publishes.
// Nothing here imports Electron at run time, so it is unit-tested directly.
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientRequest, ClientRequestConstructorOptions, IncomingMessage } from 'electron';
import { APP_BASE, APP_ORIGIN, providerFrameOf, providerFrameOrigin } from './policy.js';
import type { ProxyLogin } from './route-manager.js';

export interface RuntimePin { name: string; url: string; size: number; sha256: string }

// The web build's core then eme bundles, in the order the prepare script
// publishes them (providers/abema/bundles.json is the source).
export const ABEMA_RUNTIME_PINS: readonly RuntimePin[] = Object.freeze([
  // abema-bundles:begin desktop-runtime-pins (generated from providers/abema/bundles.json by scripts/abema-bundle-manifest.py --write)
  { name: 'application.js', size: 1802688, sha256: '066627ea685c0a14613a5c12c3ef6477dab7ae9cc61c08e88783e75b28192641',
    url: 'https://abema.tv/assets/compat/5083be6bba2108a9.5031.js' },
  { name: 'support.js', size: 326358, sha256: '54467577627909bc5a1ab44416eeb70d7a969c0545f5fac7ae4c4c6e9e044ca1',
    url: 'https://abema.tv/assets/compat/103d5ac8e799b1bd.framework.js' },
  { name: 'legacy.js', size: 18618, sha256: '14357253b476d07fa9fa06e81cc8718375a2f79dfe022c0dc06af898dcd690e2',
    url: 'https://abema.tv/assets/compat/5c29cc3de2059175.8204.bundle.js' },
  { name: 'utilities.js', size: 186518, sha256: '712796e9983a77f4271ecbaa64172fc7eb04f562e9d792b44b7a7a01ca600482',
    url: 'https://abema.tv/assets/compat/7a062232a0d42935.9328.js' },
  { name: 'dash.js', size: 617937, sha256: '6197a79266356fb848c3852c4f12fe3c19d5af31679572aa1810a3a37f69d58a',
    url: 'https://abema.tv/assets/compat/55bace6996bf58ad.abema-dashjs.js' },
  // abema-bundles:end desktop-runtime-pins
].map(pin => Object.freeze(pin)));

// AbemaPublicBundleIdentity.maximumBytes on Android.
export const RUNTIME_MAXIMUM_BYTES = 2 * 1024 * 1024;
export const RUNTIME_DIRECTORY = 'abema-app-runtime';
export const RUNTIME_MANIFEST = 'manifest.json';
// Under the profile directory; public provider code only, never credentials,
// authorization or license data.
export const RUNTIME_CACHE = 'abema-public-bundles';
const SHA256 = /^[0-9a-f]{64}$/;
const JAVASCRIPT_TYPES = ['application/javascript', 'text/javascript', 'application/x-javascript'];

// Byte for byte the prepare script's manifest.
export const runtimeManifest = (pins: readonly RuntimePin[]) =>
  JSON.stringify({ schema: 1, pins: pins.map(({ name, size, sha256 }) => ({ name, size, sha256 })) }) + '\n';

const refused = () => Error('ABEMA runtime unavailable.');

// The exact pinned URLs and nothing else: https, abema.tv, one file under
// /assets/compat/, no port, user info, query or fragment.
export function runtimeUrlAllowed(value: string, pins: readonly RuntimePin[] = ABEMA_RUNTIME_PINS): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.href === value && url.protocol === 'https:' && url.hostname === 'abema.tv' && !url.port && !url.username &&
    !url.password && !url.search && !url.hash && /^\/assets\/compat\/[0-9a-f]{16}\.[\w.-]+\.js$/.test(url.pathname) &&
    pins.some(pin => pin.url === value);
}

function checkPins(pins: readonly RuntimePin[]): void {
  const names = new Set(pins.map(pin => pin.name)), digests = new Set(pins.map(pin => pin.sha256));
  if (!pins.length || names.size !== pins.length || digests.size !== pins.length || names.has(RUNTIME_MANIFEST) || pins.some(pin =>
    !/^[a-z]+\.js$/.test(pin.name) || !SHA256.test(pin.sha256) || !Number.isSafeInteger(pin.size) || pin.size < 1 ||
    pin.size > RUNTIME_MAXIMUM_BYTES || !runtimeUrlAllowed(pin.url, pins))) throw refused();
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const matches = (pin: RuntimePin, bytes: Uint8Array) => bytes.length === pin.size && digest(bytes) === pin.sha256;

// One response as the fetcher hands it over. Header names are lowercase.
export interface RuntimeResponse {
  status: number;
  // The URL that answered: the requested one, since redirects are refused.
  url: string;
  headers: Readonly<Record<string, string | undefined>>;
  body: AsyncIterable<Uint8Array>;
}
export type RuntimeFetch = (url: string, signal: AbortSignal) => Promise<RuntimeResponse>;

export interface RuntimeLimits { totalMs: number; idleMs: number }
// Android's: 30 s per file, 10 s without progress.
export const RUNTIME_LIMITS: RuntimeLimits = { totalMs: 30000, idleMs: 10000 };

// One pinned file, streamed with a size bound and verified. `admitted` is
// asked before the request and between chunks, so a route that stops being
// ready ends the download.
export async function downloadPinned(pin: RuntimePin, fetch: RuntimeFetch, admitted: (url: string) => boolean,
  pins: readonly RuntimePin[] = ABEMA_RUNTIME_PINS, limits: RuntimeLimits = RUNTIME_LIMITS): Promise<Buffer> {
  if (!runtimeUrlAllowed(pin.url, pins) || !admitted(pin.url)) throw refused();
  const life = new AbortController();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const touch = () => { clearTimeout(idle); idle = setTimeout(() => life.abort(), limits.idleMs); };
  const total = setTimeout(() => life.abort(), limits.totalMs);
  const active = () => { if (life.signal.aborted || !admitted(pin.url)) throw refused(); };
  try {
    touch();
    const response = await fetch(pin.url, life.signal);
    active();
    if (response.status !== 200 || response.url !== pin.url) throw refused();
    const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (!type || !JAVASCRIPT_TYPES.includes(type)) throw refused();
    // A declared length must be the pinned one, unless it counts encoded bytes.
    const encoding = response.headers['content-encoding']?.trim().toLowerCase(), declared = response.headers['content-length'];
    if (declared !== undefined && (!encoding || encoding === 'identity') && Number(declared) !== pin.size) throw refused();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body) {
      active(); touch();
      length += chunk.byteLength;
      if (length > pin.size || chunks.length >= 65536) throw refused();
      chunks.push(chunk);
    }
    active();
    const bytes = Buffer.concat(chunks, length);
    if (!matches(pin, bytes)) throw refused();
    return bytes;
  } catch {
    throw refused();
  } finally {
    clearTimeout(idle); clearTimeout(total); life.abort();
  }
}

async function regularFile(path: string): Promise<'missing' | 'file' | 'other'> {
  try {
    const metadata = await lstat(path);
    return metadata.isFile() && !metadata.isSymbolicLink() ? 'file' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw refused();
  }
}

// A build prepared with --from: exactly the prepare script's output, checked
// as that script checks it. Anything else is not used.
export async function readBundled(directory: string, pins: readonly RuntimePin[] = ABEMA_RUNTIME_PINS): Promise<Map<string, Buffer> | undefined> {
  try {
    const root = await lstat(directory);
    if (!root.isDirectory() || root.isSymbolicLink()) return undefined;
    const expected = [...pins.map(pin => pin.name), RUNTIME_MANIFEST].sort();
    if ((await readdir(directory)).sort().join('/') !== expected.join('/')) return undefined;
    const files = new Map<string, Buffer>();
    for (const pin of pins) {
      const file = join(directory, pin.name);
      if (await regularFile(file) !== 'file') return undefined;
      const bytes = await readFile(file);
      if (!matches(pin, bytes)) return undefined;
      files.set(pin.name, bytes);
    }
    const manifest = join(directory, RUNTIME_MANIFEST);
    if (await regularFile(manifest) !== 'file' || (await readFile(manifest)).toString('utf8') !== runtimeManifest(pins)) return undefined;
    files.set(RUNTIME_MANIFEST, Buffer.from(runtimeManifest(pins)));
    return files;
  } catch {
    return undefined;
  }
}

export interface RuntimeStoreOptions {
  // The cache directory (RUNTIME_CACHE under the profile directory).
  cache: string;
  // The web build's abema-app-runtime/, preferred when it holds a verified copy.
  bundled?: string;
  // Absent: nothing is fetched (unpackaged runs that did not ask for it).
  fetch?: RuntimeFetch;
  // Whether ABEMA's route admits this URL now.
  admitted: (url: string) => boolean;
  pins?: readonly RuntimePin[];
  limits?: RuntimeLimits;
  // How long a fetch waits for ABEMA's route to be ready (the core's route
  // startup deadline), and how often it looks.
  routeWaitMs: number;
  routePollMs?: number;
}

// The verified runtime: name to bytes, the manifest included. Once complete it
// is kept in memory for the life of the app, so what is served is exactly
// what was verified. Concurrent callers share one preparation; a failed one
// is forgotten, and the next request tries again.
export class AbemaRuntimeStore {
  private readonly pins: readonly RuntimePin[];
  private ready?: ReadonlyMap<string, Buffer>;
  private pending?: Promise<ReadonlyMap<string, Buffer> | undefined>;
  constructor(private readonly options: RuntimeStoreOptions) {
    this.pins = options.pins ?? ABEMA_RUNTIME_PINS;
    checkPins(this.pins);
  }

  get names(): readonly string[] { return [...this.pins.map(pin => pin.name), RUNTIME_MANIFEST]; }

  files(): Promise<ReadonlyMap<string, Buffer> | undefined> {
    if (this.ready) return Promise.resolve(this.ready);
    this.pending ??= this.prepare().catch(() => undefined).then(files => {
      this.pending = undefined;
      if (files) this.ready = files;
      return files;
    });
    return this.pending;
  }

  private async prepare(): Promise<ReadonlyMap<string, Buffer> | undefined> {
    if (this.options.bundled) {
      const bundled = await readBundled(this.options.bundled, this.pins);
      if (bundled) return bundled;
    }
    const directory = this.options.cache;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const root = await lstat(directory);
    if (!root.isDirectory() || root.isSymbolicLink()) throw refused();
    const files = new Map<string, Buffer>();
    for (const pin of this.pins) files.set(pin.name, await this.cached(directory, pin) ?? await this.fetched(directory, pin));
    files.set(RUNTIME_MANIFEST, Buffer.from(runtimeManifest(this.pins)));
    await this.prune(directory);
    return files;
  }

  // A cached file is re-verified on every load; a wrong one is discarded.
  private async cached(directory: string, pin: RuntimePin): Promise<Buffer | undefined> {
    const file = join(directory, `${pin.sha256}.js`), kind = await regularFile(file);
    if (kind === 'missing') return undefined;
    if (kind === 'other') throw refused();
    const metadata = await lstat(file);
    const bytes = metadata.size === pin.size ? await readFile(file) : undefined;
    if (bytes && matches(pin, bytes)) return bytes;
    await rm(file);
    return undefined;
  }

  private async fetched(directory: string, pin: RuntimePin): Promise<Buffer> {
    const { fetch, admitted } = this.options;
    if (!fetch) throw refused();
    await this.routeReady(pin.url);
    const bytes = await downloadPinned(pin, fetch, admitted, this.pins, this.options.limits);
    // Written beside the cache under a fresh name, flushed, then renamed into
    // place; the committed file is read back and verified again.
    const file = join(directory, `${pin.sha256}.js`), temporary = join(directory, `.${randomBytes(12).toString('hex')}.tmp`);
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      if (await regularFile(file) === 'other') throw refused();
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    const committed = await this.cached(directory, pin);
    if (!committed) throw refused();
    return committed;
  }

  // ABEMA's route may still be starting when the app first asks.
  private async routeReady(url: string): Promise<void> {
    const until = Date.now() + this.options.routeWaitMs, poll = this.options.routePollMs ?? 250;
    while (!this.options.admitted(url)) {
      if (Date.now() >= until) throw refused();
      await new Promise(resolve => setTimeout(resolve, poll));
    }
  }

  // Files of earlier pins and abandoned temporary files.
  private async prune(directory: string): Promise<void> {
    const keep = new Set(this.pins.map(pin => `${pin.sha256}.js`));
    for (const entry of await readdir(directory).catch(() => [])) {
      if (keep.has(entry) || !/^(?:[0-9a-f]{64}\.js|\.[0-9a-f]{24}\.tmp)$/.test(entry)) continue;
      if (await regularFile(join(directory, entry)).catch(() => 'other') === 'file') await rm(join(directory, entry), { force: true }).catch(() => {});
    }
  }
}

// The runtime's own path on the app origin and on ABEMA's frame origin. The
// app reads the files as data; only ABEMA's frame runs them.
const RUNTIME_PATH = `${APP_BASE}${RUNTIME_DIRECTORY}/`;
const RUNTIME_ORIGINS = [APP_ORIGIN, providerFrameOrigin('abema')];

// undefined: not a runtime request; '' : a runtime path that names no file.
export function runtimeRequestName(value: string, names: readonly string[]): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  // A custom scheme has an opaque URL origin, so it is compared by parts.
  if (!RUNTIME_ORIGINS.includes(`${url.protocol}//${url.host}`) || url.username || url.password || url.port ||
    !url.pathname.startsWith(RUNTIME_PATH)) return undefined;
  const name = url.pathname.slice(RUNTIME_PATH.length);
  return names.includes(name) ? name : '';
}

const notFound = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });

// Serves a runtime request from verified bytes only, or 404 while there are
// none. Returns undefined for every other request.
export async function serveAbemaRuntime(store: AbemaRuntimeStore | undefined, request: Request): Promise<Response | undefined> {
  const names = store?.names ?? [...ABEMA_RUNTIME_PINS.map(pin => pin.name), RUNTIME_MANIFEST];
  const name = runtimeRequestName(request.url, names);
  if (name === undefined) return undefined;
  if (!name || !store || (request.method !== 'GET' && request.method !== 'HEAD')) return notFound();
  const bytes = (await store.files())?.get(name);
  if (!bytes) return notFound();
  const frame = providerFrameOf(request.url) !== undefined;
  // At the app origin a script is served as opaque data, so it cannot run there.
  const type = name === RUNTIME_MANIFEST ? 'application/json; charset=utf-8' : frame ? 'text/javascript; charset=utf-8' : 'application/octet-stream';
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers: {
    'Content-Type': type,
    'Content-Length': String(bytes.length),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': `frame-ancestors ${frame ? APP_ORIGIN : "'none'"}`,
  } });
}

// The Electron transport: net.request on the app session, so the request takes
// the same proxy (the route dispatcher) and request guard as the page's ABEMA
// traffic. No cookies are sent or stored, redirects are refused, the only
// login answered is the dispatcher's own proxy challenge, and nothing about
// the response is logged.
export type RuntimeRequest = (options: ClientRequestConstructorOptions) => ClientRequest;
export function electronRuntimeFetch(request: RuntimeRequest, proxyLogin: (auth: ProxyLogin) => { username: string; password: string } | undefined,
  session?: ClientRequestConstructorOptions['session'], pins: readonly RuntimePin[] = ABEMA_RUNTIME_PINS): RuntimeFetch {
  return (url, signal) => new Promise<RuntimeResponse>((resolve, reject) => {
    if (!runtimeUrlAllowed(url, pins)) { reject(refused()); return; }
    const outgoing = request({ method: 'GET', url, session, redirect: 'error', useSessionCookies: false, cache: 'no-store',
      referrerPolicy: 'no-referrer' });
    let settled = false;
    const fail = () => { if (!settled) { settled = true; reject(refused()); } try { outgoing.abort(); } catch {} };
    if (signal.aborted) { fail(); return; }
    signal.addEventListener('abort', fail, { once: true });
    outgoing.setHeader('Accept', 'application/javascript, text/javascript');
    outgoing.on('login', (auth, callback) => {
      const credentials = proxyLogin(auth);
      if (credentials) callback(credentials.username, credentials.password); else callback();
    });
    outgoing.on('redirect', fail);
    outgoing.on('error', fail);
    outgoing.on('abort', fail);
    outgoing.on('response', (response: IncomingMessage) => {
      if (settled) return;
      settled = true;
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(response.headers)) headers[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
      resolve({ status: response.statusCode, url, headers, body: response as unknown as AsyncIterable<Uint8Array> });
    });
    outgoing.end();
  });
}
