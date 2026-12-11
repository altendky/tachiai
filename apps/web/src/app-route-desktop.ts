import { AppRouteError, privateAppRouteConfiguration, type AppRouteFailure, type AppRouteImport, type AppRouteKind } from './app-route-profile';
import type { AppRouteSummary } from './app-route-store';
import type { AppProvider, AppService } from './app-config';
import { AppRouteRun, type AppRouteAdmission, type AppRoutes, type AppRouteStartup } from './app-route-run';
import type { RunEffect, RunFeedView } from './route-engine-host';
import { canonicalUuid, type TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';
import type { FailureRoute, RouteStartupStatus, RouteTransportEvidence } from '../../../build/core/web/tachiai_core_web.js';

// The desktop app's routes bridge (apps/desktop/src/preload.cts). Saved routes
// live in the desktop main process, encrypted with OS storage; this page only
// ever receives their summaries. Main runs the shared route engine
// (route-manager.ts): this page reports its provider instances' ordered
// routes, and main decides which route carries each provider, one route per
// provider for the whole app (UX-014). In a browser there is no bridge.
interface DesktopRouteBridge {
  list(): Promise<unknown>;
  add(name: string, configuration: string): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  kinds(): Promise<unknown>;
  settings(instances: unknown): Promise<unknown>;
  ready(provider: AppService): Promise<unknown>;
  current(): Promise<unknown>;
  evidence?(provider: AppService, since: number): Promise<unknown>;
  advance?(instanceId: string, provider: AppService, ordinal: number): Promise<unknown>;
  bind(instanceId: string, provider: AppService): Promise<unknown>;
  check(binding: number): Promise<unknown>;
  unbind(binding: number): Promise<unknown>;
  startup(token: string, instances: unknown): Promise<unknown>;
  cancel(token: string): Promise<unknown>;
  play(token: string, feeds: unknown): Promise<unknown>;
  event(run: number, event: unknown): Promise<unknown>;
  stop(run: number): Promise<unknown>;
  listen(listener: (kind: string, value: unknown) => void): () => void;
  subscribe(listener: () => void): () => void;
}
const METHODS = ['list', 'add', 'remove', 'kinds', 'settings', 'ready', 'current', 'bind', 'check', 'unbind', 'startup', 'cancel', 'play',
  'event', 'stop', 'listen', 'subscribe'] as const;
const FAILURES: readonly AppRouteFailure[] = ['SIZE', 'TEXT', 'FORMAT', 'OPTION', 'PEERS', 'VALUE', 'DNS', 'STORAGE', 'LIMIT', 'NAME', 'MISSING', 'CONFLICT', 'KIND'];
const KINDS: readonly AppRouteKind[] = ['http-connect', 'socks5', 'wireguard', 'openvpn', 'openconnect'];
const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

function summaries(model: TachiaiModel, result: unknown): AppRouteSummary[] {
  if (record(result, ['ok', 'category']) && result.ok === false)
    throw new AppRouteError(FAILURES.includes(result.category as AppRouteFailure) ? result.category as AppRouteFailure : 'STORAGE');
  if (!record(result, ['ok', 'value']) || result.ok !== true || !Array.isArray(result.value) || result.value.length > 8) throw new AppRouteError('STORAGE');
  return result.value.map(item => {
    if (!record(item, ['id', 'name', 'kind', 'endpoint', 'publicKey']) || !canonicalUuid(model, item.id) || typeof item.name !== 'string' ||
      !KINDS.includes(item.kind as AppRouteKind) || typeof item.endpoint !== 'string' ||
      !(item.publicKey === null || typeof item.publicKey === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(item.publicKey))) throw new AppRouteError('STORAGE');
    return { id: item.id, name: item.name, kind: item.kind as AppRouteKind, endpoint: item.endpoint, publicKey: item.publicKey };
  });
}

const ok = (result: unknown) => record(result, ['ok']) && result.ok === true;
const failureRoute = (value: unknown): FailureRoute | null => value === null ? null : record(value, ['kind']) && value.kind === 'systemNetwork'
  ? { kind: 'systemNetwork' } : record(value, ['kind', 'title']) && value.kind === 'imported' && typeof value.title === 'string' ? { kind: 'imported', title: value.title } : null;
const currentRoute = (model: TachiaiModel, value: unknown): { route: string; name: FailureRoute } | undefined => {
  if (!record(value, ['route', 'name']) || !(value.route === 'system' || canonicalUuid(model, value.route))) return undefined;
  const name = failureRoute(value.name);
  return name ? { route: value.route as string, name } : undefined;
};
const STATUS_KINDS = new Set<RouteStartupStatus['kind']>(['waitingForRoute', 'trying', 'closing', 'using', 'usingSignIn', 'cancelled', 'timedOut',
  'routesChanged', 'cleanupUnconfirmed', 'allFailed', 'stopped']);
const count = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 64;
// A startup status line from main, with exactly its fields.
const startupStatus = (value: unknown): RouteStartupStatus | undefined => {
  if (!value || typeof value !== 'object' || !STATUS_KINDS.has((value as { kind: RouteStartupStatus['kind'] }).kind)) return undefined;
  const status = value as RouteStartupStatus, route = (named: unknown) => named === null || failureRoute(named) !== null;
  switch (status.kind) {
    case 'trying': return record(value, ['kind', 'ordinal', 'count', 'route']) && count(status.ordinal) && count(status.count) && route(status.route) ? status : undefined;
    case 'closing': return record(value, ['kind', 'ordinal']) && count(status.ordinal) ? status : undefined;
    case 'using': case 'usingSignIn': return record(value, ['kind', 'route']) && route(status.route) ? status : undefined;
    default: return record(value, ['kind']) ? status : undefined;
  }
};
const walkStatus = (model: TachiaiModel, value: unknown): { instanceId: string; status: RouteStartupStatus; progress: number } | undefined => {
  if (!record(value, ['instanceId', 'status', 'progress']) || !canonicalUuid(model, value.instanceId) || !Number.isSafeInteger(value.progress) || (value.progress as number) < 1) return undefined;
  const status = startupStatus(value.status);
  return status && { instanceId: value.instanceId, status, progress: value.progress as number };
};
const TRANSPORT_FAILURES = new Set<RouteTransportEvidence['failure']>(['dns', 'connect', 'timeout', 'tls', 'cancelled', 'unknown']);
const PHASES = new Set<RouteTransportEvidence['phase']>(['unknown', 'dns', 'connect', 'tls', 'request', 'response']);
const transportEvidence = (value: unknown): RouteTransportEvidence | undefined =>
  record(value, ['failure', 'phase', 'localCancellation']) && TRANSPORT_FAILURES.has(value.failure as never) && PHASES.has(value.phase as never) &&
  typeof value.localCancellation === 'boolean' ? value as unknown as RouteTransportEvidence : undefined;

// The route store, and the route engine in main, when the desktop bridge exists.
export class DesktopAppRoutes implements AppRoutes {
  private known: AppRouteSummary[] = [];
  // The kinds this desktop build runs, as main reports them; none until then.
  private offered: readonly AppRouteKind[] = [];
  private reported?: { key: string; sent: Promise<void> };
  private routes: Partial<Record<AppService, { route: string; name: FailureRoute }>> = {};
  private walks: Partial<Record<AppService, { instanceId: string; status: RouteStartupStatus; progress: number }>> = {};
  // Main's route sidecars still stopping, and this page's run stops main has
  // not answered yet, after which main's state is read again.
  private stoppingRoutes = false;
  // Main's report that a route's stop was unconfirmed, until the app restarts.
  private unconfirmedRoutes = false;
  private unansweredStops = 0;
  readonly runsSavedRoutes = true;
  private readonly listeners = new Set<() => void>();
  private readonly runs = new Map<number, AppRouteRun>();
  // Run messages that arrive before play() answers with their run.
  private readonly early = new Map<number, { effects?: RunEffect[]; feeds?: RunFeedView[] }[]>();
  private readonly progress = new Map<string, (status: RouteStartupStatus, final: boolean) => void>();
  // Runs that have stopped: their late messages are dropped.
  private readonly ended = new Set<number>();
  constructor(private readonly bridge: DesktopRouteBridge) {
    bridge.subscribe(() => { void Promise.all([this.summaries().catch(() => {}), this.readCurrent()]).finally(() => this.notify()); });
    void this.summaries().then(() => this.notify(), () => {});
    void this.readCurrent().then(() => this.notify());
    void Promise.resolve().then(() => bridge.kinds()).then(value => {
      if (Array.isArray(value) && value.length <= KINDS.length && new Set(value).size === value.length &&
        value.every(kind => KINDS.includes(kind))) { this.offered = value as AppRouteKind[]; this.notify(); }
    }, () => {});
    bridge.listen((kind, value) => {
      if (kind === 'progress' && record(value, ['startup', 'instanceId', 'status', 'final']) && typeof value.startup === 'string')
        this.progress.get(value.startup)?.(value.status as RouteStartupStatus, value.final === true);
      if (kind === 'run' && value && typeof value === 'object' && typeof (value as { run?: unknown }).run === 'number') {
        const message = value as { run: number; effects?: RunEffect[]; feeds?: RunFeedView[] };
        const run = this.runs.get(message.run);
        if (run) run.receive(message.effects, message.feeds);
        else if (!this.ended.has(message.run)) this.early.set(message.run, [...(this.early.get(message.run) ?? []), { effects: message.effects, feeds: message.feeds }].slice(-64));
      }
    });
  }
  private async readCurrent(): Promise<void> {
    try {
      const model = await loadAppModel(), value = await this.bridge.current();
      if (!record(value, ['abema', 'twitch']) && !record(value, ['abema', 'twitch', 'walks']) &&
        !record(value, ['abema', 'twitch', 'walks', 'stopping']) &&
        !record(value, ['abema', 'twitch', 'walks', 'stopping', 'cleanupUnconfirmed'])) return;
      const abema = currentRoute(model, value.abema), twitch = currentRoute(model, value.twitch);
      this.routes = { ...(abema ? { abema } : {}), ...(twitch ? { twitch } : {}) };
      // Main's latest walk for each provider, the status line its Connection
      // shows while no route carries it.
      const walks = record(value.walks, ['abema', 'twitch']) ? value.walks : undefined;
      const walked = { abema: walkStatus(model, walks?.abema), twitch: walkStatus(model, walks?.twitch) };
      this.walks = { ...(walked.abema ? { abema: walked.abema } : {}), ...(walked.twitch ? { twitch: walked.twitch } : {}) };
      this.stoppingRoutes = value.stopping === true;
      // Sticky, as main's is: a later read cannot confirm a stop.
      this.unconfirmedRoutes ||= value.cleanupUnconfirmed === true;
    } catch {}
  }
  stopping(): boolean { return this.stoppingRoutes || this.unansweredStops > 0; }
  cleanupUnconfirmed(): boolean { return this.unconfirmedRoutes; }
  // Whether this desktop build runs a kind of route. Import refuses the others.
  offers(kind: AppRouteKind): boolean { return this.offered.includes(kind); }
  private notify() { for (const listener of this.listeners) { try { listener(); } catch {} } }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  private async call(request: Promise<unknown>): Promise<AppRouteSummary[]> {
    let result: unknown;
    try { result = await request; } catch { throw new AppRouteError('STORAGE'); }
    let model: TachiaiModel;
    try { model = await loadAppModel(); } catch { throw new AppRouteError('STORAGE'); }
    try { return this.known = summaries(model, result); } catch (error) { this.known = []; throw error; }
  }
  summaries(): Promise<AppRouteSummary[]> { return this.call(this.bridge.list()); }
  add(name: string, imported: AppRouteImport): Promise<AppRouteSummary[]> {
    return this.call(this.bridge.add(name, privateAppRouteConfiguration(imported)));
  }
  remove(id: string): Promise<AppRouteSummary[]> { return this.call(this.bridge.remove(id)); }
  // A saved route's name, once its summary has been read.
  name(id: string): string | undefined { return this.known.find(route => route.id === id)?.name; }

  // Reports every provider instance's ordered routes. Resolves once main's
  // route engine has them, before any request for those providers.
  settings(providers: readonly AppProvider[]): Promise<void> {
    const instances = providers.map(provider => ({ id: provider.id, service: provider.service, routes: [...provider.routes] }));
    const key = JSON.stringify(instances);
    if (key === this.reported?.key) return this.reported.sent;
    const sent = this.bridge.settings(instances).then(() => {}, () => { if (this.reported?.key === key) this.reported = undefined; });
    this.reported = { key, sent };
    return sent;
  }
  // The desktop runs saved routes, so any instance with a route may carry
  // its traffic; its walk decides which.
  configured(provider: AppProvider): boolean { return provider.routes.length > 0; }
  current(service: AppService): { route: string; name: FailureRoute } | undefined { return this.routes[service]; }
  walk(service: AppService): { instanceId: string; status: RouteStartupStatus; progress: number } | undefined { return this.walks[service]; }
  async evidence(service: AppService, since: number): Promise<RouteTransportEvidence | undefined> {
    try {
      const result = await this.bridge.evidence?.(service, since);
      return record(result, ['ok', 'evidence']) && result.ok === true ? transportEvidence(result.evidence) : undefined;
    } catch { return undefined; }
  }
  async advance(instanceId: string, service: AppService, ordinal: number): Promise<boolean> {
    try { return ok(await this.bridge.advance?.(instanceId, service, ordinal)); } catch { return false; }
  }
  // Waits until main carries this provider's traffic through its route, and
  // reads which route that is, so a feed's media limits follow it (#1263).
  async ready(service: AppService): Promise<boolean> {
    let ready: boolean;
    try { ready = ok(await this.bridge.ready(service)); } catch { return false; }
    if (ready) await this.readCurrent();
    return ready;
  }
  admission(instanceId: string, service: AppService): AppRouteAdmission {
    let binding: number | undefined, closed = false;
    const unbind = () => { const value = binding; binding = undefined; if (value !== undefined) void this.bridge.unbind(value).catch(() => {}); };
    return {
      admit: async signal => {
        if (closed || signal?.aborted) return false;
        try {
          if (binding === undefined) {
            const result = await this.bridge.bind(instanceId, service);
            if (!record(result, ['ok', 'binding']) || result.ok !== true || typeof result.binding !== 'number') return false;
            if (closed) { binding = result.binding; unbind(); return false; }
            binding = result.binding;
          }
          if (ok(await this.bridge.check(binding))) return !signal?.aborted;
        } catch {}
        // A refused binding is not used again; the next request binds anew.
        unbind();
        return false;
      },
      close: () => { closed = true; unbind(); },
    };
  }
  async startup(instances: readonly { instanceId: string; service: AppService }[], progress: (status: RouteStartupStatus, final: boolean) => void,
    signal?: AbortSignal): Promise<AppRouteStartup | undefined> {
    // Each status line as it arrives; the answer repeats them all, for any
    // that would arrive after it.
    const token = crypto.randomUUID(), cancel = () => { void this.bridge.cancel(token).catch(() => {}); };
    let shown = 0;
    this.progress.set(token, (status, final) => { shown++; progress(status, final); });
    signal?.addEventListener('abort', cancel, { once: true });
    let started = false;
    try {
      const result = await this.bridge.startup(token, instances.map(({ instanceId, service }) => ({ instanceId, service })));
      started = record(result, ['ok', 'progress']) && result.ok === true;
      const lines = record(result, ['ok', 'progress']) && Array.isArray(result.progress) ? result.progress : [];
      this.progress.delete(token);
      for (const line of lines.slice(shown)) if (record(line, ['startup', 'instanceId', 'status', 'final'])) progress(line.status as RouteStartupStatus, line.final === true);
    }
    catch {}
    finally { this.progress.delete(token); signal?.removeEventListener('abort', cancel); }
    if (!started || signal?.aborted) { cancel(); return undefined; }
    return {
      play: async feeds => {
        let result: unknown;
        try { result = await this.bridge.play(token, feeds.map(({ feed, instanceId, service }) => ({ feed, instanceId, service }))); } catch { return undefined; }
        if (!record(result, ['ok', 'run']) || result.ok !== true || typeof result.run !== 'number') return undefined;
        const id = result.run;
        const run = new AppRouteRun(id, event => { void this.bridge.event(id, event).catch(() => {}); },
          () => {
            this.runs.delete(id); this.early.delete(id); this.ended.add(id);
            // Main releases the run's routes before it answers; until its
            // state is read again, Watch treats them as still stopping.
            this.unansweredStops++;
            void this.bridge.stop(id).catch(() => {}).then(() => this.readCurrent())
              .finally(() => { this.unansweredStops--; this.notify(); });
          });
        this.runs.set(id, run);
        for (const message of this.early.get(id) ?? []) run.receive(message.effects, message.feeds);
        this.early.delete(id);
        return run;
      },
      cancel,
    };
  }
}

let routes: DesktopAppRoutes | undefined;
export function desktopAppRoutes(): DesktopAppRoutes | undefined {
  if (routes) return routes;
  const bridge = (globalThis as { tachiaiDesktop?: { routes?: DesktopRouteBridge } }).tachiaiDesktop?.routes;
  if (!bridge || METHODS.some(name => typeof bridge[name] !== 'function')) return undefined;
  return routes = new DesktopAppRoutes(bridge);
}
