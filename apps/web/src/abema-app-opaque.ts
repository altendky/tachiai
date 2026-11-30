import { ABEMA_APP_PINS } from './abema-app-runtime';

const pins = [...ABEMA_APP_PINS, ['dash.js', 617926, '988f8bc1a196ae74faf5c9650ddce0d1104c4816a663e9ab534c6b2a1c87cab8'] as const];
const refused = () => Error('Replay runtime unavailable.');
type Factory = (this: unknown, module: any, exports: any, load: any) => void;

// Own browser orchestration of the existing pinned adapter caller. The public
// factories, opaque response helper and dash serializer remain unchanged.
export async function loadAbemaAppOpaqueRuntime(current: () => boolean, signal: AbortSignal) {
  const nativeFetch = fetch.bind(window), root = new URL(import.meta.env.BASE_URL + 'abema-app-runtime/', location.origin);
  const integrity = new Map<string, string>();
  const active = () => { if (signal.aborted || !current()) throw refused(); };
  for (const [name, size, digest] of pins) {
    active();
    const response = await nativeFetch(new URL(name, root), { credentials: 'omit', redirect: 'error', cache: 'no-store', signal });
    active(); if (response.status !== 200 || response.redirected || !response.body) throw refused();
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); }; signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const next = await reader.read(); active(); if (next.done) break;
        length += next.value.length; if (length > size || chunks.length >= 4096) throw refused(); chunks.push(next.value);
      }
    } finally { signal.removeEventListener('abort', cancel); await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (length !== size) throw refused();
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); bytes.fill(0); active();
    if ([...hash].map(value => value.toString(16).padStart(2, '0')).join('') !== digest) throw refused();
    integrity.set(name, 'sha256-' + btoa(String.fromCharCode(...hash)));
  }
  active();
  const globals = globalThis as typeof globalThis & { __LOADABLE_LOADED_CHUNKS__?: any[]; dashjs?: { skipAutoCreate: boolean } };
  globals.__LOADABLE_LOADED_CHUNKS__ = []; globals.dashjs = { skipAutoCreate: true };
  Object.defineProperty(globalThis, 'fetch', { configurable: false, writable: false, value: () => Promise.reject(refused()) });
  for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'WebTransport'])
    Object.defineProperty(globalThis, name, { configurable: false, writable: false, value: undefined });
  Object.defineProperty(navigator, 'sendBeacon', { configurable: false, value: () => false });
  for (const name of ['support.js', 'utilities.js', 'application.js', 'legacy.js', 'dash.js']) {
    active();
    await new Promise<void>((resolve, reject) => {
      const node = document.createElement('script'); let settled = false;
      const finish = (error = false) => {
        if (settled) return; settled = true; signal.removeEventListener('abort', aborted);
        node.onload = node.onerror = null; node.remove(); error ? reject(refused()) : resolve();
      };
      const aborted = () => finish(true); signal.addEventListener('abort', aborted, { once: true });
      node.src = new URL(name, root).href; node.integrity = integrity.get(name)!; node.crossOrigin = 'anonymous';
      node.onload = () => finish(); node.onerror = () => finish(true); document.head.append(node);
    });
    active();
  }
  const chunks = globals.__LOADABLE_LOADED_CHUNKS__, factories: Record<string, Factory> = Object.create(null), cache: Record<string, any> = Object.create(null);
  if (!Array.isArray(chunks) || chunks.length !== 5 || globals.dashjs?.skipAutoCreate !== true) throw refused();
  for (const chunk of chunks) {
    if (!Array.isArray(chunk) || !chunk[1] || typeof chunk[1] !== 'object') throw refused();
    for (const [id, factory] of Object.entries(chunk[1])) {
      if (!/^\d+$/.test(id) || typeof factory !== 'function' || Object.hasOwn(factories, id)) throw refused();
      factories[id] = factory as Factory;
    }
  }
  let loaded = 0, transformed = false;
  const load: any = (id: string) => {
    if (Object.hasOwn(cache, id)) return cache[id].exports;
    if (!Object.hasOwn(factories, id) || ++loaded > 4096) throw refused();
    const module = { exports: {} }; cache[id] = module;
    factories[id].call(module.exports, module, module.exports, load); return module.exports;
  };
  load.m = factories; load.g = globalThis;
  load.nmd = (module: any) => { module.paths = []; module.children ||= []; return module; };
  load.o = (object: object, name: string) => Object.hasOwn(object, name);
  load.d = (exports: object, getters: Record<string, () => unknown>, values: Record<string, unknown>) => {
    for (const name of Object.keys(getters || {})) if (!Object.hasOwn(exports, name)) Object.defineProperty(exports, name, { enumerable: true, get: getters[name] });
    for (const name of Object.keys(values || {})) if (!Object.hasOwn(exports, name)) Object.defineProperty(exports, name, { enumerable: true, value: values[name] });
  };
  load.r = (exports: object) => { Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' }); Object.defineProperty(exports, '__esModule', { value: true }); };
  load.n = (module: any) => { const getter = module?.__esModule ? () => module.default : () => module; load.d(getter, { a: getter }); return getter; };
  const unwrap = (module: any) => module?.__esModule ? module.default : module;
  return Object.freeze({ fetch: nativeFetch, transform: (freshJSON: unknown, userId: string): ArrayBuffer => {
    active(); if (transformed) throw refused(); transformed = true;
    // This is the original caller boundary, including its original serializer.
    // No fields of returned cryptographic material are inspected or exported.
    const transformedBytes = unwrap(load(14405))(unwrap(load(27594)))(new TextEncoder().encode(JSON.stringify(freshJSON)).buffer, userId);
    const bytes = new Uint8Array(transformedBytes);
    if (!bytes.length || bytes.length > 65536) throw refused();
    let data: unknown;
    try { data = JSON.parse(new TextDecoder().decode(bytes)); } finally { bytes.fill(0); }
    active(); return load(58482).FactoryMaker.getSingletonFactoryByName('ClearKey')({}).getInstance().getLicenseMessage(data).toJWK();
  } });
}
