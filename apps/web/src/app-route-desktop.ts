import { AppRouteError, privateAppRouteConfiguration, type AppRouteFailure, type AppRouteImport, type AppRouteKind } from './app-route-profile';
import type { AppRouteSummary } from './app-route-store';
import type { AppProvider, AppService } from './app-config';

// The desktop app's routes bridge (apps/desktop/src/preload.cts). Saved routes
// live in the desktop main process, encrypted with OS storage; this page only
// ever receives their summaries. Main routes each provider's traffic through
// the first route this page reports for it. In a browser there is no bridge.
interface DesktopRouteBridge {
  list(): Promise<unknown>;
  add(name: string, configuration: string): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  assign(assignments: Record<AppService, string>): Promise<unknown>;
  ready(provider: AppService, routeId: string): Promise<unknown>;
  hold(session: string, provider: AppService, route: string): Promise<unknown>;
  release(session: string, provider?: AppService): Promise<unknown>;
  subscribe(listener: () => void): () => void;
  kinds(): Promise<unknown>;
}

const FAILURES: readonly AppRouteFailure[] = ['SIZE', 'TEXT', 'FORMAT', 'OPTION', 'PEERS', 'VALUE', 'DNS', 'STORAGE', 'LIMIT', 'NAME', 'MISSING', 'CONFLICT', 'KIND'];
const KINDS: readonly AppRouteKind[] = ['http-connect', 'socks5', 'wireguard', 'openvpn', 'openconnect'];
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

function summaries(result: unknown): AppRouteSummary[] {
  if (record(result, ['ok', 'category']) && result.ok === false)
    throw new AppRouteError(FAILURES.includes(result.category as AppRouteFailure) ? result.category as AppRouteFailure : 'STORAGE');
  if (!record(result, ['ok', 'value']) || result.ok !== true || !Array.isArray(result.value) || result.value.length > 8) throw new AppRouteError('STORAGE');
  return result.value.map(item => {
    if (!record(item, ['id', 'name', 'kind', 'endpoint', 'publicKey']) || !uuid(item.id) || typeof item.name !== 'string' ||
      !KINDS.includes(item.kind as AppRouteKind) || typeof item.endpoint !== 'string' ||
      !(item.publicKey === null || typeof item.publicKey === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(item.publicKey))) throw new AppRouteError('STORAGE');
    return { id: item.id, name: item.name, kind: item.kind as AppRouteKind, endpoint: item.endpoint, publicKey: item.publicKey };
  });
}

// The route store and route starter used when the desktop bridge exists.
export class DesktopAppRoutes {
  private known: AppRouteSummary[] = [];
  // The kinds this desktop build runs, as main reports them; none until then.
  private offered: readonly AppRouteKind[] = [];
  private assigned?: { key: string; sent: Promise<void> };
  private readonly listeners = new Set<() => void>();
  constructor(private readonly bridge: DesktopRouteBridge) {
    bridge.subscribe(() => { void this.summaries().catch(() => {}).finally(() => this.notify()); });
    void this.summaries().then(() => this.notify(), () => {});
    void Promise.resolve().then(() => bridge.kinds()).then(value => {
      if (Array.isArray(value) && value.length <= KINDS.length && new Set(value).size === value.length &&
        value.every(kind => KINDS.includes(kind))) { this.offered = value as AppRouteKind[]; this.notify(); }
    }, () => {});
  }
  // Whether this desktop build runs a kind of route. Import refuses the others.
  offers(kind: AppRouteKind): boolean { return this.offered.includes(kind); }
  private notify() { for (const listener of this.listeners) { try { listener(); } catch {} } }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  private async call(request: Promise<unknown>): Promise<AppRouteSummary[]> {
    let result: unknown;
    try { result = await request; } catch { throw new AppRouteError('STORAGE'); }
    try { return this.known = summaries(result); } catch (error) { this.known = []; throw error; }
  }
  summaries(): Promise<AppRouteSummary[]> { return this.call(this.bridge.list()); }
  add(name: string, imported: AppRouteImport): Promise<AppRouteSummary[]> {
    return this.call(this.bridge.add(name, privateAppRouteConfiguration(imported)));
  }
  remove(id: string): Promise<AppRouteSummary[]> { return this.call(this.bridge.remove(id)); }
  // A saved route this app can run for playback.
  usable(id: string): boolean { return this.known.some(route => route.id === id && this.offers(route.kind)); }
  // A saved route's name, once its summary has been read.
  name(id: string): string | undefined { return this.known.find(route => route.id === id)?.name; }
  // Reports each provider's first route, as Android routes it: the desktop
  // carries one route per provider, so instances that disagree refuse it.
  // Resolves once main has applied it, before any request for those providers.
  assign(providers: readonly AppProvider[]): Promise<void> {
    const choice = (service: AppService) => {
      const firsts = new Set(providers.filter(provider => provider.service === service && provider.routes.length).map(provider => provider.routes[0]));
      return firsts.size === 0 ? 'system' : firsts.size === 1 ? [...firsts][0] : 'conflict';
    };
    const assignments = { abema: choice('abema'), twitch: choice('twitch') }, key = JSON.stringify(assignments);
    if (key === this.assigned?.key) return this.assigned.sent;
    const sent = this.bridge.assign(assignments).then(() => {}, () => { if (this.assigned?.key === key) this.assigned = undefined; });
    this.assigned = { key, sent };
    return sent;
  }
  // Waits until main carries this provider's traffic through this route, a
  // saved route or 'system'; during playback, until another held route is
  // released.
  async ready(service: AppService, routeId: string): Promise<boolean> {
    try { const result = await this.bridge.ready(service, routeId); return record(result, ['ok']) && result.ok === true; }
    catch { return false; }
  }
  // Playback holds this provider's current route, System network or a saved
  // route, under its session id: main keeps the provider on it, postponing
  // route changes and the route's deletion, until it is released, as an
  // Android playback run owns its route session. False if the provider does
  // not use this route now.
  async hold(session: string, service: AppService, route: string): Promise<boolean> {
    try { const result = await this.bridge.hold(session, service, route); return record(result, ['ok']) && result.ok === true; }
    catch { return false; }
  }
  // Releases one provider's hold, or all of the session's.
  release(session: string, service?: AppService): void {
    void Promise.resolve().then(() => service === undefined ? this.bridge.release(session) : this.bridge.release(session, service)).catch(() => {});
  }
}

let routes: DesktopAppRoutes | undefined;
export function desktopAppRoutes(): DesktopAppRoutes | undefined {
  if (routes) return routes;
  const bridge = (globalThis as { tachiaiDesktop?: { routes?: DesktopRouteBridge } }).tachiaiDesktop?.routes;
  if (!bridge || (['list', 'add', 'remove', 'assign', 'ready', 'hold', 'release', 'subscribe', 'kinds'] as const).some(name => typeof bridge[name] !== 'function')) return undefined;
  return routes = new DesktopAppRoutes(bridge);
}
