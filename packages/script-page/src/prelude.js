// The browser a page's scripts expect, for an engine that has only
// ECMAScript's own objects (#1980). It runs first, takes the host's functions
// into its own scope and removes them from the global object, so no later
// script can reach them: the page's own scripts get `fetch` from `window`
// before ABEMA's code runs, as in a web view.
(() => {
  'use strict';
  const g = globalThis;
  const host = g.__tachiaiHost;
  delete g.__tachiaiHost;
  const define = (name, value) => Object.defineProperty(g, name, { value, writable: true, configurable: true, enumerable: false });
  define('window', g);
  define('self', g);

  // Events on the window: listeners, and the host's error and rejection.
  const listeners = new Map();
  const listen = (target, store) => {
    target.addEventListener = (type, listener) => {
      if (typeof listener !== 'function' && typeof listener?.handleEvent !== 'function') return;
      const list = store.get(type) ?? [];
      if (!list.includes(listener)) list.push(listener);
      store.set(type, list);
    };
    target.removeEventListener = (type, listener) => {
      const list = store.get(type);
      if (list) store.set(type, list.filter(item => item !== listener));
    };
    target.dispatchEvent = event => {
      for (const listener of [...(store.get(event.type) ?? [])]) {
        try { typeof listener === 'function' ? listener.call(target, event) : listener.handleEvent(event); } catch {}
      }
      const handler = target['on' + event.type];
      if (typeof handler === 'function') try { handler.call(target, event); } catch {}
      return !event.defaultPrevented;
    };
  };
  listen(g, listeners);
  const makeEvent = (type, fields = {}) => ({
    type, defaultPrevented: false, cancelable: true, ...fields,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, stopImmediatePropagation() {},
  });

  // Timers, on the host's clock.
  const timers = new Map();
  let timerCount = 0;
  const arm = (callback, ms, args, repeat) => {
    const id = ++timerCount, delay = Math.max(0, Number(ms) || 0);
    timers.set(id, { callback, args, repeat: repeat ? delay : null });
    host.timer(id, delay);
    return id;
  };
  define('setTimeout', (callback, ms, ...args) => arm(callback, ms, args, false));
  define('setInterval', (callback, ms, ...args) => arm(callback, ms, args, true));
  const disarm = id => { if (timers.delete(id)) host.clear(id); };
  define('clearTimeout', disarm);
  define('clearInterval', disarm);
  define('queueMicrotask', callback => { Promise.resolve().then(callback); });
  const fire = id => {
    const timer = timers.get(id);
    if (!timer) return;
    if (timer.repeat === null) timers.delete(id); else host.timer(id, timer.repeat);
    if (typeof timer.callback === 'function') timer.callback(...timer.args);
  };
  const started = Date.now();
  define('performance', Object.freeze({ now: () => host.now(), timeOrigin: started }));

  // Text and bytes.
  const view = data => {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw new TypeError('Expected bytes');
  };
  const own = data => { const bytes = view(data); return new Uint8Array(bytes); };
  class TextEncoder {
    get encoding() { return 'utf-8'; }
    encode(text = '') { return new Uint8Array(host.encode(String(text))); }
    encodeInto(text, destination) {
      const bytes = this.encode(text), written = Math.min(bytes.length, destination.length);
      destination.set(bytes.subarray(0, written));
      return { read: String(text).length, written };
    }
  }
  class TextDecoder {
    constructor(label = 'utf-8', options = {}) {
      if (!['utf-8', 'utf8', 'unicode-1-1-utf-8'].includes(String(label).toLowerCase())) throw new RangeError('Unsupported encoding');
      this.fatal = !!options.fatal; this.ignoreBOM = !!options.ignoreBOM; this.pending = new Uint8Array(0);
    }
    get encoding() { return 'utf-8'; }
    decode(input, options = {}) {
      let bytes = input === undefined ? new Uint8Array(0) : own(input);
      if (this.pending.length) { const joined = new Uint8Array(this.pending.length + bytes.length); joined.set(this.pending); joined.set(bytes, this.pending.length); bytes = joined; }
      let keep = 0;
      if (options.stream) {
        // Holds back an incomplete sequence at the end for the next call.
        for (let i = bytes.length - 1, n = 0; i >= 0 && n < 4; i--, n++) {
          const b = bytes[i];
          if ((b & 0xc0) === 0x80) continue;
          const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
          if (need > n + 1) keep = n + 1;
          break;
        }
      }
      this.pending = keep ? bytes.slice(bytes.length - keep) : new Uint8Array(0);
      const text = host.decode(keep ? bytes.subarray(0, bytes.length - keep) : bytes, this.fatal);
      if (text === null) throw new TypeError('The encoded data was not valid.');
      return !this.ignoreBOM && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    }
  }
  define('TextEncoder', TextEncoder);
  define('TextDecoder', TextDecoder);
  const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  define('btoa', text => {
    text = String(text); let out = '';
    for (let i = 0; i < text.length; i += 3) {
      const a = text.charCodeAt(i), b = text.charCodeAt(i + 1), c = text.charCodeAt(i + 2);
      if (a > 255 || b > 255 || c > 255) throw new Error('InvalidCharacterError');
      const n = a << 16 | (b || 0) << 8 | (c || 0);
      out += base64[n >> 18 & 63] + base64[n >> 12 & 63] + (i + 1 < text.length ? base64[n >> 6 & 63] : '=') + (i + 2 < text.length ? base64[n & 63] : '=');
    }
    return out;
  });
  define('atob', text => {
    text = String(text).replace(/[\t\n\f\r ]/g, '').replace(/=+$/, ''); let out = '', bits = 0, value = 0;
    for (const ch of text) {
      const i = base64.indexOf(ch); if (i < 0) throw new Error('InvalidCharacterError');
      value = value << 6 | i; bits += 6;
      if (bits >= 8) { bits -= 8; out += String.fromCharCode(value >> bits & 255); }
    }
    return out;
  });

  // Web Crypto: random values, SHA-256 and HMAC-SHA-256, what the pinned
  // bundles use.
  const keys = new WeakMap();
  const hashName = algorithm => String(typeof algorithm === 'string' ? algorithm : algorithm?.name ?? '').toUpperCase();
  const subtle = Object.freeze({
    digest: async (algorithm, data) => {
      if (hashName(algorithm) !== 'SHA-256') throw new Error('NotSupportedError');
      return host.sha256(own(data));
    },
    importKey: async (format, data, algorithm, extractable, usages) => {
      const hash = hashName(algorithm?.hash);
      if (format !== 'raw' || hashName(algorithm) !== 'HMAC' || hash !== 'SHA-256') throw new Error('NotSupportedError');
      const key = Object.freeze({ type: 'secret', extractable: !!extractable, algorithm: Object.freeze({ name: 'HMAC', hash: { name: 'SHA-256' } }), usages: [...usages] });
      keys.set(key, own(data));
      return key;
    },
    sign: async (algorithm, key, data) => {
      if (hashName(algorithm) !== 'HMAC' || !keys.has(key)) throw new Error('InvalidAccessError');
      return host.hmac(keys.get(key), own(data));
    },
  });
  const getRandomValues = array => {
    const bytes = new Uint8Array(host.random(array.byteLength));
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(bytes);
    return array;
  };
  const randomUUID = () => {
    const b = getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map(v => v.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  define('crypto', Object.freeze({ subtle, getRandomValues, randomUUID }));

  // URLs.
  const formEncode = value => encodeURIComponent(value).replace(/[!'()~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+');
  const formDecode = value => { try { return decodeURIComponent(value.replace(/\+/g, ' ')); } catch { return value; } };
  class URLSearchParams {
    constructor(init = '') {
      this.list = []; this.changed = null;
      if (init instanceof URLSearchParams) this.list = init.list.map(([k, v]) => [k, v]);
      else if (typeof init === 'string') {
        for (const part of init.replace(/^\?/, '').split('&')) if (part) {
          const at = part.indexOf('=');
          this.list.push(at < 0 ? [formDecode(part), ''] : [formDecode(part.slice(0, at)), formDecode(part.slice(at + 1))]);
        }
      } else if (init && typeof init[Symbol.iterator] === 'function') for (const [k, v] of init) this.list.push([String(k), String(v)]);
      else if (init && typeof init === 'object') for (const k of Object.keys(init)) this.list.push([k, String(init[k])]);
    }
    get size() { return this.list.length; }
    append(k, v) { this.list.push([String(k), String(v)]); this.changed?.(); }
    set(k, v) {
      k = String(k); const i = this.list.findIndex(e => e[0] === k);
      this.list = this.list.filter((e, j) => e[0] !== k || j === i);
      if (i < 0) this.list.push([k, String(v)]); else this.list[i][1] = String(v);
      this.changed?.();
    }
    get(k) { const e = this.list.find(e => e[0] === String(k)); return e ? e[1] : null; }
    getAll(k) { return this.list.filter(e => e[0] === String(k)).map(e => e[1]); }
    has(k) { return this.list.some(e => e[0] === String(k)); }
    delete(k) { this.list = this.list.filter(e => e[0] !== String(k)); this.changed?.(); }
    sort() { this.list.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0); this.changed?.(); }
    forEach(f, self) { for (const [k, v] of this.list) f.call(self, v, k, this); }
    keys() { return this.list.map(e => e[0])[Symbol.iterator](); }
    values() { return this.list.map(e => e[1])[Symbol.iterator](); }
    entries() { return this.list.map(e => [e[0], e[1]])[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    toString() { return this.list.map(([k, v]) => formEncode(k) + '=' + formEncode(v)).join('&'); }
  }
  const absolute = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/(?:([^/?#@:]*)(?::([^/?#@]*))?@)?(\[[^\]]*\]|[^/?#:]*)(?::(\d*))?([^?#]*)(\?[^#]*)?(#.*)?$/;
  class URL {
    constructor(input, base) {
      let text = String(input).trim();
      if (!absolute.test(text)) {
        if (base === undefined) throw new TypeError('Invalid URL');
        const b = new URL(base);
        if (text.startsWith('//')) text = b.protocol + text;
        else if (text.startsWith('/')) text = b.origin + text;
        else if (text.startsWith('?')) text = b.origin + b.pathname + text;
        else if (text.startsWith('#')) text = b.origin + b.pathname + b.search + text;
        else text = b.origin + b.pathname.replace(/[^/]*$/, '') + text;
      }
      const m = absolute.exec(text);
      if (!m) throw new TypeError('Invalid URL');
      this.protocol = m[1].toLowerCase(); this.username = m[2] ?? ''; this.password = m[3] ?? '';
      this.hostname = m[4].toLowerCase();
      const port = m[5] ?? '';
      this.port = (this.protocol === 'https:' && port === '443') || (this.protocol === 'http:' && port === '80') ? '' : port;
      const segments = [];
      for (const segment of (m[6] || '/').split('/').slice(1)) {
        if (segment === '..') segments.pop(); else if (segment !== '.') segments.push(segment);
      }
      this.pathname = '/' + segments.join('/');
      this.hash = m[8] && m[8] !== '#' ? m[8] : '';
      this.rawSearch = m[7] && m[7] !== '?' ? m[7] : '';
      this.searchParams = new URLSearchParams(this.rawSearch);
      this.searchParams.changed = () => { const s = this.searchParams.toString(); this.rawSearch = s ? '?' + s : ''; };
    }
    get search() { return this.rawSearch; }
    set search(value) {
      value = String(value); this.rawSearch = value && value !== '?' ? (value.startsWith('?') ? value : '?' + value) : '';
      const changed = this.searchParams.changed; this.searchParams = new URLSearchParams(this.rawSearch); this.searchParams.changed = changed;
    }
    get host() { return this.hostname + (this.port ? ':' + this.port : ''); }
    get origin() { return this.protocol + '//' + this.host; }
    get href() {
      const user = this.username ? this.username + (this.password ? ':' + this.password : '') + '@' : '';
      return this.protocol + '//' + user + this.host + this.pathname + this.search + this.hash;
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
    static canParse(input, base) { try { new URL(input, base); return true; } catch { return false; } }
  }
  define('URL', URL);
  define('URLSearchParams', URLSearchParams);
  const address = new URL(host.address);
  define('location', Object.freeze({
    href: address.href, origin: address.origin, protocol: address.protocol, host: address.host, hostname: address.hostname,
    port: address.port, pathname: address.pathname, search: address.search, hash: address.hash, toString: () => address.href,
  }));
  define('navigator', Object.freeze({
    userAgent: host.userAgent, language: host.language, languages: Object.freeze([host.language]), platform: host.platform,
    vendor: 'Apple Computer, Inc.', maxTouchPoints: 5, onLine: true, cookieEnabled: true, hardwareConcurrency: 4,
  }));

  // A console that keeps nothing: what a page would print may hold what it
  // was given, which is not logged.
  const quiet = () => {};
  define('console', Object.freeze(Object.fromEntries(['assert', 'clear', 'count', 'countReset', 'debug', 'dir', 'dirxml',
    'error', 'group', 'groupCollapsed', 'groupEnd', 'info', 'log', 'table', 'time', 'timeEnd', 'timeLog', 'trace', 'warn']
    .map(name => [name, quiet]))));

  // Intl, which QuickJS has none of: only the locale and time zone a page
  // resolves, as a browser's own date format names them.
  if (typeof globalThis.Intl === 'undefined') {
    // Callable with or without `new`, as a browser's is.
    function DateTimeFormat() {
      return Object.freeze({
        resolvedOptions: () => ({ locale: host.language, calendar: 'gregory', numberingSystem: 'latn', timeZone: host.timeZone }),
      });
    }
    define('Intl', Object.freeze({ DateTimeFormat }));
  }

  // Fetch: headers, bodies, requests, responses and aborting.
  class Headers {
    constructor(init) {
      this.map = new Map();
      if (init instanceof Headers) init.forEach((v, k) => this.append(k, v));
      else if (Array.isArray(init)) for (const [k, v] of init) this.append(k, v);
      else if (init && typeof init === 'object') for (const k of Object.keys(init)) this.append(k, init[k]);
    }
    append(k, v) { k = String(k).toLowerCase(); v = String(v).trim(); this.map.set(k, this.map.has(k) ? this.map.get(k) + ', ' + v : v); }
    set(k, v) { this.map.set(String(k).toLowerCase(), String(v).trim()); }
    get(k) { return this.map.get(String(k).toLowerCase()) ?? null; }
    has(k) { return this.map.has(String(k).toLowerCase()); }
    delete(k) { this.map.delete(String(k).toLowerCase()); }
    forEach(f, self) { for (const [k, v] of [...this.map].sort((a, b) => a[0] < b[0] ? -1 : 1)) f.call(self, v, k, this); }
    keys() { return [...this.map.keys()].sort()[Symbol.iterator](); }
    values() { return [...this.map].sort((a, b) => a[0] < b[0] ? -1 : 1).map(e => e[1])[Symbol.iterator](); }
    entries() { return [...this.map].sort((a, b) => a[0] < b[0] ? -1 : 1)[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
  }
  const bodyBytes = body => {
    if (body === undefined || body === null) return null;
    if (typeof body === 'string') return new TextEncoder().encode(body);
    if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return own(body);
    return new TextEncoder().encode(String(body));
  };
  const bodyType = body => typeof body === 'string' ? 'text/plain;charset=UTF-8' :
    body instanceof URLSearchParams ? 'application/x-www-form-urlencoded;charset=UTF-8' : null;
  class AbortSignal {
    constructor() { this.aborted = false; this.reason = undefined; this.onabort = null; listen(this, new Map()); }
    throwIfAborted() { if (this.aborted) throw this.reason; }
    static abort(reason) { const c = new AbortController(); c.abort(reason); return c.signal; }
    static timeout(ms) { const c = new AbortController(); setTimeout(() => c.abort(abortError('TimeoutError')), ms); return c.signal; }
  }
  const abortError = (name = 'AbortError') => { const e = new Error('The operation was aborted.'); e.name = name; return e; };
  class AbortController {
    constructor() { this.signal = new AbortSignal(); }
    abort(reason = abortError()) {
      if (this.signal.aborted) return;
      this.signal.aborted = true; this.signal.reason = reason;
      this.signal.dispatchEvent(makeEvent('abort'));
    }
  }
  define('AbortController', AbortController);
  define('AbortSignal', AbortSignal);
  class Body {
    init(bytes) {
      this.bytes = bytes; this.bodyUsed = false;
      let given = false;
      const owner = this;
      this.body = bytes === null ? null : {
        get locked() { return given; },
        getReader() {
          if (given) throw new TypeError('Locked');
          given = true; owner.bodyUsed = true;
          let done = false;
          return {
            read: async () => {
              if (done || owner.bytes === null) return { done: true, value: undefined };
              done = true; const value = owner.bytes; owner.bytes = new Uint8Array(0); return { done: false, value };
            },
            cancel: async () => { done = true; owner.bytes = new Uint8Array(0); },
            releaseLock() {},
            closed: Promise.resolve(),
          };
        },
        cancel: async () => { owner.bytes = new Uint8Array(0); },
      };
    }
    take() {
      if (this.bodyUsed) return Promise.reject(new TypeError('Body has already been consumed.'));
      this.bodyUsed = true;
      const bytes = this.bytes ?? new Uint8Array(0);
      this.bytes = new Uint8Array(0);
      return Promise.resolve(bytes);
    }
    async arrayBuffer() { const b = await this.take(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
    async bytes() { return new Uint8Array(await this.take()); }
    async text() { return new TextDecoder().decode(await this.take()); }
    async json() { return JSON.parse(await this.text()); }
  }
  class Request extends Body {
    constructor(input, init = {}) {
      super();
      const from = input instanceof Request ? input : null;
      this.url = new URL(from ? from.url : String(input), location.href).href;
      this.method = String(init.method ?? from?.method ?? 'GET').toUpperCase();
      this.headers = new Headers(init.headers ?? from?.headers);
      this.credentials = init.credentials ?? from?.credentials ?? 'same-origin';
      this.redirect = init.redirect ?? from?.redirect ?? 'follow';
      this.mode = init.mode ?? from?.mode ?? 'cors';
      this.cache = init.cache ?? from?.cache ?? 'default';
      this.referrer = 'about:client';
      this.signal = init.signal ?? from?.signal ?? new AbortSignal();
      const body = 'body' in init ? init.body : undefined;
      if (body !== undefined && body !== null && ['GET', 'HEAD'].includes(this.method)) throw new TypeError('Request with GET/HEAD method cannot have body.');
      const type = bodyType(body);
      if (type && !this.headers.has('content-type')) this.headers.set('content-type', type);
      this.init(body !== undefined ? bodyBytes(body) : from?.bytes ?? null);
    }
    clone() { return new Request(this, { body: this.bytes }); }
  }
  class Response extends Body {
    constructor(body = null, init = {}) {
      super();
      this.status = init.status ?? 200; this.statusText = init.statusText ?? '';
      this.headers = new Headers(init.headers);
      const type = bodyType(body);
      if (type && !this.headers.has('content-type')) this.headers.set('content-type', type);
      this.ok = this.status >= 200 && this.status < 300;
      this.type = 'basic'; this.redirected = false; this.url = '';
      this.init(bodyBytes(body));
    }
    clone() { const r = new Response(this.bytes, this); r.url = this.url; r.redirected = this.redirected; return r; }
    static json(value, init = {}) { return new Response(JSON.stringify(value), { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } }); }
    static error() { const r = new Response(null, { status: 0 }); r.type = 'error'; return r; }
  }
  define('Headers', Headers);
  define('Request', Request);
  define('Response', Response);
  const pending = new Map();
  let fetchCount = 0;
  define('fetch', (input, init = {}) => new Promise((resolve, reject) => {
    let request;
    try { request = new Request(input, init); } catch (error) { reject(error); return; }
    const signal = request.signal;
    if (signal.aborted) { reject(signal.reason); return; }
    const id = ++fetchCount, headers = [];
    request.headers.forEach((value, name) => headers.push([name, value]));
    if (!host.send(id, request.method, request.url, JSON.stringify(headers), request.bytes, request.redirect)) {
      reject(new TypeError('Failed to fetch')); return;
    }
    const abort = () => { if (pending.delete(id)) { host.cancel(id); reject(signal.reason); } };
    pending.set(id, { resolve, reject, signal, abort });
    signal.addEventListener('abort', abort);
  }));
  const deliver = (id, status, url, redirected, headers, buffer) => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id); call.signal.removeEventListener('abort', call.abort);
    const response = new Response([101, 204, 205, 304].includes(status) ? null : new Uint8Array(buffer), { status, headers: JSON.parse(headers) });
    response.url = url; response.redirected = redirected;
    call.resolve(response);
  };
  const fail = id => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id); call.signal.removeEventListener('abort', call.abort);
    call.reject(new TypeError('Failed to fetch'));
  };

  // What the host calls: a step, a timer, an answer, an error.
  const step = (name, function_, args) => {
    const value = g[name]?.[function_](...JSON.parse(args));
    return value === undefined || value === null ? null : typeof value === 'string' ? value : JSON.stringify(value);
  };
  const event = (type, reason) => {
    g.dispatchEvent(makeEvent(type, type === 'error' ? { error: reason, message: String(reason?.message ?? reason) } : { reason, promise: null }));
  };
  host.register({ step, fire, deliver, fail, event });
})();
