// @ts-nocheck
// Deliberately also valid classic JavaScript: imported as raw OWN worker text.
// Provider chunks execute unchanged, never their queued application callbacks.
(() => {
  const post = globalThis.postMessage.bind(globalThis), send = value => post(JSON.stringify(value)), close = globalThis.close.bind(globalThis);
  const nativeImport = globalThis.importScripts.bind(globalThis);
  // abema-bundles:begin web-worker-pins (generated from providers/abema/bundles.json by scripts/abema-bundle-manifest.py --write)
  const pins = {
    'application.js': [1807599, 'cea463c18a766b5e22aa59a0acc3eec87ff31ff5af4e0ab710a0bb18c4bc8ef3'],
    'support.js': [326346, '60ccd5b406ecc7ff910b6e8e860cadb5911c784c7194aac66b9c278786acb277'],
    'legacy.js': [18606, 'ef1bddf72bc3cf609e2e530ff81435946ad0f8eb5d8da0a9db410f903d2ed510'],
    'utilities.js': [186516, '6dbcc2679b647e2da0c9e267b493556fae87b222b48fa0c3d1f37f3835dd74b6'],
  };
  // abema-bundles:end web-worker-pins
  const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === keys.sort().join(',');
  const bounded = value => typeof value === 'string' && /^[\x21-\x7e]{1,8192}$/.test(value);
  const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
  let used = false;
  globalThis.onmessage = async event => {
    if (used) return;
    used = true;
    const message = event.data, id = message?.id;
    let stage = 'INPUT';
    try {
      if (!exact(message, ['id', 'phase', 'artifacts', 'input']) || !uuid(id) ||
          !['guest', 'metadata', 'selection', 'live', 'length'].includes(message.phase) || !Array.isArray(message.artifacts) || message.artifacts.length !== 4) throw Error();
      const assets = new Map();
      stage = 'INTEGRITY';
      for (const artifact of message.artifacts) {
        if (!exact(artifact, ['name', 'bytes']) || !Object.hasOwn(pins, artifact.name) || assets.has(artifact.name) ||
            !(artifact.bytes instanceof ArrayBuffer) || artifact.bytes.byteLength !== pins[artifact.name][0]) throw Error();
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', artifact.bytes));
        if ([...hash].map(value => value.toString(16).padStart(2, '0')).join('') !== pins[artifact.name][1]) throw Error();
        assets.set(artifact.name, artifact.bytes);
      }
      // length: a finished broadcast's catch-up manifest for its replay length
      // (#672), as Android's metadata runtime replayLengths selects it: the
      // slot's own playlists and DRM mark through the same legacy selector.
      const input = message.input, lengthMode = message.phase === 'length', liveMode = message.phase === 'live' || lengthMode;
      const episodeMode = !liveMode && message.phase !== 'guest';
      stage = 'GLOBALS';
      let gatewayCalls = 0, violation = false;
      const refuse = () => { violation = true; throw Error(); };
      globalThis.window = globalThis; globalThis.self = globalThis;
      globalThis.__LOADABLE_LOADED_CHUNKS__ = [];
      if (episodeMode) {
        // The provider app version and the gateway URL are the shared core's,
        // handed in by the app page (#1554); the worker checks only their shape.
        if (!exact(input, ['episodeId', 'metadata', 'gateway', 'context', 'navigator', 'nonce', 'expiresAtMs', 'appVersion', 'gatewayUri']) ||
            typeof input.appVersion !== 'string' || !/^v[0-9]{1,4}\.[0-9]{1,8}\.[0-9]{1,4}$/.test(input.appVersion) ||
            typeof input.gatewayUri !== 'string' || !/^https:\/\/[a-z0-9.-]{1,253}(\/[A-Za-z0-9_-]{1,64}){1,8}\/[A-Za-z0-9_:.~-]{1,256}$/.test(input.gatewayUri) ||
            typeof input.episodeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(input.episodeId) || !exact(input.context, ['deviceId', 'userId', 'mediaToken']) ||
            // A guest's device is the UUID it generated; a desktop account's is
            // its bearer's device, as the shared core reads it (#1856).
            typeof input.context.deviceId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(input.context.deviceId) || !bounded(input.context.mediaToken) ||
            !/^[A-Za-z0-9_-]{1,256}$/.test(input.context.userId) || !/^[a-f0-9]{32}$/.test(input.nonce) ||
            !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= Date.now()) throw Error();
        const actual = input.navigator;
        if (!exact(actual, ['userAgent', 'platform', 'vendor', 'maxTouchPoints']) ||
            ['userAgent', 'platform', 'vendor'].some(key => typeof actual[key] !== 'string' || actual[key].length > 1024) ||
            !Number.isSafeInteger(actual.maxTouchPoints) || actual.maxTouchPoints < 0 || actual.maxTouchPoints > 64) throw Error();
        Object.defineProperty(globalThis, 'navigator', { value: Object.freeze({ ...actual }), configurable: false });
        const metadata = input.metadata, ends = [metadata?.freeEndAt, ...(Array.isArray(metadata?.terms) ? metadata.terms.map(term => term?.endAt) : [])];
        if (metadata?.id !== input.episodeId || !/^[A-Za-z0-9_:.~-]{1,256}$/.test(metadata?.playback?.arin) ||
          ['.', '..'].includes(metadata.playback.arin) || metadata?.label?.free !== true || !Array.isArray(metadata.terms) ||
          !metadata.terms.length || metadata.terms.length > 64 || metadata.terms.some(term => !exact(term, ['endAt', 'onDemandType']) ||
            ![3, 'VIDEO_ON_DEMAND_TYPE_ADVERTISING'].includes(term.onDemandType)) ||
          ends.some(end => !Number.isSafeInteger(end) || end <= 0 || end >= 100000000000 || end * 1000 <= Date.now()) ||
          Math.min(...ends) * 1000 !== input.expiresAtMs || !input.gatewayUri.endsWith('/' + metadata.playback.arin)) throw Error();
      } else if (liveMode) {
        // Android's guest legacy channel/slot selection (native-bootstrap.js
        // prepareChannelSource, prepareSlotSource): advertised playlists only.
        const playlists = input?.playlists;
        if (!exact(input, lengthMode ? ['contentId', 'playlists', 'isDrm', 'mediaToken', 'nonce', 'navigator'] :
              ['contentType', 'contentId', 'playlists', 'mediaToken', 'nonce', 'navigator']) ||
            (lengthMode ? typeof input.isDrm !== 'boolean' : !['channel', 'slot'].includes(input.contentType)) || typeof input.contentId !== 'string' ||
            !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.contentId) || !bounded(input.mediaToken) || !/^[a-f0-9]{32}$/.test(input.nonce) ||
            !playlists || typeof playlists !== 'object' || Array.isArray(playlists) ||
            // A replay length hands the slot's playback object to the selector
            // unchanged, as Android's metadata runtime does; the host checks
            // the manifest it selects.
            !lengthMode && (Object.keys(playlists).some(key => !['dash', 'yospace'].includes(key)) || typeof playlists.dash !== 'string' || playlists.dash.length > 2048 ||
            playlists.yospace !== undefined && (!exact(playlists.yospace, ['dash']) && !exact(playlists.yospace, []) ||
              playlists.yospace.dash !== undefined && (typeof playlists.yospace.dash !== 'string' || playlists.yospace.dash.length > 2048)))) throw Error();
        const actual = input.navigator;
        if (!exact(actual, ['userAgent', 'platform', 'vendor', 'maxTouchPoints']) ||
            ['userAgent', 'platform', 'vendor'].some(key => typeof actual[key] !== 'string' || actual[key].length > 1024) ||
            !Number.isSafeInteger(actual.maxTouchPoints) || actual.maxTouchPoints < 0 || actual.maxTouchPoints > 64) throw Error();
        Object.defineProperty(globalThis, 'navigator', { value: Object.freeze({ ...actual }), configurable: false });
      } else if (!exact(input, [])) throw Error();
      const gatewayUri = episodeMode && input.gatewayUri;
      // The live selector performs no I/O: it has no fetch at all.
      Object.defineProperty(globalThis, 'fetch', { configurable: false, writable: false, value: episodeMode ? async (uri, options) => {
        if (message.phase !== 'selection' || ++gatewayCalls !== 1 || String(uri) !== gatewayUri ||
            !exact(options, ['headers', 'mode']) || options.mode !== 'cors' || !exact(options.headers, ['accept']) ||
            options.headers.accept !== 'application/json') return refuse();
        return Object.freeze({ status: 200, json: async () => structuredClone(input.gateway) });
      } : undefined });
      for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'Worker', 'SharedWorker',
        'document', 'localStorage', 'sessionStorage', 'indexedDB', 'caches'])
        Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
      Object.defineProperty(globalThis, 'console', { value: Object.freeze({ log(){}, debug(){}, info(){}, warn(){}, error(){}, assert(){} }), configurable: false });
      stage = 'REGISTRATION';
      for (const name of ['support.js', 'utilities.js', 'application.js', 'legacy.js']) {
        const url = URL.createObjectURL(new Blob([assets.get(name)], { type: 'text/javascript' }));
        try { nativeImport(url); } finally { URL.revokeObjectURL(url); }
      }
      Object.defineProperty(globalThis, 'importScripts', { value: undefined, configurable: false, writable: false });
      assets.clear();
      const chunks = globalThis.__LOADABLE_LOADED_CHUNKS__, factories = Object.create(null), cache = Object.create(null);
      if (!Array.isArray(chunks) || chunks.length !== 4) throw Error();
      for (const chunk of chunks) {
        if (!Array.isArray(chunk) || !chunk[1] || typeof chunk[1] !== 'object') throw Error();
        for (const [name, factory] of Object.entries(chunk[1])) {
          if (!/^\d+$/.test(name) || typeof factory !== 'function' || Object.hasOwn(factories, name)) throw Error();
          factories[name] = factory;
        }
      }
      let count = 0;
      stage = 'FACTORY';
      // Episode and live selection never run the guest application-key helper
      // (2833 in the pinned build), the license helper (40557), the device type
      // lookup (44680) or the player modules (40162, 51695, 80126). Loading one
      // refuses, except that live mode gets an inert 2833: the legacy selector
      // imports it only through its module graph (21470 → 45324 → 17453 →
      // 36939 → 46929 → 67578 → 2833), and 67578 reads b2/B9 only in a guest
      // registration callback that selection never runs. 2833's factory never
      // runs here, and reading either export refuses and fails the selection
      // (#1221).
      const inertGuestHelper = liveMode && Object.freeze(Object.create(null, { b2: { get: refuse }, B9: { get: refuse } }));
      const load = name => {
        if (inertGuestHelper && Number(name) === 2833) return inertGuestHelper;
        if ((episodeMode || liveMode) && [40557, 2833, 44680, 40162, 51695, 80126].includes(Number(name))) return refuse();
        if (Object.hasOwn(cache, name)) return cache[name].exports;
        if (!Object.hasOwn(factories, name) || ++count > 4096) throw Error();
        const module = { exports: {} }; cache[name] = module;
        factories[name].call(module.exports, module, module.exports, load); return module.exports;
      };
      load.m = factories; load.g = globalThis; load.o = (value, name) => Object.hasOwn(value, name);
      load.nmd = module => { module.paths = []; module.children ||= []; return module; };
      load.d = (exports, getters, values) => {
        for (const name of Object.keys(getters || {})) if (!Object.hasOwn(exports, name)) Object.defineProperty(exports, name, { enumerable: true, get: getters[name] });
        for (const name of Object.keys(values || {})) if (!Object.hasOwn(exports, name)) Object.defineProperty(exports, name, { enumerable: true, value: values[name] });
      };
      load.r = exports => { Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' }); Object.defineProperty(exports, '__esModule', { value: true }); };
      load.n = module => { const getter = module?.__esModule ? () => module.default : () => module; load.d(getter, { a: getter }); return getter; };
      let result;
      if (liveMode) {
        stage = 'SOURCE';
        const browser = load(60506).N, slot = lengthMode || input.contentType === 'slot';
        const uri = load(21470).tw({ sourceParam: { type: load(68610).Y1.Streaming, playlists: input.playlists, isDrm: lengthMode && input.isDrm,
          contentId: input.contentId, mediaToken: input.mediaToken, ...(slot ? { cffId: 0, dtid: null } : {}) },
          preferDashPlaylist: true, enforcePlainStream: false, ua: browser });
        if (typeof uri !== 'string' || !uri || uri.length > 2048 || violation) throw Error();
        if (lengthMode) result = { nonce: input.nonce, contentId: input.contentId, uri };
        else {
          const clearKey = load(78307).rC.CLEARKEY;
          if (typeof clearKey !== 'string' || clearKey.length > 2048 || violation) throw Error();
          result = { nonce: input.nonce, contentType: input.contentType, contentId: input.contentId, uri, clearKey };
        }
      } else if (!episodeMode) {
        const helper = load(2833), deviceId = crypto.randomUUID(), deviceType = load(50052).bq.DEVICE_TYPE_WEB;
        if (deviceType !== 'DEVICE_TYPE_WEB' || !uuid(deviceId)) throw Error();
        stage = 'GUEST_DTO';
        const applicationKeySecret = await helper.b2(deviceId, helper.B9());
        if (!bounded(applicationKeySecret)) throw Error();
        const dto = load(5304).rM.toJSON({ deviceType, applicationKeySecret, deviceId });
        if (!exact(dto, ['application_key_secret', 'device_id', 'device_type']) || dto.device_type !== 3 ||
            dto.device_id !== deviceId || dto.application_key_secret !== applicationKeySecret) throw Error();
        result = { body: JSON.stringify(dto), deviceId };
      } else {
        stage = 'SOURCE';
        const program = load(91060).OW.fromJSON(input.metadata), browser = load(60506).N;
        if (program.id !== input.episodeId || program.playback.arin !== input.metadata.playback.arin) throw Error();
        const common = { nonce: input.nonce, episodeId: program.id, arin: program.playback.arin, expiresAtMs: input.expiresAtMs,
          browser: { name: browser.browser.name, major: browser.browser.major, os: browser.os.name, engine: browser.engine.name } };
        if (message.phase === 'metadata') result = common;
        else {
          const content = { source: { type: 'program', programId: program.id, arin: program.playback.arin } }, identity = input.context;
          const info = { app: { type: 'web', version: input.appVersion, environment: 'production' },
            appEngine: { name: browser.browser.name, version: browser.browser.version }, os: { name: browser.os.name, version: browser.os.version },
            device: { id: identity.deviceId, mode: 'normal' }, user: { id: identity.userId, mediaToken: identity.mediaToken } };
          // Android's stream choice (native-bootstrap.js nativeFilter, #1373):
          // the provider's custom Clear Key DASH streams that are not raw-key,
          // before its unchanged availability and ordering. The app page checks
          // the choice with the shared core.
          const provider = new (load(55886).WebStreamFilter)(info, content.source, { getValue: refuse }), mapping = load(85682);
          const filter = {
            isAvailableStream: async (stream, kind) => mapping.STREAMING_TECHNOLOGY_MAPPING[stream.streamingTechnology] === 'dash' &&
              stream.drm?.systemId === mapping.DRM_SYSTEMID_MAPPING.custom && !mapping.isRawKeyStream(stream) &&
              await provider.isAvailableStream(stream, kind),
            isAvailableManifest: (manifest, kind) => provider.isAvailableManifest(manifest, kind),
          };
          const gateway = new (load(55902).PlaybackResourceGateway)(content, filter, new (load(88099).WebManifestComparator)(), load(69823).DOMAINS);
          const available = await gateway.fetchAvailableStreams('vod');
          if (!Array.isArray(available) || !available.length || available.length > 128) throw Error();
          const chosen = available[0];
          if (chosen.streamingTechnology !== 'dash' || chosen.isRawKey || chosen.drm !== 'custom' ||
              !Array.isArray(chosen.manifestChain) || !chosen.manifestChain.length) throw Error();
          const manifest = chosen.manifestChain[0], modes = load(31496).PlaybackResourceAdInsertionMode;
          const adMode = manifest.adInsertion?.mode === modes.AD_INSERTION_MODE_NONE ? 'NONE' :
            manifest.adInsertion?.mode === modes.AD_INSERTION_MODE_CSAI ? 'CSAI' : manifest.adInsertion?.mode === modes.AD_INSERTION_MODE_ABEMA_DEFAULT ? 'ABEMA_DEFAULT' : null;
          if (!adMode) throw Error();
          const matches = [];
          input.gateway.streams.forEach((stream, streamIndex) => (stream.manifests ?? []).forEach((item, manifestIndex) => {
            if (item.arin === manifest.arin) {
              if (item.url !== manifest.url || stream.drm?.license?.urlTemplate !== chosen.licenseTemplateURL) throw Error();
              matches.push({ streamIndex, manifestIndex });
            }
          }));
          if (matches.length !== 1) throw Error();
          // The provider's manifest-query pairs, appended as Android's page
          // appends them; the shared core binds the selection to them.
          const url = new URL(manifest.url), manifestQuery = [];
          const pairs = load(16385).getManifestQuery({ useCase: 'vod', isAdEnabled: true, appType: 'web', stream: chosen, manifest,
            contentSourceType: 'program', safariMaxHeight: undefined });
          if (!Array.isArray(pairs) || pairs.length > 64) throw Error();
          for (const [name, value] of pairs) if (value !== undefined) {
            url.searchParams.append(name, value); manifestQuery.push({ name: String(name), value: String(value) });
          }
          const uri = load(53580).createMediaURL({ playbackURL: url.href, content,
            query: { t: identity.mediaToken, enc: 'clear', dtid: content.source.deviceTypeId } });
          const config = load(96482).createConfiguration(chosen.drm, chosen.licenseTemplateURL, chosen.certificateTemplateURL, info, content);
          const systems = load(18876), drm = 'CUSTOM';
          if (config?.keySystemId !== systems.CUSTOM_KEY_SYSTEM_ID || typeof config.licenseUrl !== 'string' || typeof uri !== 'string') throw Error();
          result = { ...common, ...matches[0], uri, licenseUri: config.licenseUrl, drm, keySystem: drm, adMode, gatewayCalls,
            technology: chosen.streamingTechnology, rawKey: chosen.isRawKey === true, manifestQuery };
        }
        if (gatewayCalls !== (message.phase === 'selection' ? 1 : 0) || violation || input.expiresAtMs <= Date.now()) throw Error();
      }
      const wire = JSON.stringify(result);
      if (new TextEncoder().encode(wire).length > 32768) throw Error();
      send({ id, outcome: 'READY', wire });
    } catch { send({ id: typeof id === 'string' ? id : '', outcome: 'REFUSED', reason: stage }); }
    finally { close(); }
  };
})();
