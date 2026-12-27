import shaka from 'shaka-player/dist/shaka-player.compiled';
import { createClosedBrowserFetch } from './twitch-transport';
import type { MediaCheckpoint, MediaObservation, MediaObserver, MediaRefusal } from './twitch-media-diagnostic';
import { retryWait, type MediaAttemptOutcome, type MediaRules } from './media-retry';
import { MediaRequestTimer, mediaRequestTiming, type MediaRequestTiming } from './media-request-timer';

export function twitchMediaRequest(type: shaka.net.NetworkingEngine.RequestType, method: string) {
  const kinds = shaka.net.NetworkingEngine.RequestType;
  return { requestKind: type === kinds.MANIFEST ? 'manifest' as const : type === kinds.SEGMENT ? 'segment' as const : 'other' as const,
    method: method === 'GET' ? 'GET' as const : method === 'HEAD' ? 'HEAD' as const : 'OTHER' as const };
}

// How the request failed whose error Shaka passes on as the player's own, by
// that error's identity alone; undefined for any other error.
const failedRequests = new WeakMap<object, MediaAttemptOutcome>();
export const failedMediaRequest = (error: unknown): MediaAttemptOutcome | undefined =>
  typeof error === 'object' && error !== null ? failedRequests.get(error) : undefined;

// This diagnostic replaces Shaka's HTTPS scheme plugin, so no built-in XHR or
// default Fetch implementation can follow redirects or send ambient cookies.
// Each request has the shared core's media limits (#1263): its headers, then
// each part of its body. Shaka's own timers are turned off where it is
// configured, so running out is this plugin's fetch-timeout.
// Shaka gives a scheme plugin only the basic request type; its request
// filters also receive the advanced one. initSegment says whether a filter saw
// the request as an initialization segment, which (as Android's
// MEDIA_INITIALIZATION) is no media segment whose body may keep arriving.
// The shared core decides whether each response is read, as on Android
// (#1381), and whether a failed attempt is tried again (#1279), each with its
// own limits; only the last attempt's refusal is observed, so a retried
// failure does not fail the feed.
export function createTwitchMediaPlugin(admit: (uri: string) => boolean,
  beginObservation: (request: shaka.extern.Request) => MediaObserver, limits: MediaRequestTiming, rules: MediaRules,
  initSegment: (request: shaka.extern.Request) => boolean = () => false,
  playlist: (uri: string, text: string) => string | void = () => {}): shaka.extern.SchemePlugin {
  const timing = mediaRequestTiming(limits);
  const plugin: shaka.extern.SchemePlugin = (uri, request, _type, progress, received) => {
    const controller = new AbortController();
    let timeout: MediaRequestTimer | undefined;
    const observe = beginObservation(request);
    const identity = twitchMediaRequest(_type, request.method);
    const state: { checkpoint: MediaCheckpoint } = { checkpoint: 'plugin-admission' };
    let refusal: MediaRefusal | undefined;
    // This attempt's first refusal, held while a retry may follow and
    // otherwise observed at once, with how the attempt failed (#1346); its
    // HTTP status; whether any of its body arrived; and how many attempts
    // have failed before it.
    let held: MediaObservation | undefined, answered: number | undefined, bodyArrived = false, failedBefore = 0;
    const kind = _type === shaka.net.NetworkingEngine.RequestType.MANIFEST ? 'manifest' as const : 'media' as const;
    const maximum = kind === 'manifest' ? timing.manifestBytes : timing.responseBytes;
    const outcome = (why: MediaRefusal | undefined): MediaAttemptOutcome =>
      why === 'http-status' && answered !== undefined ? { kind: 'answered', httpStatus: answered } :
      why === 'fetch-aborted' || controller.signal.aborted ? { kind: 'cancelled' } :
      why === 'fetch-timeout' || why === 'fetch-rejected' || why === 'body-read' ? { kind: bodyArrived ? 'partialBody' : 'noAnswer' } :
      { kind: 'refused' };
    const retried = () => rules.retryDelayMs(kind, outcome(refusal), failedBefore + 1);
    const report = (step: MediaCheckpoint, why?: MediaRefusal, http?: number) => {
      state.checkpoint = step; refusal ??= why;
      const event = { ...identity, checkpoint: step, ...(refusal ? { refusal } : {}), ...(http === undefined ? {} : { http }) };
      if (!refusal || held) { if (!held) observe(event); }
      else if (retried() === undefined) observe({ ...event, gaveUp: outcome(refusal) });
      else held = event;
    };
    const deny = (step: MediaCheckpoint, why: MediaRefusal): never => { report(step, why); throw new Error('Media refused'); };
    const fetcher = createClosedBrowserFetch((url, method) => {
      const allowed = ['GET', 'HEAD'].includes(method) && admit(url.href);
      if (!allowed) report('fetch-admission', 'policy');
      return allowed;
    });
    const attempt = async (): Promise<shaka.extern.Response> => {
      {
        report('plugin-admission');
        if (request.body !== null || !admit(uri)) deny('plugin-admission', 'policy');
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(request.headers)) {
          if (name.toLowerCase() !== 'range' || !/^bytes=[0-9]+-[0-9]*$/.test(value)) deny('plugin-admission', 'policy');
          headers.Range = value;
        }
        report('fetch');
        // A media segment's body may keep arriving; any other request through a
        // route, an initialization segment included, has an overall limit, as on Android.
        timeout = new MediaRequestTimer(timing, _type === shaka.net.NetworkingEngine.RequestType.SEGMENT && !initSegment(request));
        const response = await fetcher(uri, { method: request.method, headers,
          signal: AbortSignal.any([controller.signal, timeout.signal]) });
        timeout.progressed();
        const status = Number.isSafeInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : undefined;
        report('response', undefined, status);
        // The core's admission (#1381): an HTTP refusal (#1234); a range from
        // a later position the provider did not honor, which, as on Android,
        // names no media failure of its own; then the limit for its kind
        // (#1357) on the requested range or the declared length. A HEAD
        // reads no body.
        const declared = response.headers.get('content-length'), range = /^bytes=([0-9]+)-([0-9]*)$/.exec(headers.Range ?? '');
        const position = range ? Number(range[1]) : 0, body = request.method !== 'HEAD';
        const admission = rules.admission({ manifest: kind === 'manifest', httpStatus: status ?? null, position,
          requestedBytes: body && range?.[2] ? Number(range[2]) - position + 1 : null,
          declaredBytes: body && declared !== null && /^[0-9]+$/.test(declared) ? Number(declared) : null, limitBytes: maximum });
        if (admission.kind === 'rejected') {
          answered = response.status;
          report('response', 'http-status'); await response.body?.cancel(); throw new Error('Media refused');
        }
        if (admission.kind !== 'accepted') {
          await response.body?.cancel().catch(() => {}); deny('response', admission.kind === 'limitReached' ? 'body-limit' : 'processing');
        }
        const responseHeaders = Object.fromEntries(response.headers.entries());
        received(responseHeaders);
        const chunks: Uint8Array[] = [];
        let size = 0;
        const started = performance.now();
        let lastProgress = started;
        if (request.method !== 'HEAD') {
          report('body');
          if (!response.body) return deny('body', 'body-read');
          let reader: ReadableStreamDefaultReader<Uint8Array>;
          try { reader = response.body.getReader(); } catch { return deny('body', 'body-read'); }
          try {
            for (;;) {
              let next: ReadableStreamReadResult<Uint8Array>;
              try { next = await reader.read(); }
              catch {
                return deny('body', controller.signal.aborted ? 'fetch-aborted' : timeout?.expired ? 'fetch-timeout' : 'body-read');
              }
              if (next.done) break;
              bodyArrived = true;
              timeout?.progressed();
              size += next.value.byteLength;
              if (size > maximum) deny('body', 'body-limit');
              chunks.push(next.value);
              if (request.streamDataCallback) {
                try { await request.streamDataCallback(next.value); } catch { deny('body', 'processing'); }
              }
              const now = performance.now();
              try { progress(now - lastProgress, next.value.byteLength, 0); } catch { deny('body', 'processing'); }
              lastProgress = now;
            }
          } finally { timeout?.stop(); await reader.cancel().catch(() => {}); reader.releaseLock(); }
        } else await response.body?.cancel();
        let data: Uint8Array;
        try {
          data = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
        } catch { return deny(state.checkpoint, 'processing'); }
        // The core's playlist admission (#1497), as Android's playlist
        // parser: each playlist must start #EXTM3U and ask for no key but
        // METHOD=NONE, or the feed fails with unsupported media. Its text
        // keeps a byte-order mark and replaces malformed bytes, as Android
        // decodes it.
        if (kind === 'manifest' && request.method !== 'HEAD') {
          let admitted;
          try {
            const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data);
            admitted = rules.playlist(text);
            // Before the player requests what it names (#1658). A live
            // feed's rewind buffer may give the player its own text (#974).
            const given = admitted === 'accepted' ? playlist(uri, text) : undefined;
            if (typeof given === 'string' && given !== text) data = new TextEncoder().encode(given);
          } catch { return deny(state.checkpoint, 'processing'); }
          if (admitted === 'notPlaylist') deny(state.checkpoint, 'playlist-unsupported');
          if (admitted === 'encrypted') deny(state.checkpoint, 'encryption-unsupported');
        }
        report('complete');
        return { data, headers: responseHeaders, originalRequest: request, originalUri: uri,
          uri, status: response.status, timeMs: performance.now() - started };
      }
    };
    const promise = (async (): Promise<shaka.extern.Response> => {
      for (;; failedBefore++) {
        refusal = undefined; held = undefined; answered = undefined; bodyArrived = false;
        try { return await attempt(); } catch {
          if (!refusal) report(state.checkpoint, controller.signal.aborted ? 'fetch-aborted' : timeout?.expired ? 'fetch-timeout' :
            state.checkpoint === 'fetch' ? 'fetch-rejected' : 'processing');
          // A held refusal is one the rule retries; it is observed only if
          // the wait is cut short or the request is no longer admitted.
          const wait = held ? retried() : undefined;
          timeout?.stop();
          if (wait === undefined || !await retryWait(wait, controller.signal) || !admit(uri)) {
            if (held) observe(held);
            const error = new shaka.util.Error(shaka.util.Error.Severity.CRITICAL, shaka.util.Error.Category.NETWORK,
              controller.signal.aborted ? shaka.util.Error.Code.OPERATION_ABORTED : shaka.util.Error.Code.HTTP_ERROR);
            if (!controller.signal.aborted) failedRequests.set(error, outcome(refusal));
            throw error;
          }
        } finally { timeout?.stop(); }
      }
    })();
    return new shaka.util.AbortableOperation(promise, () => { controller.abort(); return Promise.resolve(); });
  };
  return plugin;
}

export function installTwitchMediaTransport(admit: (uri: string) => boolean,
  beginObservation: (request: shaka.extern.Request) => MediaObserver, limits: MediaRequestTiming, rules: MediaRules,
  playlist?: (uri: string, text: string) => string | void): void {
  shaka.net.NetworkingEngine.unregisterScheme('http');
  shaka.net.NetworkingEngine.unregisterScheme('data');
  shaka.net.NetworkingEngine.unregisterScheme('https');
  shaka.net.NetworkingEngine.registerScheme('https', createTwitchMediaPlugin(admit, beginObservation, limits, rules, undefined, playlist),
    shaka.net.NetworkingEngine.PluginPriority.APPLICATION, true);
}
