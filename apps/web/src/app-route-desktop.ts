import { AppRouteError, privateAppRouteConfiguration, type AppRouteFailure, type AppRouteImport, type AppRouteKind } from './app-route-profile';
import type { AppRouteSummary } from './app-route-store';
import type { AppService } from './app-config';

// The desktop app's routes bridge (apps/desktop/src/preload.cts). Saved routes
// live in the desktop main process, encrypted with OS storage; this page only
// ever receives their summaries. In a browser there is no bridge.
interface DesktopRouteBridge {
  list(): Promise<unknown>;
  add(name: string, configuration: string): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  start(provider: AppService, routeId: string): Promise<unknown>;
  stop(token: string): Promise<unknown>;
  subscribe(listener: () => void): () => void;
}

const FAILURES: readonly AppRouteFailure[] = ['SIZE', 'TEXT', 'FORMAT', 'OPTION', 'PEERS', 'VALUE', 'STORAGE', 'LIMIT', 'NAME', 'MISSING', 'CONFLICT'];
const KINDS: readonly AppRouteKind[] = ['http-connect', 'socks5', 'wireguard', 'openvpn', 'openconnect'];
// The kinds the desktop route sidecar runs.
const RUNNABLE: readonly AppRouteKind[] = ['http-connect', 'socks5', 'wireguard'];
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

function summaries(result: unknown): AppRouteSummary[] {
  if (record(result, ['ok', 'category']) && result.ok === false)
    throw new AppRouteError(FAILURES.includes(result.category as AppRouteFailure) ? result.category as AppRouteFailure : 'STORAGE');
  if (!record(result, ['ok', 'value']) || result.ok !== true || !Array.isArray(result.value) || result.value.length > 8) throw new AppRouteError('STORAGE');
  return result.value.map(item => {
    if (!record(item, ['id', 'name', 'kind', 'endpoint']) || !uuid(item.id) || typeof item.name !== 'string' ||
      !KINDS.includes(item.kind as AppRouteKind) || typeof item.endpoint !== 'string') throw new AppRouteError('STORAGE');
    return { id: item.id, name: item.name, kind: item.kind as AppRouteKind, endpoint: item.endpoint };
  });
}

// The route store and route starter used when the desktop bridge exists.
export class DesktopAppRoutes {
  private known: AppRouteSummary[] = [];
  private readonly listeners = new Set<() => void>();
  constructor(private readonly bridge: DesktopRouteBridge) {
    bridge.subscribe(() => { void this.summaries().catch(() => {}).finally(() => this.notify()); });
    void this.summaries().then(() => this.notify(), () => {});
  }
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
  usable(id: string): boolean { return this.known.some(route => route.id === id && RUNNABLE.includes(route.kind)); }
  // Starts the provider's route for one watch; the result stops it.
  async start(service: AppService, routeId: string): Promise<() => Promise<void>> {
    const result = await this.bridge.start(service, routeId);
    if (!record(result, ['ok', 'token']) || result.ok !== true || !uuid(result.token)) throw Error('Route unavailable.');
    const token = result.token;
    let stopped: Promise<void> | undefined;
    return () => stopped ??= this.bridge.stop(token).then(() => {}, () => {});
  }
}

let routes: DesktopAppRoutes | undefined;
export function desktopAppRoutes(): DesktopAppRoutes | undefined {
  if (routes) return routes;
  const bridge = (globalThis as { tachiaiDesktop?: { routes?: DesktopRouteBridge } }).tachiaiDesktop?.routes;
  if (!bridge || (['list', 'add', 'remove', 'start', 'stop', 'subscribe'] as const).some(name => typeof bridge[name] !== 'function')) return undefined;
  return routes = new DesktopAppRoutes(bridge);
}
