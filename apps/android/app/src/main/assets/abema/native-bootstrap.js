// App-owned orchestration. Provider algorithms remain in runtime-downloaded,
// hash-verified unchanged modules. No provider page, password or media element.
// Kotlin reads every provider answer with the shared core (#1300); this page
// performs the requests and runs the provider's modules and license helper.
(() => {
  'use strict';
  const stringify = JSON.stringify.bind(JSON);
  const parse = JSON.parse.bind(JSON);
  const nativeFetch = window.fetch.bind(window);
  const controllers = new Set();
  let state = 'WAITING_SESSION';
  let phase = 'MODULES';
  let stopped = false;
  let used = false;
  let initialized = false;
  let count = 0;
  let lastModule = 0;
  let http = 0;
  let failure = 'NONE';
  // A future slot's start, in epoch seconds (#587). A bounded number only; it
  // survives stop() so the native side can wait for the broadcast.
  let slotStartAt;
  let selected;
  let selectedEpisode;
  let selectedChannel;
  let selectedSlot;
  // Scrub thumbnails (#673): the selected replay's public timeline sprite
  // prefix. Not playback eligibility; published only beside a READY source.
  let timeline;
  let expectedGateway;
  let license;
  let user;
  // Resolves the saved-account result for a host started beside the
  // account check (#603). Taken once; cleared by stop.
  let offerAccount;
  let accountExpiry;
  let accountWall;
  let slotPremiumExpiry;
  let slotPremiumCandidate;
  let slotChaseCandidate;
  let slotChaseExpiry;
  let selectedChase = false;
  let selectedLinear = false;
  let sourceExpiry;
  let sourceWall;
  let continuousSlotPlayback = false;
  let operation;
  let response;
  let modernContext = false;
  // #598: an isolate outside this page runs the helper on the opaque response.
  let isolateHelper = false;
  let ramClear;
  let deviceRequests = 0;
  let deviceStatus;
  let deviceResponseId;
  const deviceCleanupOwners = new Set();
  const replies = new Map();
  let steps = new Set();
  const remember = category => { if (failure === 'NONE') failure = category; };
  const stop = (failed = false, cancelled = false) => {
    if (!stopped) {
      if (cancelled) remember('OWNED_CANCELLED');
      else if (failed) remember('UNKNOWN');
    }
    stopped = true;
    state = failed ? 'FAILED' : 'STOPPED';
    for (const controller of controllers) controller.abort();
    controllers.clear();
    response?.fill(0);
    response = selected = selectedEpisode = selectedChannel = selectedSlot = timeline = expectedGateway = license = user = operation = offerAccount = undefined;
    accountExpiry = accountWall = slotPremiumExpiry = slotPremiumCandidate = slotChaseCandidate = slotChaseExpiry = undefined;
    sourceExpiry = sourceWall = undefined;
    selectedChase = selectedLinear = false;
    ramClear?.(); ramClear = undefined;
    if (modernContext) delete window.__CLIENT_REGION__;
    deviceStatus = deviceResponseId = undefined;
    replies.clear();
    steps = new Set();
  };
  window.addEventListener('error', event => { event.preventDefault(); stop(true); }, true);
  window.addEventListener('unhandledrejection', event => { event.preventDefault(); stop(true); });
  window.__LOADABLE_LOADED_CHUNKS__ = [];
  const alive = () => {
    if (sourceExpiry !== undefined) {
      const now = Date.now();
      if (!Number.isSafeInteger(now) || now < sourceWall || now >= sourceExpiry) {
        remember('TIMER_EXPIRED'); throw new Error();
      }
      sourceWall = now;
    }
    if (accountExpiry !== undefined) {
      const now = Date.now();
      if (!Number.isSafeInteger(now) || now < accountWall || now >= accountExpiry ||
        (slotPremiumExpiry !== undefined && now >= slotPremiumExpiry) ||
        (slotChaseExpiry !== undefined && now >= slotChaseExpiry)) {
        remember('TIMER_EXPIRED'); throw new Error();
      }
      accountWall = now;
    }
    if (stopped || failure !== 'NONE') throw new Error();
  };
  const refuseResponse = () => { remember('RESPONSE_VALIDATION_REFUSED'); throw new Error(); };
  const refuseContext = () => { phase = 'CHANNEL_CONTEXT_REFUSED'; stop(true); throw new Error(); };
  const validDeviceId = value => Number.isSafeInteger(value) && value >= 0 ||
    typeof value === 'string' && value.length >= 1 && value.length <= 256 && /^[\x21-\x7e]+$/.test(value);
  const usable = () => {
    if (stopped) return false;
    try { alive(); return true; } catch { stop(true); return false; }
  };
  const boundedReply = async (reply, maximum) => {
    if (reply.status !== 200) { remember('HTTP_REFUSED'); throw new Error(); }
    if (!reply.body) refuseResponse();
    const reader = reply.body.getReader();
    const parts = [];
    let size = 0;
    try {
      for (;;) {
        alive();
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maximum) { next.value.fill(0); refuseResponse(); }
        parts.push(next.value);
      }
      alive();
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.length; }
      return bytes;
    } finally {
      for (const part of parts) part.fill(0);
      try { await reader.cancel(); } catch {}
    }
  };
  // Each request's time limit is the shared core's, put in place by the host
  // (AbemaHelperScripts.kt) before this script runs.
  const fetchBytes = async (url, options = {}, maximum = 1024 * 1024) => {
    alive();
    if (expectedGateway && new URL(String(url)).hostname === 'streaming-api-cf.p-c2-x.abema-tv.com' &&
      String(url) !== expectedGateway) throw new Error();
    const controller = new AbortController();
    controllers.add(controller);
    http = 0;
    let received = false;
    const timer = setTimeout(() => { if (!stopped) { remember('TIMER_EXPIRED'); stop(true); } }, __ABEMA_REQUEST_MS__);
    try {
      const reply = await nativeFetch(url, { ...options, redirect: 'error', signal: controller.signal });
      alive();
      received = true;
      if (!Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599) throw new Error();
      http = reply.status;
      const bytes = await boundedReply(reply, maximum);
      // Cancellation/timer may run during reader.cancel(), even when the
      // transport ignores AbortSignal. No late body may start another request.
      if (stopped) { bytes.fill(0); alive(); }
      return bytes;
    } catch {
      remember(received ? 'UNKNOWN' : 'FETCH_REJECTED_BEFORE_HTTP');
      throw new Error(); // Never inspect or forward arbitrary rejection fields.
    } finally { clearTimeout(timer); controllers.delete(controller); }
  };
  const json = async (url, options = {}, maximum = 1024 * 1024) => {
    const bytes = await fetchBytes(url, options, maximum);
    try { return parseBoundedJsonText(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { refuseResponse(); }
    finally { bytes.fill(0); }
  };
  function parseBoundedJsonText(text, unicode = true) {
    let at = 0, nodes = 0;
    const whitespace = () => { while (at < text.length && /[\x20\t\r\n]/.test(text[at])) at++; };
    const string = () => {
      const match = /^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(text.slice(at));
      if (!match) throw new Error();
      at += match[0].length;
      const result = parse(match[0]);
      if (unicode) for (let index = 0; index < result.length; index++) {
        const code = result.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
          const low = result.charCodeAt(++index);
          if (!(low >= 0xdc00 && low <= 0xdfff)) throw new Error();
        } else if (code >= 0xdc00 && code <= 0xdfff) throw new Error();
      }
      return result;
    };
    const value = depth => {
      whitespace();
      if (depth > 16 || ++nodes > 4096) throw new Error();
      if (text[at] === '"') return string();
      if (text[at] === '{' || text[at] === '[') {
        const object = text[at++] === '{', end = object ? '}' : ']';
        const result = object ? Object.create(null) : [];
        whitespace();
        if (text[at] !== end) for (;;) {
          whitespace();
          let key;
          if (object) {
            key = string(); whitespace();
            if (Object.hasOwn(result, key) || text[at++] !== ':') throw new Error();
          } else if (result.length >= 1000) throw new Error();
          const item = value(depth + 1);
          if (object) result[key] = item; else result.push(item);
          whitespace();
          if (text[at] !== ',') break;
          at++;
        }
        if (text[at++] !== end) throw new Error();
        return result;
      }
      const match = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(at));
      if (!match) throw new Error();
      at += match[0].length;
      const result = parse(match[0]);
      if (typeof result === 'number' && !Number.isFinite(result)) throw new Error();
      return result;
    };
    const reply = value(0); whitespace();
    if (at !== text.length) throw new Error();
    return reply;
  }
  // Original gateway uses fetch. Bound its response and disallow redirects while
  // leaving its selection logic and request contents unchanged. Native policy
  // and CSP separately admit only reviewed endpoints.
  window.fetch = async (url, options = {}) => {
    if (modernContext) return fetchDeviceContext(url, options);
    return new Response(await fetchBytes(url, options), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  async function fetchDeviceContext(input, options) {
    alive();
    const request = new Request(input, options);
    const url = new URL(request.url);
    const keys = [...url.searchParams.keys()];
    const authorization = request.headers.get('Authorization') || '';
    if (request.method !== 'GET' || url.origin !== 'https://api.p-c3-e.abema-tv.com' || url.username || url.password ||
      url.hash || url.pathname !== '/v1/media/deviceTypeId' || url.pathname !== decodeURIComponent(url.pathname) ||
      keys.length !== 3 || [...keys].sort().join(',') !== 'drm,os,osVersion' ||
      !['MacOS', 'Windows', 'unknown'].includes(url.searchParams.get('os')) ||
      !['Widevine', 'FairPlay', 'PlayReady', 'unknown'].includes(url.searchParams.get('drm')) ||
      url.searchParams.get('osVersion').length > 64 || !/^[\x20-\x7e]*$/.test(url.searchParams.get('osVersion')) ||
      url.search !== '?' + url.searchParams.toString() || request.credentials !== 'same-origin' ||
      authorization.slice(0, 7).toLowerCase() !== 'bearer ' || authorization.slice(7) !== user.accessToken ||
      ++deviceRequests !== 1) refuseContext();
    const controller = new AbortController(); controllers.add(controller);
    http = 0;
    let received = false;
    let reply, bodyOwned = false, expireCleanup;
    const cleanupDeadline = new Promise(resolve => { expireCleanup = resolve; });
    const timer = setTimeout(() => {
      if (!stopped) { remember('TIMER_EXPIRED'); stop(true); }
      expireCleanup(false);
    }, __ABEMA_REQUEST_MS__);
    const cancelBody = async () => {
      const owner = { reply, reader: null }; deviceCleanupOwners.add(owner);
      let pending;
      try {
        owner.reader = reply.body?.getReader();
        pending = Promise.resolve(owner.reader?.cancel()).then(() => {
          deviceCleanupOwners.delete(owner); return true;
        }, () => false);
      } catch { return false; }
      // An uncertain first close retains its private owner. A late completion
      // cannot turn the original timeout into a helper success or another request.
      return Promise.race([pending, cleanupDeadline]);
    };
    try {
      reply = await nativeFetch(request, { redirect: 'error', signal: controller.signal });
      alive(); received = true;
      if (!Number.isInteger(reply.status) || ![200, 400, 500].includes(reply.status)) {
        if (Number.isInteger(reply.status) && reply.status >= 100 && reply.status <= 599) {
          http = reply.status; remember('HTTP_REFUSED');
        } else remember('UNKNOWN');
        refuseContext();
      }
      http = deviceStatus = reply.status;
      if (reply.status !== 200) {
        // The unchanged helper branches on status without reading this body.
        // Complete cancellation before exposing that status; never pass401
        // to the provider's automatic access-token refresh machinery.
        // These optional-context statuses are consumed by the provider helper,
        // not global HTTP failures. Keep the existing metadata schema coherent.
        http = 0;
        bodyOwned = true;
        if (!await cancelBody()) refuseContext();
        alive();
        return new Response(null, { status: reply.status });
      }
      bodyOwned = true;
      const bytes = await boundedReply(reply, 65536);
      try {
        let value;
        try { value = parseBoundedJsonText(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
        catch { refuseResponse(); }
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
          value.deviceTypeId !== undefined && !validDeviceId(value.deviceTypeId)) refuseContext();
        deviceResponseId = value.deviceTypeId;
        alive();
        return new Response(bytes, { status: 200, headers: { 'content-type': 'application/json' } });
      } finally { bytes.fill(0); }
    } catch {
      remember(received ? 'UNKNOWN' : 'FETCH_REJECTED_BEFORE_HTTP');
      throw new Error();
    } finally {
      if (reply && !bodyOwned && !await cancelBody()) {
        remember('UNKNOWN'); stop(true);
      }
      clearTimeout(timer); controllers.delete(controller);
    }
  }
  function installRamContext(load, identity) {
    const maps = [new Map(), new Map()];
    ramClear = () => { for (const map of maps) map.clear(); };
    for (const [index, name] of ['localStorage', 'sessionStorage'].entries()) {
      const values = maps[index];
      const storage = Object.freeze({
        get length() { if (stopped) return 0; alive(); return values.size; },
        key(index) { if (stopped) return null; alive(); return [...values.keys()][index] ?? null; },
        getItem(key) { if (stopped) return null; alive(); return values.get(String(key)) ?? null; },
        setItem(key, value) {
          alive(); const name = String(key), text = String(value);
          if (name.length > 256 || text.length > 8192 || !values.has(name) && values.size >= 128) refuseContext();
          values.set(name, text);
        },
        removeItem(key) { alive(); values.delete(String(key)); },
        clear() { alive(); values.clear(); },
      });
      Object.defineProperty(window, name, { configurable: true, value: storage });
    }
    window.localStorage.setItem(load(29441).Z.ABEMA_ACCESS_TOKEN, identity.accessToken);
  }
  function loadModules() {
    const queue = window.__LOADABLE_LOADED_CHUNKS__;
    if (!Array.isArray(queue) || queue.length !== 4) throw new Error();
    const factories = Object.create(null);
    const cache = Object.create(null);
    for (const chunk of queue) {
      if (!Array.isArray(chunk) || !chunk[1] || typeof chunk[1] !== 'object') throw new Error();
      for (const [id, factory] of Object.entries(chunk[1])) {
        if (!/^\d+$/.test(id) || typeof factory !== 'function' || Object.hasOwn(factories, id)) throw new Error();
        factories[id] = factory;
      }
      // Do not execute application entry/runtime callbacks.
    }
    function load(id) {
      alive();
      lastModule = Number(id);
      if (Object.hasOwn(cache, id)) return cache[id].exports;
      if (!Object.hasOwn(factories, id) || ++count > 4096) throw new Error();
      const module = { exports: {} };
      cache[id] = module;
      factories[id].call(module.exports, module, module.exports, load);
      return module.exports;
    }
    load.m = factories;
    load.g = window;
    load.nmd = module => { module.paths = []; module.children ||= []; return module; };
    load.o = (object, name) => Object.hasOwn(object, name);
    load.d = (exports, getters, values) => {
      for (const name of Object.keys(getters || {})) if (!Object.hasOwn(exports, name))
        Object.defineProperty(exports, name, { enumerable: true, get: getters[name] });
      for (const name of Object.keys(values || {})) if (!Object.hasOwn(exports, name))
        Object.defineProperty(exports, name, { enumerable: true, value: values[name] });
    };
    load.r = exports => {
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
      Object.defineProperty(exports, '__esModule', { value: true });
    };
    load.n = module => {
      const getter = module && module.__esModule ? () => module.default : () => module;
      load.d(getter, { a: getter }); return getter;
    };
    return load;
  }
  const base64 = bytes => {
    let value = '';
    for (const byte of bytes) value += String.fromCharCode(byte);
    return btoa(value);
  };
  const begin = encoded => {
    if (!usable() || modernContext && !selectedLinear || state !== 'READY' || used || typeof encoded !== 'string' ||
      encoded.length > 22000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return 'REFUSED';
    used = true;
    state = 'WORKING'; phase = 'LICENSE';
    (async () => {
      try {
        const raw = atob(encoded);
        if (!raw.length || raw.length > 16384) throw new Error();
        const challenge = parse(raw);
        if (!Array.isArray(challenge.kids) || challenge.kids.length < 1 || challenge.kids.length > 16 ||
          new Set(challenge.kids).size !== challenge.kids.length ||
          challenge.kids.some(kid => typeof kid !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(kid)) ||
          Object.keys(challenge).some(key => !['kids', 'type'].includes(key)) ||
          (challenge.type !== undefined && challenge.type !== 'temporary')) throw new Error();
        const fresh = await json(license, { method: 'POST', credentials: 'omit',
          headers: { 'Content-Type': 'application/json' }, body: new TextEncoder().encode(raw) }, 65536);
        alive();
        const serialized = stringify(fresh);
        if (isolateHelper) {
          // Opaque pass-through only: the native owner hands these bytes and
          // this identity to the isolate helper for the same fresh CDM.
          const opaque = new TextEncoder().encode(serialized);
          try { response = new TextEncoder().encode(stringify({ input: base64(opaque), userId: user.userId })); }
          finally { opaque.fill(0); }
          if (response.byteLength > 98304) throw new Error();
          state = 'RESPONSE';
          return;
        }
        const input = new TextEncoder().encode(serialized);
        let processed;
        try { processed = operation(input.buffer, user.userId); }
        finally { input.fill(0); }
        const output = new Uint8Array(processed);
        let normalized;
        try {
          if (output.byteLength < 1 || output.byteLength > 65536) throw new Error();
          normalized = parse(new TextDecoder('utf-8', { fatal: true }).decode(output));
        } finally { output.fill(0); }
        alive();
        // Standard Clear Key/JWK serialization only; no proprietary transform,
        // key output, persistence or reuse. Opaque bytes go to the same fresh CDM.
        if (!Array.isArray(normalized.keys) || normalized.keys.length < 1 || normalized.keys.length > 16) throw new Error();
        const keys = normalized.keys.map(key => {
          if (!key || typeof key.kid !== 'string' || typeof key.k !== 'string') throw new Error();
          const kid = key.kid.replace(/=+$/, '');
          const k = key.k.replace(/=+$/, '');
          if (!/^[A-Za-z0-9_-]{22}$/.test(kid) || !/^[A-Za-z0-9_-]{22}$/.test(k) ||
            !challenge.kids.includes(kid)) throw new Error();
          return { kty: 'oct', k, kid };
        });
        if (new Set(keys.map(key => key.kid)).size !== keys.length || keys.length !== challenge.kids.length) throw new Error();
        response = new TextEncoder().encode(stringify({ keys, type: 'temporary' }));
        if (response.byteLength > 65536) throw new Error();
        state = 'RESPONSE';
      } catch { stop(true); }
    })();
    return 'WORKING';
  };
  // Kotlin drives each step after the run's identity (#1300). The page
  // performs the step's request with the provider's own modules and holds the
  // answer for Kotlin to read back; Kotlin reads it with the shared core and
  // hands back only what the next step needs. Phases stay the page's.
  const replyChunk = 262144;
  let nextReply = 0;
  // Kotlin may call only the next steps; any other call ends the run.
  const next = (...names) => { if (!stopped) steps = new Set(names); };
  const hold = work => {
    const handle = ++nextReply;
    replies.set(handle, Object.freeze({ state: 'PENDING' }));
    work.then(text => {
      if (!stopped && replies.has(handle)) replies.set(handle, Object.freeze({ state: 'DONE', text }));
    }, () => stop(true));
    return handle;
  };
  // A provider answer as text. Its decoding failure keeps the old categories:
  // a JSON answer's is a validation refusal, the region page's not.
  const answer = async (url, options, maximum, page = false) => {
    const bytes = await fetchBytes(url, options, maximum);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { if (page) throw new Error(); refuseResponse(); }
    finally { bytes.fill(0); }
  };
  // Kotlin's handoffs are bounded JSON values; they decode as before.
  const handed = text => {
    if (typeof text !== 'string' || text.length > 1024 * 1024) throw new Error();
    return parseBoundedJsonText(text);
  };
  const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const expiry = value => Number.isSafeInteger(value) && value > 0;
  const prefix = value => value === null || typeof value === 'string' && value.length >= 1 && value.length <= 512;
  // The phases Kotlin may name for a refusal, beside the current one.
  const refusals = new Set(['REPLAY_FREE', 'REPLAY_WINDOW', 'REPLAY_RENTAL', 'REPLAY_PRECEDENCE', 'REPLAY_DEVICE',
    'REPLAY_TRIAL', 'REPLAY_PARTNER', 'REPLAY_EXTERNAL_CONTENT', 'REPLAY_EXTERNAL_PROVIDER', 'REPLAY_AUTHORITIES',
    'REPLAY_TERMS', 'SLOT_FREE', 'SLOT_RESTRICTIONS', 'SLOT_WINDOW', 'SLOT_NOT_STARTED', 'SOURCE',
    'CHANNEL_ENVELOPE_REFUSED', 'CHANNEL_SELECTION_REFUSED', 'CHANNEL_UNAVAILABLE', 'CHANNEL_PLAYLIST_REFUSED',
    'CHANNEL_DRM_REFUSED', 'CHANNEL_ALTERNATE_REFUSED']);
  // The replay deliveries the host's player can play (#1563), as the core's
  // AbemaReplayDelivery names them: Android's DASH Clear Key path by default.
  const replayDeliveries = {
    dashCustomClearKey: { technology: 'dash', rawKey: false },
    hlsCustomRawKey: { technology: 'hls', rawKey: true },
  };
  window.__tachiaiStartNativeBootstrap = (nonce, replay, requestedEpisode, requestedChannel, requestedSlot, requestedAccount, requestedChannelDiagnostic, requestedModernChannelContext, requestedContinuousSlotPlayback, requestedIsolateHelper, requestedAccountDeferred, requestedReplayDeliveries) => {
    const configured = requestedEpisode !== undefined;
    const configuredChannel = requestedChannel !== undefined;
    const configuredSlot = requestedSlot !== undefined;
    if (requestedContinuousSlotPlayback !== undefined && typeof requestedContinuousSlotPlayback !== 'boolean') return;
    const continuous = requestedContinuousSlotPlayback === true;
    if (continuous && (!configuredSlot || !replay || requestedChannelDiagnostic === true || requestedModernChannelContext === true)) return;
    if (requestedChannelDiagnostic !== undefined && typeof requestedChannelDiagnostic !== 'boolean') return;
    if (requestedIsolateHelper !== undefined && typeof requestedIsolateHelper !== 'boolean') return;
    if (requestedAccountDeferred !== undefined && typeof requestedAccountDeferred !== 'boolean') return;
    if (requestedReplayDeliveries !== undefined && (!Array.isArray(requestedReplayDeliveries) ||
      !requestedReplayDeliveries.length || requestedReplayDeliveries.length > 2 ||
      new Set(requestedReplayDeliveries).size !== requestedReplayDeliveries.length ||
      requestedReplayDeliveries.some(name => typeof name !== 'string' || !Object.hasOwn(replayDeliveries, name)))) return;
    const playable = (requestedReplayDeliveries ?? ['dashCustomClearKey']).map(name => replayDeliveries[name]);
    // As the core reads a slot (abemaBootstrapDeliverySlot): a host that plays
    // DASH uses the advertised playlists, so only another asks the gateway.
    const slotByResource = !playable.includes(replayDeliveries.dashCustomClearKey);
    // A deferred host receives its saved-account result, or GUEST, once via
    // account(). Diagnostic channel modes still require it at start.
    const deferred = requestedAccountDeferred === true;
    if (deferred && (requestedAccount !== undefined || requestedChannelDiagnostic === true ||
      requestedModernChannelContext === true)) return;
    const channelDiagnostic = requestedChannelDiagnostic === true;
    if (channelDiagnostic && (!configuredChannel || replay || requestedAccount == null)) return;
    if (requestedModernChannelContext !== undefined && typeof requestedModernChannelContext !== 'boolean') return;
    if (requestedModernChannelContext === true && (!channelDiagnostic || !configuredChannel || replay || requestedAccount == null)) return;
    // Kotlin checks each identity with the shared core before it starts the
    // page (#1374); the page only refuses the wrong kind of argument.
    if (configuredSlot && (configured || configuredChannel || !replay || typeof requestedSlot !== 'string' ||
      requestedSlot.split('/').length !== 2)) return;
    if (configuredChannel && (configured || replay || typeof requestedChannel !== 'string')) return;
    if (configured && (!replay || typeof requestedEpisode !== 'string')) return;
    const episodeId = configured ? requestedEpisode : '394-72_s10_p8529';
    const slotRequest = configuredSlot ? requestedSlot.split('/') : undefined;
    const channelId = configuredSlot ? slotRequest[0] : configuredChannel ? requestedChannel : 'abema-news';
    if (!/^[a-f0-9]{32}$/.test(nonce) || typeof replay !== 'boolean' || stopped || initialized) { stop(true); return; }
    initialized = true;
    continuousSlotPlayback = continuous;
    isolateHelper = requestedIsolateHelper === true;
    modernContext = requestedModernChannelContext === true;
    const name = '__tachiaiNative_' + nonce;
    const accountOffer = deferred ? new Promise(resolve => { offerAccount = resolve; }) : undefined;
    let load, deviceId, browser, clientInfo, flags;
    // The source being prepared: replay, channel (a slot's live channel too) or slot.
    let content, stream, linearSlot = false, channelSlot = false, pendingTimeline, deviceTypeId;
    // One step Kotlin calls. A call out of turn, or one that throws, ends the run.
    const run = (step, body) => {
      if (!usable()) return null;
      if (!steps.has(step)) { stop(true); return null; }
      steps = new Set();
      try { return body(); } catch { stop(true); return null; }
    };
    const regionStep = () => configuredSlot ? 'SLOT' : 'CHANNEL';
    const afterRegion = () => configuredSlot ? 'slot' : 'context';
    // Every request URL is the shared core's, handed in by Kotlin (#1374).
    const requestURL = value => {
      if (typeof value !== 'string' || !value || value.length > 4096) throw new Error();
      return value;
    };
    const fetchChannels = url => {
      if (channelDiagnostic) phase = 'CHANNEL_REQUEST';
      return answer(url, { credentials: 'omit' }, configuredChannel || channelSlot ? 512 * 1024 : 1024 * 1024)
        .then(text => { next('channelSource'); return text; });
    };
    const ready = () => { alive(); phase = 'READY'; state = 'READY'; return 'READY'; };
    Object.defineProperty(window, name, { configurable: true, value: Object.freeze({
      status: () => { usable(); return state; },
      metadata: () => stringify(phase === 'SLOT_NOT_STARTED' && slotStartAt !== undefined ?
        { phase, modules: count, lastModule, http, failure, startAt: slotStartAt } :
        { phase, modules: count, lastModule, http, failure }),
      selectedSource: () => usable() && state === 'READY' ? selected : null,
      playbackAvailability: () => {
        if (!usable() || state !== 'READY') return null;
        // The native account lease enforces account expiry and follows a
        // same-account renewal, so the selected window excludes it.
        const expiries = [sourceExpiry, slotPremiumExpiry, slotChaseExpiry]
          .filter(value => value !== undefined);
        return stringify({ uri: selected, expiresAtMs: expiries.length ? Math.min(...expiries) : null });
      },
      sourceBinding: () => usable() && state === 'READY' && replay && !configuredSlot ? stringify({ episodeId: selectedEpisode, uri: selected }) : null,
      channelBinding: () => usable() && state === 'READY' && !replay ? stringify({ channelId: selectedChannel, uri: selected }) : null,
      timelineThumbnails: () => usable() && state === 'READY' && replay && timeline !== undefined ? timeline : null,
      slotBinding: () => usable() && state === 'READY' && configuredSlot ?
        stringify({ channelId: selectedChannel, slotId: selectedSlot, uri: selected,
          ...(selectedChase ? { chase: true } : selectedLinear ? { linear: true } : {}) }) : null,
      account: encoded => {
        if (!usable() || !offerAccount) return 'REFUSED';
        const offer = offerAccount;
        offerAccount = undefined;
        if (encoded === 'GUEST') { offer(null); return 'ACCEPTED'; }
        try {
          if (typeof encoded !== 'string' || encoded.length > 16384 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error();
          const value = parse(atob(encoded));
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
          offer(value);
          return 'ACCEPTED';
        } catch { remember('RESPONSE_VALIDATION_REFUSED'); stop(true); return 'REFUSED'; }
      },
      // The step Kotlin may call next, once the run's identity is ready.
      step: () => usable() && steps.size ? [...steps].join(',') : null,
      // What the media token names: the browser's language and time zone.
      locale: () => usable() && steps.has('token') ? stringify({ language: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) : null,
      reply: handle => {
        const entry = usable() && replies.get(handle);
        if (!entry) return null;
        return stringify({ state: entry.state, ...(entry.state === 'DONE' ? { length: entry.text.length } : {}) });
      },
      // A chunk never ends between the halves of a surrogate pair.
      body: (handle, offset) => {
        const entry = usable() && replies.get(handle);
        if (!entry || entry.state !== 'DONE' || !Number.isSafeInteger(offset) || offset < 0 || offset > entry.text.length) return null;
        let to = Math.min(offset + replyChunk, entry.text.length);
        const last = entry.text.charCodeAt(to - 1);
        if (to < entry.text.length && last >= 0xd800 && last <= 0xdbff) to--;
        return entry.text.slice(offset, to);
      },
      release: handle => { replies.delete(handle); },
      token: url => run('token', () => {
        // No refresh is attempted; only this foreground bootstrap owns the grant.
        return hold(answer(requestURL(url), { credentials: 'omit', headers: { Authorization: 'Bearer ' + user.accessToken } }, 65536)
          .then(text => { next('mediaToken'); return text; }));
      }),
      // The token Kotlin read from the token answer, and the app version the
      // client names.
      mediaToken: (value, appVersion) => run('mediaToken', () => {
        if (typeof value !== 'string' || !value || value.length > 8192 ||
          typeof appVersion !== 'string' || !appVersion || appVersion.length > 64) throw new Error();
        user.mediaToken = value;
        state = 'WAITING_SOURCE'; phase = 'CONTENT';
        // Source/session construction below is supplied from reviewed provider
        // interfaces; never fall back to the original page or a guessed MPD.
        browser = load(60506).N;
        clientInfo = {
          app: { type: load(87328).xl() ? 'web' : 'webmobile', version: appVersion, environment: 'production' },
          appEngine: { name: browser.browser.name, version: browser.browser.version },
          os: { name: browser.os.name, version: browser.os.version },
          device: { id: deviceId, mode: 'normal' },
          user: { id: user.userId, mediaToken: user.mediaToken },
        };
        // Invoke the provider's uninitialized/default feature adapter unchanged.
        // Current remote flag evaluation is not established by this prototype.
        flags = { getValue: (name, fallback) => load(17453).sD().stringVariation(name, fallback) };
        if (configuredSlot) {
          // Fixed public HTML is read as data in this cookie-free owned runtime.
          // Never load/execute the page or fabricate GPS/country/timezone. A CDN200,
          // saved route, returned playlist or Japan-only policy is not positive region proof.
          phase = 'SLOT_REGION';
          next('region');
        } else if (!replay) {
          if (modernContext) { phase = 'CHANNEL_REGION'; next('region'); }
          else next('channels');
        } else next('program');
        return 'ACCEPTED';
      }),
      // The public region page, for the slot or the modern channel context.
      region: url => run('region', () => {
        // The caller owns this role. Provider data cannot supply phase names.
        phase = regionStep() + '_REGION_PAGE';
        return hold(answer(requestURL(url), { credentials: 'omit', cache: 'no-store' }, 512 * 1024, true)
          .then(text => { next('regionCheck', afterRegion()); return text; }));
      }),
      // Provider status=true requires this additional CDN check. Requiring200
      // rather than its transport-error fallback is a stricter local refusal;
      // this status alone is never treated as returned Japan/country evidence.
      regionCheck: cdnURL => run('regionCheck', () => {
        const url = requestURL(cdnURL);
        phase = regionStep() + '_REGION_CDN';
        return hold(fetchBytes(url, { credentials: 'omit', cache: 'no-store' }, 4096)
          .then(checked => { checked.fill(0); alive(); next(afterRegion()); return ''; }));
      }),
      slot: url => run('slot', () => {
        alive();
        phase = 'CONTENT';
        return hold(answer(requestURL(url), {
          credentials: 'omit', cache: 'no-store', headers: { Authorization: 'Bearer ' + user.accessToken },
        }, 512 * 1024).then(text => { next('linear', 'slotSource', ...(slotByResource ? ['slotStreams'] : [])); return text; }));
      }),
      // An airing slot plays its live channel. Linear viewing is a deliberate
      // mode chosen from the fresh occurrence, not Chase entitlement or a
      // fallback from a refused source. Its original account lifetime remains
      // active across subsequent channel broadcasts.
      linear: () => run('linear', () => {
        phase = 'SLOT_RESTRICTIONS';
        slotPremiumExpiry = slotPremiumCandidate = slotChaseCandidate = slotChaseExpiry = undefined;
        modernContext = accountExpiry !== undefined;
        linearSlot = channelSlot = true;
        if (modernContext) { phase = 'CHANNEL_REGION'; next('context'); }
        else next('channels');
        return modernContext ? 'MODERN' : 'LEGACY';
      }),
      // The modern channel context with the region object Kotlin read: the
      // division and device type ID the provider chose, for Kotlin's channel
      // list URL.
      context: regionText => run('context', () => {
        const region = handed(regionText);
        if (!record(region)) throw new Error();
        return hold((async () => {
          alive();
          window.__CLIENT_REGION__ = region;
          installRamContext(load, user);
          phase = 'CHANNEL_DEVICE';
          const timer = setTimeout(() => { if (!stopped) { remember('TIMER_EXPIRED'); stop(true); } }, __ABEMA_REQUEST_MS__);
          let result;
          try { result = await load(44680).L().getDeviceTypeId(); }
          finally { clearTimeout(timer); }
          alive();
          if (!result || deviceRequests !== 1 || (result.ok !== true && result.ok !== false)) refuseContext();
          if (result.ok) {
            deviceTypeId = result.val?.deviceTypeId;
            if (deviceStatus !== 200 || deviceTypeId !== deviceResponseId ||
              deviceTypeId !== undefined && !validDeviceId(deviceTypeId)) refuseContext();
          } else if (![400, 500].includes(deviceStatus)) refuseContext();
          const division = load(42561).w();
          if (!division || typeof division !== 'object' || Array.isArray(division) ||
            (region.divisionCode === 0 ? Object.keys(division).length !== 0 :
              Object.keys(division).join(',') !== 'division' || division.division !== region.divisionCode)) refuseContext();
          next('modernChannels');
          return stringify({ division: region.divisionCode === 0 ? null : division.division,
            dtid: deviceTypeId === undefined ? null : String(deviceTypeId) });
        })());
      }),
      modernChannels: url => run('modernChannels', () => hold(fetchChannels(requestURL(url)))),
      channels: url => run('channels', () => hold(fetchChannels(requestURL(url)))),
      // The selected channel object Kotlin read from the channel list; the
      // provider's selector picks its source.
      channelSource: channelText => run('channelSource', () => {
        if (channelDiagnostic) phase = 'CHANNEL_RESPONSE';
        const channel = handed(channelText);
        if (!record(channel) || channel.id !== channelId || !record(channel.playback) ||
          typeof channel.playback.dash !== 'string') throw new Error();
        phase = 'SOURCE';
        const model = modernContext ? load(40579).c.fromObject(channel) : null;
        if (modernContext && (model.id !== channelId || model.playlists?.dash !== channel.playback.dash ||
          model.status?.drm !== (channel.status?.drm ?? false) ||
          model.playlists?.yospace?.dash !== (channel.playback.yospace?.dash ?? (channel.playback.yospace !== undefined ? '' : undefined)))) refuseContext();
        // Fresh owned identity + advertised playlists, not the full player's
        // global token store. Only the modern context supplies the verified
        // device ID. No ad cluster is invented or plain/ad-free selection forced.
        selected = load(21470).tw({ sourceParam: { type: load(68610).Y1.Streaming,
          playlists: modernContext ? model.playlists : channel.playback, isDrm: channel.status?.drm === true,
          contentId: channel.id, mediaToken: user.mediaToken,
          ...(modernContext ? { dtid: deviceTypeId ?? null } : {}) },
          preferDashPlaylist: true, enforcePlainStream: false, ua: browser });
        if (typeof selected !== 'string' || !selected) throw new Error();
        // The provider may leave an advertised alternate unused. Its selector
        // performs no I/O; Kotlin binds the returned choice before any native
        // request, preserving its advertisement decision without a second selection.
        next('license');
        return stringify({ uri: selected, dtid: modernContext && deviceTypeId !== undefined ? String(deviceTypeId) : null });
      }),
      program: url => run('program', () => {
        return hold(answer(requestURL(url), {
          credentials: 'omit', headers: { Authorization: 'Bearer ' + user.accessToken },
        }, 512 * 1024).then(text => { next('programSource'); return text; }));
      }),
      // The program answer still held, with what Kotlin read from it: the
      // provider's DTO and gateway choose the stream.
      // With the gateway URL Kotlin built for a configured program's arin.
      programSource: (handle, arin, expiresAtMs, timelinePrefix, gateway) => run('programSource', () => {
        const entry = replies.get(handle);
        replies.delete(handle);
        if (entry?.state !== 'DONE' || typeof arin !== 'string' || !arin || !expiry(expiresAtMs) ||
          !prefix(timelinePrefix) || (configured ? typeof gateway !== 'string' : gateway !== null)) throw new Error();
        let metadata;
        try { metadata = parseBoundedJsonText(entry.text); } catch { refuseResponse(); }
        // Publish the selected availability window for the native host to
        // enforce after helper takeover; it is not a fixed app session limit.
        phase = 'REPLAY_TERMS';
        sourceExpiry = expiresAtMs;
        sourceWall = Date.now();
        alive();
        phase = 'CONTENT';
        const program = load(91060).OW.fromJSON(metadata);
        if (program.id !== episodeId || program.playback?.arin !== arin) throw new Error();
        content = { source: { type: 'program', programId: episodeId, arin } };
        timeline = timelinePrefix ?? undefined;
        if (configured) expectedGateway = requestURL(gateway);
        return hold((async () => {
          const useCase = 'vod';
          phase = 'SOURCE';
          const providerFilter = new (load(18278).WebStreamFilter)(clientInfo, content.source, flags);
          const mapping = load(43306);
          // The host's player plays the provider's custom system only, in the
          // deliveries it named (#1563): Android protected DASH with the custom
          // Clear Key configuration, iPhone raw-key HLS; never Widevine or
          // FairPlay. Filter only real playback capabilities before unchanged
          // provider ad ordering.
          const nativeFilter = {
            isAvailableStream: async (stream, kind) =>
              playable.some(delivery => mapping.STREAMING_TECHNOLOGY_MAPPING[stream.streamingTechnology] === delivery.technology &&
                mapping.isRawKeyStream(stream) === delivery.rawKey) &&
              stream.drm?.systemId === mapping.DRM_SYSTEMID_MAPPING.custom &&
              await providerFilter.isAvailableStream(stream, kind),
            isAvailableManifest: (manifest, kind) => providerFilter.isAvailableManifest(manifest, kind),
          };
          const gateway = new (load(17046).PlaybackResourceGateway)(content,
            nativeFilter,
            new (load(29067).WebManifestComparator)(), load(87).DOMAINS);
          const streams = await gateway.fetchAvailableStreams(useCase);
          alive();
          if (!Array.isArray(streams) || !streams.length) throw new Error();
          stream = streams[0];
          if (!playable.some(delivery => stream.streamingTechnology === delivery.technology &&
            (stream.isRawKey === true) === delivery.rawKey) || stream.drm !== 'custom' ||
            !Array.isArray(stream.manifestChain) || !stream.manifestChain.length) throw new Error();
          const manifest = stream.manifestChain[0];
          // Do not search for a different/ad-free source. CSAI orchestrates a separate
          // client ad player; its presence is not evidence of a server access gate.
          // The user requested removing our adapter prerequisite for this experiment.
          // Keep the original selected content URL and query/configuration builders.
          const modes = load(45808).PlaybackResourceAdInsertionMode;
          const directModes = [modes.AD_INSERTION_MODE_NONE, modes.AD_INSERTION_MODE_CSAI,
            modes.AD_INSERTION_MODE_ABEMA_DEFAULT].filter(mode => mode !== undefined);
          if (!directModes.includes(manifest.adInsertion?.mode)) {
            // MediaTailor needs the server-returned session manifest, not this URL.
            // This is missing source resolution, not an ad-completion requirement.
            phase = modes.AD_INSERTION_MODE_MEDIATAILOR !== undefined &&
              manifest.adInsertion?.mode === modes.AD_INSERTION_MODE_MEDIATAILOR ?
              'SOURCE_SESSION_REQUIRED' : 'SOURCE_MODE_UNSUPPORTED';
            throw new Error();
          }
          const url = new URL(manifest.url), manifestQuery = [];
          for (const [name, value] of load(32025).getManifestQuery({ useCase, isAdEnabled: true,
            appType: clientInfo.app.type, stream, manifest, contentSourceType: content.source.type,
            safariMaxHeight: undefined })) if (value !== undefined) {
            url.searchParams.append(name, value);
            manifestQuery.push({ name: String(name), value: String(value) });
          }
          selected = load(65364).createMediaURL({ playbackURL: url.href, content,
            query: { t: user.mediaToken, enc: 'clear', dtid: content.source.deviceTypeId } });
          if (typeof selected !== 'string' || selected.length > 2048 || typeof manifest.url !== 'string' ||
            manifest.url.length > 2048 || manifestQuery.length > 64) throw new Error();
          next('license');
          // What the native host checks with the shared core (#1373): the
          // stream (abemaReplayStreamAllowed) and the selection's binding to
          // the advertised manifest and these manifest-query pairs
          // (abemaReplaySourceBound).
          const adMode = manifest.adInsertion.mode === modes.AD_INSERTION_MODE_NONE ? 'NONE' :
            manifest.adInsertion.mode === modes.AD_INSERTION_MODE_CSAI ? 'CSAI' : 'ABEMA_DEFAULT';
          return stringify({ uri: selected, advertised: manifest.url, manifestQuery,
            stream: { technology: stream.streamingTechnology, systemId: mapping.DRM_SYSTEMID_MAPPING[stream.drm],
              rawKey: stream.isRawKey === true, adMode } });
        })());
      }),
      // Observation only (#1563): the stream classes the provider's gateway
      // offers for a slot's playback resource, by use case, with the
      // provider's own filter verdict. No stream is selected, and the result
      // holds classes, counts and verdicts, never a URL, name or identity.
      slotStreams: (arin, gateway) => run('slotStreams', () => {
        if (typeof arin !== 'string' || !arin) throw new Error();
        phase = 'SOURCE';
        content = { source: { type: 'slot', channelId, slotId: slotRequest[1], arin } };
        expectedGateway = requestURL(gateway);
        return hold((async () => {
          const providerFilter = new (load(18278).WebStreamFilter)(clientInfo, content.source, flags);
          const mapping = load(43306);
          const modes = load(45808).PlaybackResourceAdInsertionMode;
          const named = (values, value) => Object.keys(values).find(key => values[key] === value);
          const rows = [];
          const observe = {
            isAvailableStream: async (stream, kind) => {
              const manifests = Array.isArray(stream.manifests) ? stream.manifests : [];
              const technology = mapping.STREAMING_TECHNOLOGY_MAPPING[stream.streamingTechnology];
              const system = stream.drm ? named(mapping.DRM_SYSTEMID_MAPPING, stream.drm.systemId) ?? 'other' : 'none';
              const rawKey = mapping.isRawKeyStream(stream);
              const provider = await providerFilter.isAvailableStream(stream, kind);
              if (rows.length < 64) rows.push({ kind, technology: technology ?? 'other', system, rawKey, provider,
                playable: provider && system === 'custom' &&
                  playable.some(delivery => delivery.technology === technology && delivery.rawKey === rawKey),
                manifests: manifests.length,
                ads: [...new Set(manifests.map(manifest => manifest.adInsertion === undefined ? 'absent' :
                  (named(modes, manifest.adInsertion.mode) ?? 'other').replace('AD_INSERTION_MODE_', '')))],
                // The core will accept only a manifest that names its slot.
                named: manifests.filter(manifest => { try {
                  return new URL(manifest.url).pathname.split('/').some(part => part === slotRequest[1] || part.startsWith(slotRequest[1] + '.'));
                } catch { return false; } }).length });
              return false;
            },
            isAvailableManifest: () => false,
          };
          const gatewayReader = new (load(17046).PlaybackResourceGateway)(content, observe,
            new (load(29067).WebManifestComparator)(), load(87).DOMAINS);
          http = 0;
          for (const kind of ['vod', 'chaseplay', 'live', 'low_latency', 'trial']) {
            // With nothing admitted the gateway ends each use case by throwing.
            try { await gatewayReader.fetchAvailableStreams(kind); } catch {}
            alive();
            // An unanswered gateway is a refusal, not an empty offer.
            if (http !== 200) throw new Error();
          }
          return stringify(rows);
        })());
      }),
      // What Kotlin read from the slot answer: its advertised playlist object
      // and window, Chase or catch-up.
      slotSource: (playlistsText, chase, expiresAtMs, timelinePrefix) => run('slotSource', () => {
        if (typeof chase !== 'boolean' || !expiry(expiresAtMs) || !prefix(timelinePrefix) || chase && timelinePrefix !== null) throw new Error();
        if (continuousSlotPlayback && slotPremiumCandidate !== undefined) {
          slotPremiumExpiry = slotPremiumCandidate;
          slotPremiumCandidate = undefined;
          alive();
        }
        phase = 'SLOT_WINDOW';
        // Ended ordinary catch-up keeps its existing independent Free/Premium
        // windows. Unused Chase candidates never grant or truncate this arm.
        if (chase) {
          if (!slotChaseCandidate || slotChaseCandidate.expiresAtMs <= Date.now()) throw new Error();
          slotChaseExpiry = slotChaseCandidate.expiresAtMs;
        }
        sourceExpiry = expiresAtMs;
        sourceWall = Date.now();
        alive();
        const playlists = handed(playlistsText);
        phase = 'SOURCE';
        if (!record(playlists)) throw new Error();
        // Provider initial ad-cluster0 and absent device classification are verified
        // defaults. Keep truthful Android UA, unchanged ad selection, and no forced
        // plain mode or invented completion/tracking. Separate IMA remains outside
        // the user-approved debug native path, as for existing configured episodes.
        // Kotlin's read refuses a DRM-marked slot.
        selected = load(21470).tw({ sourceParam: { type: load(68610).Y1.Streaming,
          playlists, isDrm: false, contentId: slotRequest[1],
          mediaToken: user.mediaToken, cffId: 0, dtid: null },
          preferDashPlaylist: true, enforcePlainStream: false, ua: browser });
        if (typeof selected !== 'string' || !selected) throw new Error();
        selectedChase = chase;
        pendingTimeline = timelinePrefix ?? undefined;
        next('license');
        return stringify({ uri: selected });
      }),
      // After Kotlin accepts the selected source: the license configuration.
      // A channel or slot's legacy license is Kotlin's URL; a replay's is the
      // provider's configuration, which Kotlin checks before ready (#1374).
      license: url => run('license', () => {
        phase = 'CONFIG';
        if (configuredSlot && !linearSlot) {
          license = requestURL(url);
          selectedChannel = channelId;
          selectedSlot = slotRequest[1];
          timeline = pendingTimeline;
        } else if (!replay || linearSlot) {
          license = requestURL(url);
          selectedChannel = channelId;
          if (linearSlot) { selectedSlot = slotRequest[1]; selectedLinear = true; }
        } else {
          if (url !== null) throw new Error();
          const configuration = load(73418).createConfiguration(stream.drm, stream.licenseTemplateURL,
            stream.certificateTemplateURL, clientInfo, content);
          if (configuration?.keySystemId !== load(75284).CUSTOM_KEY_SYSTEM_ID ||
            typeof configuration.licenseUrl !== 'string') throw new Error();
          selectedEpisode = episodeId;
          license = requestURL(configuration.licenseUrl);
        }
        next('ready');
        return stringify({ uri: license });
      }),
      ready: () => run('ready', ready),
      // Kotlin's refusal of an answer: a closed phase or the current one, a
      // closed category and, for a future slot, its start in epoch seconds.
      refuse: (refusedPhase, category, startAt) => {
        if (stopped) return null;
        if ((refusedPhase !== null && !refusals.has(refusedPhase)) ||
          !['RESPONSE_VALIDATION_REFUSED', 'UNKNOWN', 'TIMER_EXPIRED'].includes(category) ||
          (refusedPhase === 'SLOT_NOT_STARTED') !== (startAt !== undefined) ||
          (startAt !== undefined && (!Number.isSafeInteger(startAt) || startAt <= 0 || startAt >= 100000000000))) {
          stop(true); return null;
        }
        if (refusedPhase !== null) phase = refusedPhase;
        if (startAt !== undefined) slotStartAt = startAt;
        remember(category);
        stop(true);
        return 'REFUSED';
      },
      begin,
      take: () => { if (!usable() || state !== 'RESPONSE' || !response) return null;
        const encoded = base64(response); stop(); return encoded; },
      stop: () => stop(false, true),
    }) });
    (async () => {
      try {
        load = loadModules();
        if ((configured || configuredChannel || configuredSlot) && load(74284).kt?.api !== 'https://api.p-c3-e.abema-tv.com') throw new Error();
        const utilities = load(27594);
        const helper = load(14405);
        operation = (helper.__esModule ? helper.default : helper)(utilities.__esModule ? utilities.default : utilities);
        if (typeof operation !== 'function') throw new Error();
        if (deferred) {
          state = 'WAITING_ACCOUNT'; phase = 'ACCOUNT';
          const offered = await accountOffer;
          alive();
          state = 'WAITING_SESSION';
          requestedAccount = offered === null ? undefined : offered;
        }
        if (requestedAccount !== undefined) {
          phase = 'ACCOUNT';
          if (!requestedAccount || typeof requestedAccount !== 'object' || Array.isArray(requestedAccount)) refuseResponse();
          const premiumPresent = Object.hasOwn(requestedAccount, 'slotPremium');
          const chasePresent = Object.hasOwn(requestedAccount, 'slotChase');
          const accountKeys = ['bearer', 'deviceId', 'expiresAtMs', 'userId'];
          if (premiumPresent) accountKeys.push('slotPremium');
          if (chasePresent) accountKeys.push('slotChase');
          if (Object.keys(requestedAccount).sort().join(',') !== accountKeys.sort().join(',')) refuseResponse();
          const { userId, bearer, expiresAtMs, deviceId: boundDevice } = requestedAccount;
          if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(userId) ||
            typeof bearer !== 'string' || bearer.length < 1 || bearer.length > 6144 || !/^[\x21-\x7e]+$/.test(bearer) ||
            typeof boundDevice !== 'string' || boundDevice.length < 1 || boundDevice.length > 256 || !/^[\x21-\x7e]+$/.test(boundDevice) ||
            !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) refuseResponse();
          accountExpiry = expiresAtMs; accountWall = Date.now();
          if (premiumPresent) {
            const premium = requestedAccount.slotPremium;
            if (!configuredSlot || !premium || typeof premium !== 'object' || Array.isArray(premium) ||
              Object.keys(premium).sort().join(',') !== 'channelId,expiresAtMs,slotId' ||
              premium.channelId !== slotRequest[0] || premium.slotId !== slotRequest[1] ||
              !Number.isSafeInteger(premium.expiresAtMs) || premium.expiresAtMs <= 0 ||
              (!continuous && premium.expiresAtMs <= accountWall)) refuseResponse();
            if (continuous) slotPremiumCandidate = premium.expiresAtMs;
            else slotPremiumExpiry = premium.expiresAtMs;
          }
          if (chasePresent) {
            const chase = requestedAccount.slotChase;
            if (!configuredSlot || !chase || typeof chase !== 'object' || Array.isArray(chase) ||
              Object.keys(chase).sort().join(',') !== 'channelId,expiresAtMs,slotId' ||
              chase.channelId !== slotRequest[0] || chase.slotId !== slotRequest[1] ||
              !Number.isSafeInteger(chase.expiresAtMs) || chase.expiresAtMs <= 0) refuseResponse();
            // An unused candidate may expire without revoking ordinary ended
            // playback. Only the selected Chase arm activates its lifetime;
            // Kotlin claims its authorities against the slot.
            slotChaseCandidate = { expiresAtMs: chase.expiresAtMs };
          }
          deviceId = boundDevice;
          user = { userId, accessToken: bearer };
          requestedAccount = undefined;
          alive();
        } else {
          deviceId = crypto.randomUUID();
          phase = 'GUEST';
          const guest = load(2833);
          const applicationKeySecret = await guest.b2(deviceId, guest.B9());
          alive();
          const request = load(5304).rM.toJSON({ deviceType: load(50052).bq.DEVICE_TYPE_WEB,
            applicationKeySecret, deviceId });
          const guestReply = await json(new URL(load(24968).T.LOGIN_GUEST, location.origin), {
            method: 'POST', credentials: configured || configuredChannel || configuredSlot ? 'omit' : 'include', headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: stringify(request),
          }, 65536);
          if ((configured || configuredChannel || configuredSlot) && (typeof guestReply?.user_id !== 'string' || typeof guestReply?.access_token !== 'string' ||
            !guestReply.user_id || guestReply.user_id.length > 256 || !guestReply.access_token || guestReply.access_token.length > 8192)) throw new Error();
          user = load(5304).V8.fromJSON(guestReply);
        }
        if (typeof user.userId !== 'string' || typeof user.accessToken !== 'string' ||
          !user.userId || user.userId.length > 256 || !user.accessToken || user.accessToken.length > 8192) throw new Error();
        phase = 'MEDIA_TOKEN';
        next('token');
      } catch { stop(true); }
    })();
  };
})();
