// App-owned guest orchestration only. Provider algorithms remain unchanged in
// the separately downloaded, size/hash-verified public chunks.
(() => {
  'use strict';
  const nativeFetch = window.fetch.bind(window);
  const stringify = JSON.stringify.bind(JSON);
  const parse = JSON.parse.bind(JSON);
  const controllers = new Set();
  let state = 'WAITING';
  let failure = 'NONE';
  let started = false;
  let stopped = false;
  let guest;
  let accountExpires;
  let accountWall;
  // Replies held for Kotlin to read back (fetchApi).
  const replies = new Map();
  let challengeStarted;
  let budgetFailure = 'CHALLENGE_TIMEOUT';
  // The guest chain's steps so far (#1300): Kotlin asks for each one and the
  // shared core reads every answer; the page only builds request bodies with
  // the provider's own models and sends them.
  const reached = new Set();
  let challengeBody;
  let challengeRequestedAt;
  let challengeDeadline;
  let tokenBody;
  window.__LOADABLE_LOADED_CHUNKS__ = [];
  const stop = (category = 'NONE') => {
    stopped = true;
    failure = category;
    state = category === 'NONE' ? 'STOPPED' : 'REFUSED';
    guest = undefined;
    accountExpires = undefined;
    accountWall = undefined;
    replies.clear();
    challengeBody = undefined;
    tokenBody = undefined;
    for (const controller of controllers) controller.abort();
    controllers.clear();
  };
  const alive = () => {
    if (stopped) throw new Error();
    if (accountExpires !== undefined) {
      const now = Date.now();
      if (!Number.isSafeInteger(now) || now < accountWall || now >= accountExpires) {
        failure = 'RUNTIME'; throw new Error();
      }
      accountWall = now;
    }
    if (challengeStarted !== undefined) {
      const elapsed = performance.now() - challengeStarted;
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 45000) {
        failure = budgetFailure; throw new Error();
      }
    }
  };
  window.addEventListener('error', event => { event.preventDefault(); stop('RUNTIME'); }, true);
  window.addEventListener('unhandledrejection', event => { event.preventDefault(); stop('RUNTIME'); });
  // Unchanged module factories may not make their own network requests. This
  // closure alone owns the bounded guest and optional metadata/challenge requests.
  window.fetch = () => { stop('POLICY'); return Promise.reject(new Error()); };
  function loadModules() {
    const chunks = window.__LOADABLE_LOADED_CHUNKS__;
    if (!Array.isArray(chunks) || chunks.length !== 4) throw new Error();
    const factories = Object.create(null);
    const cache = Object.create(null);
    let count = 0;
    for (const chunk of chunks) {
      if (!Array.isArray(chunk) || !chunk[1] || typeof chunk[1] !== 'object') throw new Error();
      for (const [id, factory] of Object.entries(chunk[1])) {
        if (!/^\d+$/.test(id) || typeof factory !== 'function' || Object.hasOwn(factories, id)) throw new Error();
        factories[id] = factory;
      }
      // Never execute chunk application/runtime entry callbacks.
    }
    function load(id) {
      alive();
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
  // The default time limit is the shared core's one-request limit, put in
  // place by the host (AbemaHelperScripts.kt) before this script runs.
  async function boundedReply(url, options, project, prefix = '', maximum = 65536, timeout = __ABEMA_REQUEST_MS__) {
    alive();
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeout);
    const withinDeadline = () => {
      alive();
      if (controller.signal.aborted) throw new Error();
    };
    let reader;
    const categorizedRequest = prefix === 'EPISODE_' || prefix === 'CHALLENGE_' || prefix === 'SERIES_' || prefix === 'SLOT_' || prefix === 'SCHEDULE_' || prefix === 'SEARCH_' || prefix === 'REPLAY_';
    let refused = categorizedRequest ? 'TRANSPORT' : 'HTTP';
    const parts = [];
    try {
      const reply = await nativeFetch(url, { ...options, credentials: 'omit', cache: 'no-store',
        redirect: 'error', signal: controller.signal,
      });
      withinDeadline();
      if (categorizedRequest) {
        refused = 'RESPONSE';
        const status = reply?.status;
        if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error();
        if (status !== 200) {
          // Only reviewed closed categories leave JS. Do not open refusal
          // bodies or export arbitrary status values/request data.
          refused = [401, 403, 404, 410, 429].includes(status) ? 'HTTP_' + status :
            status >= 300 && status < 400 ? 'HTTP_3XX' :
            status >= 400 && status < 500 ? 'HTTP_4XX' :
            status >= 500 ? 'HTTP_5XX' : 'HTTP_OTHER';
          throw new Error();
        }
        if (reply.redirected) { refused = 'REDIRECT'; throw new Error(); }
        if (!reply.body) throw new Error();
      } else if (reply.status !== 200 || !reply.body || reply.redirected) throw new Error();
      refused = 'RESPONSE';
      reader = reply.body.getReader();
      let size = 0;
      for (;;) {
        const next = await reader.read();
        withinDeadline();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maximum) throw new Error();
        parts.push(next.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
      try { return project(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      finally { bytes.fill(0); }
    } catch {
      // A null prefix is one optional item of a larger operation: its refusal
      // is the caller's to handle and never becomes the operation's failure.
      if (prefix !== null && !stopped && failure !== budgetFailure && failure !== 'RUNTIME') failure = prefix + (controller.signal.aborted ? 'TIMEOUT' : refused);
      throw new Error();
    } finally {
      for (const part of parts) part.fill(0);
      try { await reader?.cancel(); } catch {}
      clearTimeout(timer);
      controllers.delete(controller);
    }
  }
  // Separate from boundedReply: only this explicit one-response observation
  // can read a refusal body, which the shared core reads (#1300). Success
  // bodies are never opened or decoded.
  async function tokenReply(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), __ABEMA_REQUEST_MS__);
    controllers.add(controller);
    const parts = [];
    let reader;
    let refused = 'TRANSPORT';
    const withinDeadline = () => {
      alive();
      const now = performance.now();
      if (!Number.isFinite(now) || now >= challengeDeadline) { failure = 'TOKEN_CHALLENGE_EXPIRED'; throw new Error(); }
      if (controller.signal.aborted) throw new Error();
    };
    try {
      // Both original request budget and private challenge lifetime are
      // checked immediately before the only admitted token POST.
      withinDeadline();
      const reply = await nativeFetch(url, { ...options, credentials: 'omit', cache: 'no-store',
        redirect: 'error', signal: controller.signal });
      withinDeadline();
      refused = 'RESPONSE';
      const status = reply?.status;
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error();
      if (reply.redirected) { refused = 'REDIRECT'; throw new Error(); }
      const http = status >= 200 && status < 300 ? 'HTTP_2XX_UNEXPECTED' :
        [400, 401, 403, 404, 410, 429].includes(status) ? 'HTTP_' + status :
        status >= 300 && status < 400 ? 'HTTP_3XX' : status >= 400 && status < 500 ? 'HTTP_4XX' :
        status >= 500 ? 'HTTP_5XX' : 'HTTP_OTHER';
      if (status < 400) {
        // Abort without even touching reply.body: no grant can be adopted.
        controller.abort();
        return { http, schema: 'NOT_READ', text: '' };
      }
      if (!reply.body) throw new Error();
      reader = reply.body.getReader();
      let size = 0;
      for (;;) {
        const next = await reader.read(); withinDeadline();
        if (next.done) break;
        if (!(next.value instanceof Uint8Array)) throw new Error();
        size += next.value.byteLength;
        parts.push(next.value);
        if (size > 65536) {
          controller.abort();
          return { http, schema: 'OVERSIZED', text: '' };
        }
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
      try {
        try { return { http, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; }
        catch { return { http, schema: 'INVALID_UTF8', text: '' }; }
      } finally { bytes.fill(0); }
    } catch {
      if (!stopped && ![budgetFailure, 'TOKEN_CHALLENGE_EXPIRED'].includes(failure))
        failure = 'TOKEN_' + (controller.signal.aborted ? 'TIMEOUT' : refused);
      throw new Error();
    } finally {
      controller.abort();
      for (const part of parts) part.fill(0);
      try { await reader?.cancel(); } catch {}
      clearTimeout(timer); controllers.delete(controller);
    }
  }
  // Every operation is a fetch wrapper (#1300): Kotlin builds each URL with
  // the shared core, this page fetches it with the guest's bearer and Kotlin
  // reads the body back in chunks for the core to parse. Kotlin admission
  // still gates every request.
  const fetchOperations = Object.freeze({ VERIFY_EPISODE: 'EPISODE_', FETCH_EPISODE: 'EPISODE_', FETCH_SERIES: 'SERIES_',
    FETCH_SLOT: 'SLOT_', FETCH_SCHEDULE: 'SCHEDULE_', FETCH_SEARCH: 'SEARCH_', FETCH_REPLAY_LENGTHS: 'REPLAY_' });
  // The guest's own profile is the only request Kotlin builds for these.
  const profileOperations = Object.freeze(['VERIFY_PROFILE', 'VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN',
    'PREPARE_ACCOUNT_LINK', 'PREPARE_ACCOUNT_VALIDATION']);
  const fetchResults = Object.freeze({ VERIFY_EPISODE: 'EXACT_EPISODE_METADATA', FETCH_EPISODE: 'EXACT_EPISODE_METADATA',
    FETCH_SERIES: 'EXACT_SERIES_PAGE', FETCH_SLOT: 'EXACT_SLOT_METADATA', FETCH_SCHEDULE: 'SCHEDULE_SNAPSHOT',
    FETCH_SEARCH: 'SEARCH_PAGE', FETCH_REPLAY_LENGTHS: 'REPLAY_LENGTHS', GUEST_ONLY: 'PREPARED',
    VERIFY_PROFILE: 'GUEST_PROFILE_BOUND', PREPARE_ACCOUNT_VALIDATION: 'ACCOUNT_VALIDATION_READY',
    VERIFY_DEVICE_AUTHORIZATION: 'CHALLENGE_VALIDATED_AND_DISCARDED', PREPARE_ACCOUNT_LINK: 'ACCOUNT_LINK_READY',
    OBSERVE_DEVICE_TOKEN: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED' });
  // The last step each operation needs before it may complete.
  const finalSteps = Object.freeze({ GUEST_ONLY: 'GUEST', VERIFY_PROFILE: 'PROFILE', PREPARE_ACCOUNT_VALIDATION: 'PROFILE',
    VERIFY_DEVICE_AUTHORIZATION: 'CHALLENGE', PREPARE_ACCOUNT_LINK: 'TOKEN_BODY', OBSERVE_DEVICE_TOKEN: 'TOKEN' });
  // The longest body (a timetable, or a manifest at the core's manifest byte
  // limit, #1276) and one chunk of it read back, in UTF-16 units.
  const fetchMaximum = Math.max(8 * 1024 * 1024, __DASH_MANIFEST_BYTES__);
  const fetchChunk = 262144;
  let nextReply = 0;
  let fetchOperation;
  let fetchLoad;
  let fetchOrigin;
  let challengeEndpoint;
  let tokenEndpoint;
  const end = () => { if (!stopped) stop(failure === 'NONE' ? 'RUNTIME' : failure); };
  // Hold one request's answer under a new handle for Kotlin to read. A
  // refusal ends the operation with its closed category unless the request
  // is an optional item, whose refusal Kotlin skips.
  function hold(request, item = false, done = () => {}) {
    const handle = ++nextReply;
    replies.set(handle, Object.freeze({ state: 'PENDING' }));
    request().then(({ text, ...detail }) => {
      if (replies.has(handle) && !stopped) { replies.set(handle, Object.freeze({ state: 'DONE', text, ...detail })); done(); }
    }, () => {
      if (stopped) return;
      if (item && failure === 'NONE') { if (replies.has(handle)) replies.set(handle, Object.freeze({ state: 'FAILED' })); }
      else end();
    });
    return handle;
  }
  // One GET of a Kotlin-built URL: an operation request (its refusal ends the
  // operation with a closed category) or one item of a replay-length run (its
  // refusal is Kotlin's to skip). The bearer is sent unless a manifest.
  function startFetch(url, maximum, timeout, item, bearer) {
    if (failure !== 'NONE') { end(); return null; }
    if (stopped || state !== 'READY' || !guest || typeof url !== 'string' || url.length < 1 || url.length > 4096 ||
      !Number.isSafeInteger(maximum) || maximum < 1 || maximum > fetchMaximum || !Number.isSafeInteger(timeout) || timeout < 1 ||
      timeout > __ABEMA_REQUEST_MS__ || typeof item !== 'boolean' || typeof bearer !== 'boolean' ||
      item && fetchOperation !== 'FETCH_REPLAY_LENGTHS') return null;
    // The bearer goes only to the API origin, and every API request carries it.
    let origin;
    try { origin = new URL(url).origin; } catch { return null; }
    if (bearer !== (origin === fetchOrigin)) return null;
    // A guest operation's one GET is the guest's own profile.
    const profile = profileOperations.includes(fetchOperation);
    if (profile && (reached.has('PROFILE_REQUESTED') || url !== fetchOrigin + '/v1/users/' + guest.userId)) return null;
    try { alive(); } catch { end(); return null; }
    if (profile) reached.add('PROFILE_REQUESTED');
    const prefix = item ? null : profile ? 'PROFILE_' : fetchOperations[fetchOperation];
    return hold(() => boundedReply(url, { method: 'GET', mode: 'cors',
      ...(bearer ? { headers: { accept: 'application/json', authorization: 'Bearer ' + guest.accessToken } } : {}) },
    text => ({ text }), prefix, maximum, timeout), item, () => { if (profile) reached.add('PROFILE'); });
  }
  // The guest login: one fresh device ID, the unchanged application key
  // helper and the provider's own request model. The core reads the answer.
  function startGuest() {
    if (failure !== 'NONE') { end(); return null; }
    if (stopped || state !== 'READY' || guest || reached.has('GUEST_REQUESTED')) return null;
    try { alive(); } catch { end(); return null; }
    reached.add('GUEST_REQUESTED');
    const load = fetchLoad;
    return hold(async () => {
      const deviceId = crypto.randomUUID();
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(deviceId)) throw new Error();
      const helper = load(2833);
      const applicationKeySecret = await helper.b2(deviceId, helper.B9());
      alive();
      if (typeof applicationKeySecret !== 'string' || !applicationKeySecret || applicationKeySecret.length > 8192) throw new Error();
      const endpoint = new URL(load(24968).T.LOGIN_GUEST, location.origin);
      if (endpoint.href !== 'https://abema.tv/api/auth/login/guest') { failure = 'POLICY'; throw new Error(); }
      const body = stringify(load(5304).rM.toJSON({ deviceType: load(50052).bq.DEVICE_TYPE_WEB,
        applicationKeySecret, deviceId }));
      if (typeof body !== 'string' || new TextEncoder().encode(body).byteLength > 16384) throw new Error();
      return boundedReply(endpoint.href, { method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' }, body }, text => ({ text }));
    }, false, () => reached.add('GUEST_REPLY'));
  }
  // The core has read the guest's ID and bearer; the provider's own user
  // model must agree before any request carries the bearer.
  function bindGuest(userId, accessToken) {
    if (stopped || state !== 'READY' || failure !== 'NONE' || guest || !reached.has('GUEST_REPLY')) return false;
    try {
      alive();
      failure = 'RESPONSE';
      if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(userId) ||
        typeof accessToken !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(accessToken)) throw new Error();
      const load = fetchLoad;
      const user = load(5304).V8.fromJSON({ user_id: userId, access_token: accessToken });
      if (user.userId !== userId || user.accessToken !== accessToken) throw new Error();
      guest = Object.freeze({ userId: user.userId, accessToken: user.accessToken });
      failure = 'NONE'; reached.add('GUEST');
      return true;
    } catch { end(); return false; }
  }
  // The device-authorization request body from the provider's own model,
  // bound to the profile Kotlin matched to this guest. Kotlin checks the
  // serialized body with the core before asking for it to be sent.
  function buildChallengeBody(clientId) {
    if (stopped || state !== 'READY' || failure !== 'NONE' || !reached.has('PROFILE') || challengeBody !== undefined) return null;
    try {
      alive();
      failure = 'CHALLENGE_POLICY';
      if (clientId !== guest.userId) throw new Error();
      const load = fetchLoad;
      const payload = load(2953).pG.toJSON({ clientId });
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'client_id') || payload.client_id !== clientId) throw new Error();
      const body = stringify(payload);
      if (typeof body !== 'string' || new TextEncoder().encode(body).byteLength > 1024) throw new Error();
      alive(); failure = 'NONE';
      guest = Object.freeze({ ...guest, clientId });
      challengeBody = body;
      return body;
    } catch { end(); return null; }
  }
  function startChallenge() {
    if (failure !== 'NONE') { end(); return null; }
    if (stopped || state !== 'READY' || typeof challengeBody !== 'string' || reached.has('CHALLENGE_REQUESTED')) return null;
    try { alive(); } catch { end(); return null; }
    reached.add('CHALLENGE_REQUESTED');
    challengeRequestedAt = performance.now();
    return hold(() => boundedReply(challengeEndpoint, { method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + guest.accessToken },
      body: challengeBody }, text => ({ text }), 'CHALLENGE_'), false, () => reached.add('CHALLENGE'));
  }
  // The token request body from the provider's own model for the challenge
  // the core read. Its lifetime starts when the challenge was requested and
  // never extends the operation's original budget.
  function buildTokenBody(deviceCode, expiresIn) {
    if (stopped || state !== 'READY' || failure !== 'NONE' || !reached.has('CHALLENGE') || tokenBody !== undefined) return null;
    try {
      alive();
      failure = fetchOperation === 'OBSERVE_DEVICE_TOKEN' ? 'TOKEN_POLICY' : 'CHALLENGE_POLICY';
      if (typeof deviceCode !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(deviceCode) ||
        !Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > 3600) throw new Error();
      const load = fetchLoad;
      const payload = load(2953).dK.toJSON({ deviceCode, clientId: guest.clientId,
        deviceType: load(50052).bq.DEVICE_TYPE_WEB, grantType: 'urn:ietf:params:oauth:grant-type:device_code' });
      const fields = ['client_id', 'device_code', 'grant_type', 'device_type'];
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).length !== 4 || !fields.every(key => Object.hasOwn(payload, key)) ||
        payload.client_id !== guest.clientId || payload.device_code !== deviceCode ||
        payload.grant_type !== 'urn:ietf:params:oauth:grant-type:device_code' || payload.device_type !== 3) throw new Error();
      const body = stringify(payload);
      if (typeof body !== 'string' || new TextEncoder().encode(body).byteLength > 8192) throw new Error();
      alive(); failure = 'NONE';
      challengeDeadline = challengeRequestedAt + expiresIn * 1000;
      tokenBody = body; reached.add('TOKEN_BODY');
      return body;
    } catch { end(); return null; }
  }
  function startDeviceToken() {
    if (failure !== 'NONE') { end(); return null; }
    if (stopped || state !== 'READY' || typeof tokenBody !== 'string' || reached.has('TOKEN_REQUESTED')) return null;
    reached.add('TOKEN_REQUESTED');
    return hold(() => tokenReply(tokenEndpoint, { method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + guest.accessToken },
      body: tokenBody }), false, () => reached.add('TOKEN'));
  }
  function fetchApi(operation, accountBound) {
    fetchOperation = operation;
    const replay = operation === 'FETCH_REPLAY_LENGTHS';
    const device = ['VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN', 'PREPARE_ACCOUNT_LINK'].includes(operation);
    const token = operation === 'OBSERVE_DEVICE_TOKEN' || operation === 'PREPARE_ACCOUNT_LINK';
    return {
      ...(accountBound ? {} : { guest: () => startGuest(), bind: (userId, accessToken) => bindGuest(userId, accessToken) }),
      ...(operation === 'GUEST_ONLY' ? {} : { fetch: (url, maximum, timeout, item, bearer) => startFetch(url, maximum, timeout, item, bearer) }),
      // Playback's media-token query names the WebView's own language and time zone.
      ...(replay ? { token: () => {
        const url = new URL('https://api.p-c3-e.abema-tv.com/v1/media/token');
        for (const [key, value] of Object.entries({ osName: 'pc', osVersion: '1.0.0', osLang: navigator.language,
          osTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone, appVersion: 'v26.1126.0' })) url.searchParams.set(key, value);
        return startFetch(url.href, 65536, 7000, false, true);
      } } : {}),
      ...(device ? { challengeBody: clientId => buildChallengeBody(clientId), challenge: () => startChallenge() } : {}),
      ...(token ? { tokenBody: (deviceCode, expiresIn) => buildTokenBody(deviceCode, expiresIn) } : {}),
      ...(operation === 'OBSERVE_DEVICE_TOKEN' ? { deviceToken: () => startDeviceToken() } : {}),
      // A device-token reply also names its closed HTTP category and, when
      // its body was not read, why.
      reply: handle => {
        const entry = !stopped && replies.get(handle);
        if (!entry) return null;
        return stringify({ state: entry.state, ...(entry.state === 'DONE' ? { length: entry.text.length,
          ...(entry.http ? { http: entry.http } : {}), ...(entry.schema ? { schema: entry.schema } : {}) } : {}) });
      },
      // A chunk never ends between the halves of a surrogate pair.
      body: (handle, offset) => {
        const entry = !stopped && replies.get(handle);
        if (!entry || entry.state !== 'DONE' || !Number.isSafeInteger(offset) || offset < 0 || offset > entry.text.length) return null;
        let to = Math.min(offset + fetchChunk, entry.text.length);
        const last = entry.text.charCodeAt(to - 1);
        if (to < entry.text.length && last >= 0xd800 && last <= 0xdbff) to--;
        return entry.text.slice(offset, to);
      },
      release: handle => { replies.delete(handle); },
      // The unchanged provider selector picks a slot's catch-up manifest from
      // its playback object; Kotlin checks the choice with the core.
      ...(replay ? { select: (playback, isDrm, slotId, mediaToken) => {
        if (stopped || state !== 'READY' || typeof playback !== 'string' || typeof isDrm !== 'boolean' ||
          typeof slotId !== 'string' || typeof mediaToken !== 'string') return null;
        try { alive(); } catch { end(); return null; }
        // A module that cannot load ends the run; only the selector's own
        // refusal leaves a slot unread.
        let browser, streaming, selector;
        try {
          browser = fetchLoad(60506).N;
          streaming = fetchLoad(68610).Y1.Streaming;
          selector = fetchLoad(21470);
        } catch { end(); return null; }
        let selected;
        try {
          const playlists = parse(playback);
          if (!playlists || typeof playlists !== 'object' || Array.isArray(playlists)) throw new Error();
          selected = selector.tw({ sourceParam: { type: streaming, playlists, isDrm, contentId: slotId, mediaToken,
            cffId: 0, dtid: null }, preferDashPlaylist: true, enforcePlainStream: false, ua: browser });
        } catch {
          // Out of time ends the run; a selector refusal keeps the slot's listed span.
          if (stopped || failure !== 'NONE') { end(); return null; }
          selected = undefined;
        }
        return stringify({ uri: typeof selected === 'string' ? selected : null });
      } } : {}),
      // Kotlin completes the operation once the core has read every answer:
      // the page's last account, budget and challenge-lifetime check.
      complete: () => {
        if (stopped || state !== 'READY' || failure !== 'NONE' || !guest ||
          Object.hasOwn(finalSteps, operation) && !reached.has(finalSteps[operation])) return false;
        try {
          if (operation === 'OBSERVE_DEVICE_TOKEN' && performance.now() >= challengeDeadline) {
            failure = 'TOKEN_CHALLENGE_EXPIRED'; throw new Error();
          }
          alive();
          if (operation === 'PREPARE_ACCOUNT_LINK' && performance.now() >= challengeDeadline) {
            failure = 'CHALLENGE_TIMEOUT'; throw new Error();
          }
        } catch { end(); return false; }
        challengeBody = undefined; tokenBody = undefined;
        replies.clear(); guest = undefined; state = fetchResults[operation];
        return true;
      },
    };
  }
  window.__tachiaiStartGuestBootstrap = (nonce, operation = 'GUEST_ONLY', accountContext) => {
    if (started || stopped || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce) ||
      !['GUEST_ONLY', 'VERIFY_PROFILE', 'VERIFY_EPISODE', 'FETCH_EPISODE', 'VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN', 'PREPARE_ACCOUNT_LINK', 'PREPARE_ACCOUNT_VALIDATION', 'FETCH_SERIES', 'FETCH_SLOT', 'FETCH_SCHEDULE', 'FETCH_SEARCH', 'FETCH_REPLAY_LENGTHS'].includes(operation)) {
      stop('RUNTIME'); return;
    }
    const accountBound = accountContext !== undefined;
    if (accountBound) try {
      const now = Date.now();
      if (!['FETCH_EPISODE', 'FETCH_SERIES', 'FETCH_SLOT', 'FETCH_SCHEDULE', 'FETCH_SEARCH', 'FETCH_REPLAY_LENGTHS'].includes(operation) ||
        !accountContext || Array.isArray(accountContext) || typeof accountContext !== 'object' ||
        Object.keys(accountContext).sort().join(',') !== 'bearer,expiresAtMs,userId' ||
        typeof accountContext.userId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(accountContext.userId) ||
        typeof accountContext.bearer !== 'string' || !/^[\x21-\x7e]{1,6144}$/.test(accountContext.bearer) ||
        !Number.isSafeInteger(accountContext.expiresAtMs) || !Number.isSafeInteger(now) || now < 0 ||
        accountContext.expiresAtMs <= now) throw new Error();
      guest = Object.freeze({ userId: accountContext.userId, accessToken: accountContext.bearer });
      accountExpires = accountContext.expiresAtMs; accountWall = now;
      accountContext = undefined;
    } catch { stop('RUNTIME'); return; }
    started = true;
    Object.defineProperty(window, '__tachiaiGuest_' + nonce, { configurable: true, value: Object.freeze({
      status: () => stringify({ state, failure }), stop: () => stop(),
      ...fetchApi(operation, accountBound),
    }) });
    (async () => {
      try {
        state = 'MODULES';
        const observeToken = operation === 'OBSERVE_DEVICE_TOKEN';
        const prepareValidation = operation === 'PREPARE_ACCOUNT_VALIDATION';
        const deviceAuthorization = operation === 'VERIFY_DEVICE_AUTHORIZATION' || observeToken || operation === 'PREPARE_ACCOUNT_LINK';
        if (deviceAuthorization || prepareValidation) {
          budgetFailure = prepareValidation ? 'PROFILE_TIMEOUT' : observeToken ? 'TOKEN_TIMEOUT' : 'CHALLENGE_TIMEOUT';
          challengeStarted = performance.now(); alive();
        }
        // The operation's elapsed budget covers every request Kotlin asks for.
        if (Object.hasOwn(fetchOperations, operation) && operation !== 'VERIFY_EPISODE' && operation !== 'FETCH_EPISODE') {
          budgetFailure = fetchOperations[operation] + 'TIMEOUT'; challengeStarted = performance.now(); alive();
        }
        const load = loadModules();
        fetchLoad = load;
        if (operation !== 'GUEST_ONLY') {
          const apiOrigin = load(74284).FH?.apiOrigin;
          if (apiOrigin !== 'https://api.p-c3-e.abema-tv.com') { failure = 'POLICY'; throw new Error(); }
          fetchOrigin = apiOrigin;
        }
        if (deviceAuthorization) {
          challengeEndpoint = new URL(load(24968).T.OAUTH_DEVICE_AUTHORIZATION, location.origin).href;
          if (challengeEndpoint !== 'https://abema.tv/api/auth/oauth/device/authorization') {
            failure = 'CHALLENGE_POLICY'; throw new Error();
          }
          if (observeToken) {
            tokenEndpoint = new URL(load(24968).T.OAUTH_DEVICE_TOKEN, location.origin).href;
            if (tokenEndpoint !== 'https://abema.tv/api/auth/oauth/device/token') { failure = 'TOKEN_POLICY'; throw new Error(); }
          }
        }
        // Kotlin now asks for each request (fetchApi) and completes the operation.
        state = 'READY';
        // Identity/grant remain closure-owned until stop discards them. Account
        // context is supplied by the native owner only for configured discovery;
        // this helper does not read storage, connect or renew an account. Metadata
        // is not playback/entitlement proof. Immutable strings are not wipeable.
      } catch { if (!stopped) stop(failure === 'NONE' ? 'RUNTIME' : failure); }
    })();
  };
})();
