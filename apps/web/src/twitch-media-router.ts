import shaka from 'shaka-player/dist/shaka-player.compiled';
import { TwitchMediaScope, type TwitchMediaCore } from './twitch-proof';
import { createTwitchMediaPlugin } from './twitch-shaka-transport';
import type { MediaRequestTiming } from './media-request-timer';
import type { MediaRules } from './media-retry';
import { TwitchMediaObservers, type MediaObserver } from './twitch-media-diagnostic';

// One realm-wide scheme handler, routed by the exact request object. A URI is
// never an ownership key: two accounts/players may request identical URIs.
const bindings = new WeakMap<shaka.extern.Request, TwitchMediaRoute>();
const claimed = new WeakSet<shaka.extern.Request>();
let installed = false;
const denied = () => new shaka.util.Error(shaka.util.Error.Severity.CRITICAL,
  shaka.util.Error.Category.NETWORK, shaka.util.Error.Code.OPERATION_ABORTED);

export const twitchMediaDispatcher: shaka.extern.SchemePlugin = (...args) => {
  const request = args[1];
  const owner = bindings.get(request);
  bindings.delete(request);
  if (!owner?.active) return new shaka.util.AbortableOperation(Promise.reject(denied()), () => Promise.resolve());
  return owner.dispatch(...args);
};

export function installTwitchMediaRouter(): void {
  if (installed) return;
  installed = true;
  for (const scheme of ['http', 'https', 'data']) shaka.net.NetworkingEngine.unregisterScheme(scheme);
  shaka.net.NetworkingEngine.registerScheme('https', twitchMediaDispatcher,
    shaka.net.NetworkingEngine.PluginPriority.APPLICATION, true);
}

// A live feed's rewind buffer (#974), as the route sees it: the playlist to
// give the player for an admitted media playlist, a held body for one of the
// player's own segment requests, and each complete body the player fetched.
export interface TwitchMediaRewind {
  playlist(uri: string, text: string): string;
  serve(uri: string): Uint8Array | undefined;
  fetched(uri: string, body: Uint8Array): void;
}

// A whole segment, as the rewind buffer keeps it: no byte range.
const whole = (request: shaka.extern.Request) =>
  request.method === 'GET' && !Object.keys(request.headers).some(name => name.toLowerCase() === 'range');
const bytes = (data: ArrayBufferLike | ArrayBufferView): Uint8Array =>
  data instanceof Uint8Array ? data : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);

export class TwitchMediaRoute {
  private retired = false;
  private readonly observers = new TwitchMediaObservers();
  private readonly pending = new Set<shaka.extern.IAbortableOperation<shaka.extern.Response>>();
  private readonly plugin: shaka.extern.SchemePlugin;
  private readonly scope: TwitchMediaScope;
  // Requests a filter saw as initialization segments (#1263).
  private readonly initSegments = new WeakSet<shaka.extern.Request>();

  // limits: the shared core's media request limits (#1263); core: its media
  // admission (#1372); rules: its response admission and retry rule (#1381,
  // #1279).
  // rewind: a live feed's rewind buffer, which this route's playlists,
  // segments and recordings pass through (#974).
  constructor(private readonly current: () => boolean, limits: MediaRequestTiming, core: TwitchMediaCore, rules: MediaRules,
    replay = false, private readonly rewind?: TwitchMediaRewind) {
    this.scope = new TwitchMediaScope(core, replay);
    this.plugin = createTwitchMediaPlugin(uri => this.admits(uri),
      request => this.observers.take(request), limits, rules, request => this.initSegments.has(request),
      (uri, text) => { this.scope.read(uri, text); return this.rewind?.playlist(uri, text); });
  }

  get active(): boolean { return !this.retired && this.current(); }

  // Whether this route's feed may request the address now.
  admits(uri: string): boolean { return this.active && this.scope.admits(uri); }

  // advanced: the request filter's advanced request type, when Shaka gave one.
  bind(request: shaka.extern.Request, observer: MediaObserver, advanced?: shaka.net.NetworkingEngine.AdvancedRequestType): void {
    if (!this.active || claimed.has(request)) throw denied();
    if (advanced === shaka.net.NetworkingEngine.AdvancedRequestType.INIT_SEGMENT) this.initSegments.add(request);
    // Guard streamed bytes as well as the final plugin response after retirement.
    const streamed = request.streamDataCallback;
    if (streamed) request.streamDataCallback = async data => {
      if (!this.active) throw denied();
      await streamed(data);
      if (!this.active) throw denied();
    };
    this.observers.bind(request, event => { if (this.active) observer(event); });
    claimed.add(request);
    bindings.set(request, this);
  }

  dispatch(...args: Parameters<shaka.extern.SchemePlugin>): shaka.extern.IAbortableOperation<shaka.extern.Response> {
    if (!this.active) return new shaka.util.AbortableOperation(Promise.reject(denied()), () => Promise.resolve());
    const [uri, request, type] = args;
    const segment = this.rewind !== undefined && type === shaka.net.NetworkingEngine.RequestType.SEGMENT && whole(request) &&
      !this.initSegments.has(request);
    // A recorded segment is served from memory, without a request (#974).
    // It counts for nothing in the player's bandwidth estimate.
    const held = segment && this.admits(uri) ? this.rewind!.serve(uri) : undefined;
    if (held) {
      const served = (async (): Promise<shaka.extern.Response> => {
        if (request.streamDataCallback) await request.streamDataCallback(held);
        if (!this.active) throw denied();
        return { uri, originalUri: uri, data: held, headers: {}, originalRequest: request, status: 200, timeMs: 0, fromCache: true };
      })();
      return new shaka.util.AbortableOperation(served, () => Promise.resolve());
    }
    const operation = this.plugin(...args);
    this.pending.add(operation);
    void operation.promise.then(() => this.pending.delete(operation), () => this.pending.delete(operation));
    const guarded = operation.promise.then(response => {
      if (!this.active) throw denied();
      // Only a complete, unranged body enters the rewind buffer.
      if (segment && response.status === 200) this.rewind!.fetched(uri, bytes(response.data));
      return response;
    });
    return new shaka.util.AbortableOperation(guarded, () => operation.abort());
  }

  // Fetches a segment for the rewind buffer through this route's own
  // admission, limits and retries, as the player's own requests (#974).
  // Undefined when it was not completed; it never fails the feed.
  async record(uri: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
    if (!this.admits(uri) || signal.aborted) return undefined;
    const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
    const operation = this.plugin(uri, request, shaka.net.NetworkingEngine.RequestType.SEGMENT, () => {}, () => {}, {});
    this.pending.add(operation);
    const abort = () => void operation.abort().catch(() => {});
    signal.addEventListener('abort', abort, { once: true });
    try {
      const response = await operation.promise;
      return this.active && !signal.aborted && response.status === 200 ? bytes(response.data) : undefined;
    } catch { return undefined; }
    finally { signal.removeEventListener('abort', abort); this.pending.delete(operation); }
  }

  retire(): void {
    if (this.retired) return;
    this.retired = true;
    for (const operation of this.pending) void operation.abort().catch(() => {});
  }
}
