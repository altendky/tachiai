// @ts-nocheck
// Deliberately also valid classic JavaScript: imported as raw OWN worker text.
// Provider chunks execute unchanged, never their queued application callbacks.
(() => {
  const post = globalThis.postMessage.bind(globalThis), send = value => post(JSON.stringify(value)), close = globalThis.close.bind(globalThis);
  const nativeImport = globalThis.importScripts.bind(globalThis);
  // abema-bundles:begin web-worker-pins (generated from providers/abema/bundles.json by scripts/abema-bundle-manifest.py --write)
  const pins = {
    'application.js': [1801875, '1fa2860d7ec94db123ce7e8f321b4de9b4663dd1733410757d4f1559bba35e73'],
    'support.js': [326334, 'eefb65e83c3fb1f82af5ce599f154c6e422bd7d3dab2aaa19c3ac9b5425e8412'],
    'legacy.js': [18618, 'aabc84d2af5da5ccd259fee7d28df295eb5e40f43d66e2b235db9d40b6747b41'],
    'utilities.js': [186525, '24ec3275b74ebc9bca669255a121bb182944a6b5466ae21ba312752cf7d04da8'],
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
          !['guest', 'metadata', 'selection'].includes(message.phase) || !Array.isArray(message.artifacts) || message.artifacts.length !== 4) throw Error();
      const assets = new Map();
      stage = 'INTEGRITY';
      for (const artifact of message.artifacts) {
        if (!exact(artifact, ['name', 'bytes']) || !Object.hasOwn(pins, artifact.name) || assets.has(artifact.name) ||
            !(artifact.bytes instanceof ArrayBuffer) || artifact.bytes.byteLength !== pins[artifact.name][0]) throw Error();
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', artifact.bytes));
        if ([...hash].map(value => value.toString(16).padStart(2, '0')).join('') !== pins[artifact.name][1]) throw Error();
        assets.set(artifact.name, artifact.bytes);
      }
      const input = message.input, episodeMode = message.phase !== 'guest';
      stage = 'GLOBALS';
      let gatewayCalls = 0, violation = false;
      const refuse = () => { violation = true; throw Error(); };
      globalThis.window = globalThis; globalThis.self = globalThis;
      globalThis.__LOADABLE_LOADED_CHUNKS__ = [];
      if (episodeMode) {
        if (!exact(input, ['episodeId', 'metadata', 'gateway', 'context', 'navigator', 'nonce', 'expiresAtMs']) ||
            typeof input.episodeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(input.episodeId) || !exact(input.context, ['deviceId', 'userId', 'mediaToken']) ||
            !uuid(input.context.deviceId) || !bounded(input.context.mediaToken) ||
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
          Math.min(...ends) * 1000 !== input.expiresAtMs) throw Error();
      } else if (!exact(input, [])) throw Error();
      const gatewayUri = episodeMode && 'https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/' + input.metadata?.playback?.arin;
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
      const load = name => {
        if (episodeMode && [14405, 2833, 44680, 47994, 58482, 89206].includes(Number(name))) return refuse();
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
      if (!episodeMode) {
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
          const info = { app: { type: 'web', version: 'v26.1119.1', environment: 'production' },
            appEngine: { name: browser.browser.name, version: browser.browser.version }, os: { name: browser.os.name, version: browser.os.version },
            device: { id: identity.deviceId, mode: 'normal' }, user: { id: identity.userId, mediaToken: identity.mediaToken } };
          const filter = new (load(18278).WebStreamFilter)(info, content.source, { getValue: refuse });
          const gateway = new (load(17046).PlaybackResourceGateway)(content, filter, new (load(29067).WebManifestComparator)(), load(87).DOMAINS);
          const available = await gateway.fetchAvailableStreams('vod');
          if (!Array.isArray(available) || !available.length || available.length > 128) throw Error();
          const chosen = available[0];
          if (chosen.streamingTechnology !== 'dash' || chosen.isRawKey || !['widevine', 'custom'].includes(chosen.drm) ||
              !Array.isArray(chosen.manifestChain) || !chosen.manifestChain.length) throw Error();
          const manifest = chosen.manifestChain[0], modes = load(45808).PlaybackResourceAdInsertionMode;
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
          if (load(32025).getManifestQuery({ useCase: 'vod', isAdEnabled: true, appType: 'web', stream: chosen, manifest,
            contentSourceType: 'program', safariMaxHeight: undefined }).length !== 0) throw Error();
          const uri = load(65364).createMediaURL({ playbackURL: new URL(manifest.url).href, content,
            query: { t: identity.mediaToken, enc: chosen.drm === 'widevine' ? 'wv' : 'clear', dtid: content.source.deviceTypeId } });
          const config = load(73418).createConfiguration(chosen.drm, chosen.licenseTemplateURL, chosen.certificateTemplateURL, info, content);
          const systems = load(75284), drm = chosen.drm === 'widevine' ? 'WIDEVINE' : 'CUSTOM';
          if (config?.keySystemId !== (drm === 'WIDEVINE' ? systems.WIDEVINE_KEY_SYSTEM_ID : systems.CUSTOM_KEY_SYSTEM_ID) ||
              typeof config.licenseUrl !== 'string' || typeof uri !== 'string') throw Error();
          result = { ...common, ...matches[0], uri, licenseUri: config.licenseUrl, drm, keySystem: drm, adMode, gatewayCalls };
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
