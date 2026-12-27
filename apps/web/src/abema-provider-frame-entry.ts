import { AbemaProtectedPlayback, type AbemaLiveCore, type ProviderViewer } from './abema-protected-playback';
import { abemaCdnHost, protectedAppBinding } from './abema-protected-binding';
import { ABEMA_SOURCE_ID } from './provider-catalogue';
import { ProviderDefaultQuality } from './provider-quality';
import type { AbemaProviderFrameBridge } from './abema-provider-frame';
import type { CommandResult, Observation } from './player';
import { abemaAppScope, abemaAppTimer } from './abema-app-scope';
import { loadAbemaAppOpaqueRuntime } from './abema-app-opaque';
import { ABEMA_APP_STATIC_PINS as pins } from './abema-bundles';
import { serveProviderFrame, type ProviderFrameService } from './provider-frame-channel';
import { mediaRequestTiming } from './media-request-timer';
import { DASH_ADMISSION_NAMES, dashAdmission } from './abema-dash-policy';
import { mediaRetry } from './media-retry';
import { playerBufferPolicy } from './player-buffer';
import { commandSeekCore, type SeekCore } from './player-commands';

for (const name of ['log', 'debug', 'info', 'warn', 'error', 'assert'] as const) console[name] = () => {};
const nativeFetch = fetch.bind(window), base = import.meta.env.BASE_URL;
const app = location.pathname.endsWith('/abema-app-player.html');
const query = new URL(location.href).searchParams, mediaOrigin = query.get('mediaOrigin');
// This document runs at ABEMA's own frame origin, never the app origin.
const owned = location.origin === 'http://abema.localhost:4201' && query.get('owned') === '1';
const validLocation = (() => {
  try {
    if (!mediaOrigin || query.size !== (owned ? 2 : 1) || query.getAll('mediaOrigin').length !== 1 ||
      [...query.keys()].some(key => key !== 'mediaOrigin' && !(owned && key === 'owned'))) return false;
    const url = new URL(mediaOrigin);
    return url.origin === mediaOrigin && url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      abemaCdnHost(url.hostname);
  } catch { return false; }
})();
if (app && validLocation) {
  // The static document's CDN family ceiling is narrowed to this exact source
  // before any pinned chunk runs. Runtime request policy remains narrower still.
  const policy = document.createElement('meta'); policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "connect-src 'self' " + mediaOrigin + ' https://license.p-c3-e.abema-tv.com'; document.head.append(policy);
}
type Runtime = Window & { __episodeTakeFetch?: () => typeof fetch; __episodeOpaqueTransform?: (value: unknown, user: string) => ArrayBuffer };
let used = false, retired = false, failed = false, session: ProviderViewer | undefined, owner: AbemaProtectedPlayback | undefined;
// The shared core's command seek rule, as the app wrote it out (#1855).
let seekRule: SeekCore | undefined;
let timer: ReturnType<typeof setTimeout> | undefined, closure: Promise<'confirmed' | 'unconfirmed'> | undefined;
let changed = () => {};
// The source is the app's, known only once initialize names it. Before then
// this frame has nothing to observe and reports no source at all (#1227).
let sourceId: string | undefined;
const lifetime = new AbortController();
const empty = (id: string): Observation => ({ id, state: failed ? 'failed' : retired ? 'disposed' : 'loading',
  paused: true, seeking: false, width: 0, height: 0, volume: 1, muted: true, seekable: false, qualities: [],
  quality: new ProviderDefaultQuality().snapshot(), playheadFormats: { basis: 'last-sdk-buffered-playhead' }, decodedFrames: 0, mediaAdvanceMs: 0 });
const parse = (wire: string) => {
  if (typeof wire !== 'string' || wire.length < 1 || wire.length > 32768) throw Error();
  let nodes = 0;
  return JSON.parse(wire, (name, value) => { if (++nodes > 128 || ['__proto__', 'constructor', 'prototype'].includes(name)) throw Error(); return value; });
};
const exact = (value: unknown, names: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).sort().join(',') === [...names].sort().join(',');
const notify = () => { if (!retired) changed(); };
const script = (name: string, integrity?: string) => new Promise<void>((resolve, reject) => {
  const node = document.createElement('script'); node.src = '/runtime/' + name;
  if (integrity) { node.integrity = integrity; node.crossOrigin = 'anonymous'; }
  node.onload = () => { node.remove(); resolve(); }; node.onerror = () => { node.remove(); reject(Error()); }; document.head.append(node);
});
async function runtime(current: () => boolean) {
  const integrity = new Map<string, string>();
  // Verify all public bytes before executing any downloaded factory. SRI then
  // rechecks the bytes actually executed at the same fixed immutable paths.
  for (const [name, size, digest] of pins) {
    if (!current()) throw Error();
    const response = await nativeFetch('/runtime/' + name, { credentials: 'omit', redirect: 'error', cache: 'no-store' });
    if (!response.ok || !response.body) throw Error();
    const reader = response.body.getReader(), pieces: Uint8Array[] = []; let length = 0;
    try {
      for (;;) {
        const next = await reader.read(); if (!current()) throw Error(); if (next.done) break;
        length += next.value.length; if (length > size || pieces.length >= 4096) throw Error(); pieces.push(next.value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (length !== size) throw Error();
    const bytes = new Uint8Array(length); let offset = 0;
    for (const part of pieces) { bytes.set(part, offset); offset += part.length; }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); bytes.fill(0);
    if ([...hash].map(value => value.toString(16).padStart(2, '0')).join('') !== digest) throw Error();
    integrity.set(name, 'sha256-' + btoa(String.fromCharCode(...hash)));
  }
  if (!current()) throw Error();
  await script('prepare.js');
  for (const name of ['support.js', 'utilities.js', 'application.js', 'legacy.js', 'dash.js']) {
    if (!current()) throw Error(); await script(name, integrity.get(name));
  }
  if (!current()) throw Error(); await script('adapter.js');
  const globals = window as Runtime;
  if (!current() || typeof globals.__episodeTakeFetch !== 'function' || typeof globals.__episodeOpaqueTransform !== 'function') throw Error();
  const captured = globals.__episodeTakeFetch(); delete globals.__episodeTakeFetch;
  return { fetch: captured, transform: globals.__episodeOpaqueTransform };
}

const api = Object.freeze<AbemaProviderFrameBridge>({
  async initialize(wire, callback) {
    if (used || retired || !validLocation || typeof callback !== 'function') return 'unavailable';
    used = true;
    try {
      const input: unknown = parse(wire);
      if (!exact(input, app ? ['source', 'packet', 'remainingMs', 'requestMs', 'media', 'admission', 'retry', 'buffer', 'seek', 'scope'] :
          ['source', 'packet', 'remainingMs', 'requestMs', 'media', 'admission', 'retry', 'buffer', 'seek']) ||
        !exact(input.media, ['headersMs', 'stallMs', 'responseBytes', 'manifestBytes']) &&
        !exact(input.media, ['headersMs', 'stallMs', 'responseBytes', 'manifestBytes', 'callMs', 'setupMs']) ||
        !exact(input.admission, [...DASH_ADMISSION_NAMES]) ||
        !exact(input.source, ['id', 'kind']) || !Number.isSafeInteger(input.remainingMs) || (input.remainingMs as number) < 1 ||
        !Number.isSafeInteger(input.requestMs) || (input.requestMs as number) < 1 || (input.requestMs as number) > 120000 ||
        !exact(input.packet, ['request', 'userId', 'licenseUri'])) throw Error();
      // The shared core's limit for one ABEMA request, as the app read it (#1258).
      const requestMs = input.requestMs as number;
      // The shared core's media request limits, as the app read them, with its
      // routed limits when ABEMA goes through a configured route (#1263).
      const media = mediaRequestTiming(input.media as Parameters<typeof mediaRequestTiming>[0]);
      // The shared core's limits on what one manifest may declare, as the app read them (#1276).
      const admission = dashAdmission(input.admission as Parameters<typeof dashAdmission>[0]);
      // The shared core's retry rule for a failed media request, as the app projected it (#1279).
      const retry = mediaRetry(input.retry);
      // The shared core's buffer policy, as the app read it (#1497).
      const buffer = playerBufferPolicy(input.buffer);
      // The shared core's command seek rule, as the app wrote it out (#1855).
      const rule = commandSeekCore(input.seek);
      // The app sends the time left; this document's own clock sets the deadline.
      input.packet.deadlineMs = performance.now() + (input.remainingMs as number);
      const scope = app ? abemaAppScope(input.scope) : undefined;
      if (scope ? input.source.id !== scope.sourceId || input.source.kind !== 'provider' :
        input.source.id !== ABEMA_SOURCE_ID || input.source.kind !== 'provider-diagnostic') throw Error();
      const binding = protectedAppBinding(input.packet, performance.now(), Date.now(), scope);
      sourceId = input.source.id as string;
      if (new URL(binding.uri).origin !== mediaOrigin) throw Error();
      changed = callback;
      let lastClock = performance.now(), lastWall = Date.now();
      const current = () => {
        const clock = performance.now(), wall = Date.now(), valid = !retired && clock >= lastClock && wall >= lastWall &&
          clock < binding.deadlineMs && wall < binding.expiresAtMs;
        lastClock = clock; lastWall = wall;
        if (!valid && !retired) { failed = true; void api.close(); } return valid;
      };
      const arm = () => { timer = abemaAppTimer(Math.min(binding.deadlineMs - performance.now(), binding.expiresAtMs - Date.now()), () => {
        if (current()) arm();
      }); }; arm();
      // A live channel's or slot's rewind buffer runs on the shared core
      // (#974), loaded from this document's own origin before any provider
      // code runs.
      let live: AbemaLiveCore | undefined;
      if (scope?.mode === 'live') {
        const core = await import(/* @vite-ignore */ `${base}core/tachiai_core_web.js`) as AbemaLiveCore & { default(): Promise<unknown> };
        await core.default();
        if (!current()) return 'cancelled';
        live = core;
      }
      let options: { fetch: typeof fetch; transform: (value: unknown, user: string) => ArrayBuffer };
      if (owned) {
        const directory = new URL(binding.uri); directory.search = ''; directory.pathname = directory.pathname.slice(0, directory.pathname.lastIndexOf('/') + 1);
        options = { transform: value => new TextEncoder().encode(JSON.stringify(value)).buffer,
          fetch: (input, init) => {
            const uri = String(input); let target: string;
            if (uri === binding.uri && init?.method === 'GET') target = base + 'media/encrypted/manifest.mpd';
            else if (uri === binding.licenseUri && init?.method === 'POST') target = base + 'owned-protected-license';
            else {
              const parsed = new URL(uri), name = parsed.pathname.slice(directory.pathname.length);
              if (parsed.origin !== directory.origin || !parsed.pathname.startsWith(directory.pathname) || parsed.search || parsed.hash ||
                init?.method !== 'GET' || !/^(?:init-stream[01]|chunk-stream[01]-[0-9]{5})\.m4s$/.test(name)) return Promise.reject(Error());
              target = base + 'media/encrypted/' + name;
            }
            return nativeFetch(target, init);
          } };
      } else options = app ? await loadAbemaAppOpaqueRuntime(current, lifetime.signal) : await runtime(current);
      if (!current()) return 'cancelled';
      // A live source's refused first manifest: whether it shows the channel
      // not airing is the shared core's rule (#1553), run here on the core this
      // frame loads for its live scope. Only the answer goes to the app; the
      // manifest stays in this frame and is never kept.
      const notAiring = live && ((text: string) => {
        let answer = false;
        try { answer = live.abemaChannelNotAiring(text) === true; } catch {}
        if (!retired) service?.emit('notAiring', answer);
      });
      owner = new AbemaProtectedPlayback(document.getElementById('surface')!, binding, { ...options, requestMs, media, admission, retry, buffer,
        ...(scope ? { scope } : {}), ...(live ? { live } : {}), ...(notAiring ? { refusedLiveStart: notAiring } : {}) });
      seekRule = rule;
      session = owner.providerViewer(scope ? { id: scope.sourceId, kind: 'provider' } : { id: ABEMA_SOURCE_ID, kind: 'provider-diagnostic' }, input.packet, notify);
      const result = await session.load();
      if (!current()) return 'cancelled'; notify(); return result;
    } catch { failed = true; await api.close(); return 'failed'; }
  },
  observe: () => {
    if (sourceId === undefined) throw Error();
    return JSON.stringify(session?.observe() ?? empty(sourceId));
  },
  diagnostic: () => {
    const value = owner?.evidence();
    return JSON.stringify({ sessionCreated: value?.cdm.sessions === 1, updateAccepted: value?.cdm.updateAccepted ?? false,
      sessionClosed: value?.cdm.sessionClosed ?? false, mediaKeysDetached: owner?.providerMediaKeysDetached() ?? false,
      violation: value?.cdm.violation ?? false, license: owner?.licenseOutcome() ?? { failure: 'NONE', http: 0 },
      media: owner?.mediaOutcome() ?? { failure: 'NONE', http: 0 }, mediaApproval: owner?.mediaApprovalNeeded() ?? false,
      decodedFrames: Math.min(1000000, value?.frames ?? 0), mediaAdvanceMs: value?.advancedMs ?? 0,
      // #722: the player's error as plain numbers, never its message or data.
      playerError: owner?.playerFailure() ?? null });
  },
  play: () => !retired && session ? session.play() : Promise.resolve('unavailable'),
  pause: () => { if (!retired) session?.pause(); },
  seekLiveDefault: () => !retired && session ? session.seekLiveDefault() : Promise.resolve('unavailable'),
  // The app's planned seek (#1855): its result, and whether the element was
  // asked to seek, which the app counts before the result.
  seekTo: async wire => {
    let dispatched = false;
    if (retired || !session || !seekRule) return { result: 'unavailable', dispatched };
    let result: CommandResult;
    try {
      const input: unknown = parse(wire);
      if (!exact(input, ['seconds', 'toleranceMs']) || typeof input.seconds !== 'number' || !Number.isSafeInteger(input.toleranceMs)) return { result: 'invalid', dispatched };
      result = await session.seekTo(input.seconds, input.toleranceMs as number, seekRule, () => { dispatched = true; });
    } catch { result = 'invalid'; }
    return { result, dispatched };
  },
  setGain: (volume, muted) => { if (!retired) session?.setGain(volume, muted); },
  setQualityPreferences: wire => {
    if (retired || !session) return 'unavailable';
    try { return session.setQualityPreferences(parse(wire)); } catch { return 'invalid'; }
  },
  close: () => closure ??= (() => {
    retired = true; lifetime.abort(); clearTimeout(timer);
    return (async () => {
      try { if (session) { await session.dispose(); return 'confirmed'; } return owner ? owner.close() : 'confirmed'; }
      catch { return 'unconfirmed'; }
    })();
  })(),
});
Object.defineProperty(window, 'abemaProviderFrame', { value: api });
// Counts and sizes of a live feed's rewind buffer (#974), for tests in this
// document only; never sent to the app.
Object.defineProperty(window, 'abemaLiveRewind', { value: () => owner?.liveRewind() });
let service: ProviderFrameService | undefined, snapshots: ReturnType<typeof setInterval> | undefined, acknowledged = 0;
// Snapshots begin once initialize has named the source; every one is the app's.
const publish = (changed: boolean) => {
  if (sourceId !== undefined) service?.emit('snapshot', { observation: api.observe(), diagnostic: api.diagnostic(), changed, acknowledged });
};
// Commands carry the app's sequence number; snapshots report the last applied.
const command = (apply: (value: unknown) => void) => (message: unknown) => {
  if (!exact(message, ['sequence', 'value']) || !Number.isSafeInteger(message.sequence) || (message.sequence as number) <= acknowledged) return;
  try { apply(message.value); } finally { acknowledged = message.sequence as number; publish(true); }
};
serveProviderFrame('abema', {
  initialize: wire => typeof wire === 'string' ? api.initialize(wire, () => publish(true)) : 'invalid',
  play: () => api.play(),
  pause: command(() => api.pause()),
  seekLiveDefault: () => api.seekLiveDefault(),
  // The frame's observation now, for the app's seek plan (#1855).
  observe: () => api.observe(),
  seekTo: wire => typeof wire === 'string' ? api.seekTo(wire) : { result: 'invalid', dispatched: false },
  setGain: command(value => {
    if (exact(value, ['volume', 'muted']) && typeof value.volume === 'number' && typeof value.muted === 'boolean') api.setGain(value.volume, value.muted);
  }),
  setQualityPreferences: command(wire => { if (typeof wire === 'string') api.setQualityPreferences(wire); }),
  close: async () => {
    const close = await api.close(); clearInterval(snapshots);
    return { close, diagnostic: api.diagnostic() };
  },
}, connected => {
  service = connected; publish(false);
  snapshots = setInterval(() => publish(false), 250);
});
window.addEventListener('pagehide', () => { clearInterval(snapshots); service?.emit('gone', null); void api.close(); });
const style = document.createElement('style');
style.textContent = 'html,body,#surface{width:100%;height:100%;margin:0;overflow:hidden;background:#000}video{display:block;width:100%;height:100%;object-fit:contain}';
document.head.append(style);
