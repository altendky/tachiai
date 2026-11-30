// Provider-supplied code never runs in the app origin. Each provider's frames
// load from that provider's own origin, so provider code cannot reach the app
// window, its storage or anything the app exposes. The app talks to a frame
// only through one MessagePort, and treats every reply as untrusted data.
export type IsolatedProvider = 'abema';

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost'];
const PROTOCOL = 'tachiai-provider-frame';
const MAX_PENDING = 64;

// The desktop app serves each provider at its own host of the app scheme.
// Loopback development and tests use the provider's `.localhost` name on the
// same port, which browsers treat as a separate, secure origin. Anywhere else
// there is no isolated origin, so provider frames are unavailable.
export function providerFrameOrigin(provider: IsolatedProvider, app: { protocol: string; hostname: string; port: string } = location): string | undefined {
  if (app.protocol === 'tachiai:' && app.hostname === 'app' && !app.port) return `tachiai://${provider}`;
  if ((app.protocol === 'http:' || app.protocol === 'https:') && LOOPBACK_HOSTS.includes(app.hostname))
    return `${app.protocol}//${provider}.localhost${app.port ? ':' + app.port : ''}`;
  return undefined;
}

export function providerFrameUrl(provider: IsolatedProvider, page: string): URL | undefined {
  const origin = providerFrameOrigin(provider);
  return origin ? new URL(import.meta.env.BASE_URL + page, origin) : undefined;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value: Record<string, unknown>) => Object.keys(value).sort().join(',');

// A loaded frame document must announce itself within this time.
const ANNOUNCE_LIMIT_MS = 5000;

// Parent side. Resolves with the frame's port once the frame document at the
// expected origin announces itself; register before navigating the frame.
// A frame that loads a document (an error page, a refused or wrong page) but
// does not announce itself soon after is refused without waiting longer.
export function awaitProviderFrame(frame: HTMLIFrameElement, origin: string, signal: AbortSignal): Promise<ProviderFramePort> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (port?: ProviderFramePort) => {
      window.removeEventListener('message', announced); signal.removeEventListener('abort', aborted);
      frame.removeEventListener('load', loaded); clearTimeout(timer);
      port ? resolve(port) : reject(Error('Provider frame unavailable.'));
    };
    const aborted = () => finish();
    const loaded = () => { clearTimeout(timer); timer = setTimeout(() => finish(), ANNOUNCE_LIMIT_MS); };
    const announced = (event: MessageEvent) => {
      const child = frame.contentWindow;
      // Anything else the frame posts is not part of this protocol and is ignored.
      if (!child || event.source !== child || event.origin !== origin || event.ports.length || !record(event.data) ||
        keys(event.data) !== 'step,type' || event.data.type !== PROTOCOL || event.data.step !== 'ready') return;
      const channel = new MessageChannel();
      // The target origin drops the port if the frame has since navigated away.
      child.postMessage({ type: PROTOCOL, step: 'connect' }, origin, [channel.port2]);
      finish(new ProviderFramePort(channel.port1));
    };
    if (signal.aborted) { reject(Error('Provider frame unavailable.')); return; }
    window.addEventListener('message', announced); signal.addEventListener('abort', aborted, { once: true });
    frame.addEventListener('load', loaded);
  });
}

export class ProviderFramePort {
  private next = 0;
  private closed = false;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly listeners = new Set<(name: string, value: unknown) => void>();
  private readonly closers = new Set<() => void>();
  constructor(private readonly port: MessagePort) {
    port.onmessage = event => this.received(event.data);
    port.onmessageerror = () => this.close();
    // The entangled port closes when the frame document is destroyed.
    (port as EventTarget).addEventListener('close', () => this.close());
    port.start();
  }
  private received(data: unknown) {
    if (this.closed || !record(data)) return;
    if (data.kind === 'reply' && keys(data) === 'id,kind,ok,result' && typeof data.id === 'number' && typeof data.ok === 'boolean') {
      const call = this.pending.get(data.id); if (!call) return;
      this.pending.delete(data.id);
      data.ok ? call.resolve(data.result) : call.reject(Error('Provider frame refused.'));
    } else if (data.kind === 'event' && keys(data) === 'kind,name,value' && typeof data.name === 'string') {
      for (const listener of this.listeners) listener(data.name, data.value);
    }
  }
  get open(): boolean { return !this.closed; }
  onEvent(listener: (name: string, value: unknown) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  onClose(closer: () => void): void { if (this.closed) closer(); else this.closers.add(closer); }
  call(method: string, args: unknown = null, transfer: Transferable[] = []): Promise<unknown> {
    if (this.closed || this.pending.size >= MAX_PENDING) return Promise.reject(Error('Provider frame unavailable.'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.port.postMessage({ kind: 'call', id, method, args }, transfer); }
      catch { this.pending.delete(id); reject(Error('Provider frame unavailable.')); }
    });
  }
  send(method: string, args: unknown = null): void {
    if (this.closed) return;
    try { this.port.postMessage({ kind: 'send', id: 0, method, args }); } catch { this.close(); }
  }
  close(): void {
    if (this.closed) return; this.closed = true;
    this.port.onmessage = this.port.onmessageerror = null; this.port.close(); this.listeners.clear();
    for (const call of this.pending.values()) call.reject(Error('Provider frame unavailable.'));
    this.pending.clear();
    const closers = [...this.closers]; this.closers.clear();
    for (const closer of closers) { try { closer(); } catch {} }
  }
}

// Frame side. Returns undefined unless this document is a direct child of an
// app page whose provider origin is this document's own origin.
export function providerFrameParentOrigin(provider: IsolatedProvider): string | undefined {
  try {
    const ancestors = location.ancestorOrigins;
    if (window.parent === window || window.parent !== window.top || !ancestors || ancestors.length !== 1) return undefined;
    const parent = new URL(ancestors[0]);
    return parent.origin === ancestors[0] && providerFrameOrigin(provider, parent) === location.origin ? parent.origin : undefined;
  } catch { return undefined; }
}

export interface ProviderFrameService {
  emit(name: string, value: unknown): void;
}
export type ProviderFrameHandlers = Record<string, (args: unknown) => unknown>;

export function serveProviderFrame(provider: IsolatedProvider, handlers: ProviderFrameHandlers,
  connected: (service: ProviderFrameService) => void = () => {}): boolean {
  const parentOrigin = providerFrameParentOrigin(provider);
  if (!parentOrigin) return false;
  let port: MessagePort | undefined;
  const reply = (id: number, ok: boolean, result: unknown, transfer: Transferable[] = []) => {
    try { port?.postMessage({ kind: 'reply', id, ok, result }, transfer); } catch {}
  };
  const handle = async (data: unknown) => {
    if (!record(data) || keys(data) !== 'args,id,kind,method' || typeof data.id !== 'number' || typeof data.method !== 'string' ||
      !Object.hasOwn(handlers, data.method) || (data.kind !== 'call' && data.kind !== 'send')) {
      if (record(data) && data.kind === 'call' && typeof data.id === 'number') reply(data.id, false, null);
      return;
    }
    try {
      const result = await handlers[data.method](data.args);
      if (data.kind === 'call') reply(data.id, true, result ?? null);
    } catch { if (data.kind === 'call') reply(data.id, false, null); }
  };
  const connect = (event: MessageEvent) => {
    if (port || event.source !== window.parent || event.origin !== parentOrigin) return;
    if (!record(event.data) || keys(event.data) !== 'step,type' || event.data.type !== PROTOCOL ||
      event.data.step !== 'connect' || event.ports.length !== 1) return;
    window.removeEventListener('message', connect);
    port = event.ports[0]; port.onmessage = message => { void handle(message.data); }; port.start();
    const service = Object.freeze({ emit(name: string, value: unknown) {
      try { port?.postMessage({ kind: 'event', name, value }); } catch {}
    } });
    connected(service);
  };
  window.addEventListener('message', connect);
  window.parent.postMessage({ type: PROTOCOL, step: 'ready' }, parentOrigin);
  return true;
}
