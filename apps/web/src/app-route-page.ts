import type { AppProvider, AppService } from './app-config';
import { AppRouteRun, type AppRouteAdmission, type AppRoutes, type AppRouteStartup } from './app-route-run';
import { ROUTE_SWITCH_TAG, routeDiagnosticFields, routeProgressFields } from './diagnostic-fields';
import { recordDiagnostic } from './diagnostics';
import { PER_INSTANCE, RouteEngineHost, RouteRuns, type RouteCore } from './route-engine-host';
import type { RouteEffect, RouteSettings, RouteStartupProgress, RouteStartupStatus, RunScope, ScopeOutcome } from '../../../build/core/web/tachiai_core_web.js';

type WebCore = typeof import('../../../build/core/web/tachiai_core_web.js');
type Core = RouteCore & Pick<WebCore, 'routePool' | 'routeStartupStatusFinal' | 'routeDisplayName' | 'routeConfigurationNames' | 'viewerRouteSwitchFields'> & { default(): Promise<unknown>;
  routeStartupStatus(progress: RouteStartupProgress): RouteStartupStatus };
let corePromise: Promise<Core> | undefined;
const loadCore = () => corePromise ??= (async () => {
  const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default();
  return core;
})();

// The shared route engine on this page, for the plain web build. A browser
// has only the System network: every saved route is a kind this build cannot
// run and is skipped like a missing profile (D4), so a walk selects the
// System network only where it is configured, and never falls back to it.
// There are no route transports: the System network's attempt is admitted as
// it is, and starting or stopping it needs nothing.
export class PageAppRoutes implements AppRoutes {
  private host?: RouteEngineHost;
  private runs?: RouteRuns;
  private core?: Core;
  private providers: AppProvider[] = [];
  private nextId = 1;
  private readonly waiters = new Map<number, (outcome: ScopeOutcome) => void>();
  private readonly progress = new Map<number, (status: RouteStartupStatus, final: boolean) => void>();
  private readonly scopeServices = new Map<number, AppService>();
  private readonly listeners = new Set<() => void>();
  // The page's saved routes' names, for route failures that name them.
  private names: (id: string) => string | undefined = () => undefined;

  private async engine(): Promise<{ host: RouteEngineHost; runs: RouteRuns }> {
    if (this.host && this.runs) return { host: this.host, runs: this.runs };
    const core = this.core = await loadCore();
    if (!this.host) {
      this.host = new RouteEngineHost(core, PER_INSTANCE, effect => this.effect(effect), () => this.runs?.settled());
      this.runs = new RouteRuns(() => this.host!, core, () => undefined,
        diagnostic => recordDiagnostic(ROUTE_SWITCH_TAG, routeDiagnosticFields(core, diagnostic)));
      this.host.post({ kind: 'settingsObserved', read: { kind: 'snapshot', settings: this.read() } });
    }
    return { host: this.host, runs: this.runs! };
  }

  // The System network's configuration (the shared core's
  // route_configuration_names), once the core has loaded.
  private system(): string { return this.core!.routeConfigurationNames().system; }

  // Each route's name is the shared core's (route_display_name).
  private read(): RouteSettings {
    const core = this.core!;
    return { instances: this.providers.map(provider => ({ instanceId: provider.id, service: provider.service,
      routes: provider.routes.map(route => route === 'system'
        ? { choice: { kind: 'systemNetwork' as const }, config: { kind: 'systemNetwork' as const }, runnable: true,
          name: core.routeDisplayName({ kind: 'systemNetwork' }, null) }
        : { choice: { kind: 'saved' as const, routeId: route }, config: { kind: 'key' as const, key: route }, runnable: false,
          name: core.routeDisplayName({ kind: 'saved', routeId: route }, this.names(route) ?? null) }) })) };
  }

  private effect(effect: RouteEffect): void {
    const host = this.host!;
    if (this.runs?.handle(effect)) return;
    switch (effect.kind) {
      case 'progress': {
        const status = this.core!.routeStartupStatus(effect.progress), service = this.scopeServices.get(effect.scope);
        if (service) recordDiagnostic('routeEngine', routeProgressFields(service, effect.progress));
        this.progress.get(effect.scope)?.(status, this.core!.routeStartupStatusFinal(status)); return;
      }
      case 'tryRoute': {
        // Only the System network is ever available here.
        const { scope, attempt } = effect;
        queueMicrotask(() => host.post({ kind: 'attemptResult', scope, attempt, read: { kind: 'unchanged' },
          outcome: effect.candidate.configuration === this.system() ? { kind: 'admitted' }
            : { kind: 'rejected', rejection: { reason: 'configurationUnavailable', transport: null } } }));
        return;
      }
      case 'scopeResult': { const resolve = this.waiters.get(effect.scope); this.waiters.delete(effect.scope); resolve?.(effect.outcome); return; }
      case 'startRoute': { const route = effect.route; queueMicrotask(() => host.post({ kind: 'routeStarted', route, ok: route === this.system() })); return; }
      case 'stopRoute': { const route = effect.route; queueMicrotask(() => host.post({ kind: 'routeStopped', route, confirmed: true })); return; }
      case 'awaitScopeCleanup': {
        const { switch: id, instanceId } = effect;
        queueMicrotask(() => host.post({ kind: 'scopeCleanupReady', switch: id, instanceId, admission: 'ready' })); return;
      }
      case 'readSettings': queueMicrotask(() => host.post({ kind: 'settingsObserved', read: { kind: 'snapshot', settings: this.read() } })); return;
      default: return;
    }
  }

  async settings(providers: readonly AppProvider[], names?: (id: string) => string | undefined): Promise<void> {
    this.providers = providers.map(provider => structuredClone(provider));
    if (names) this.names = names;
    if (this.host) this.host.post({ kind: 'settingsObserved', read: { kind: 'snapshot', settings: this.read() } });
    for (const listener of this.listeners) { try { listener(); } catch {} }
  }
  // A browser carries only a configured System network.
  configured(provider: AppProvider): boolean { return provider.routes.includes('system'); }
  current(): undefined { return undefined; }
  readonly runsSavedRoutes = false;
  async ready(): Promise<boolean> { return true; }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }

  // Pinned to the instance's System network (R4): any change to its routes
  // refuses it, and the next operation binds again.
  admission(instanceId: string, service: AppService): AppRouteAdmission {
    let binding: number | undefined, closed = false;
    const close = () => { if (binding !== undefined && this.host) this.host.post({ kind: 'bindingClosed', binding }); binding = undefined; };
    return {
      admit: async signal => {
        if (closed || signal?.aborted) return false;
        const { host } = await this.engine();
        if (binding === undefined) {
          const instance = host.engine.settings?.instances.find(entry => entry.instanceId === instanceId && entry.service === service);
          const candidate = instance && this.core!.routePool(instance).candidates.find(entry => entry.configuration === this.system());
          if (!candidate) return false;
          binding = this.nextId++;
          host.post({ kind: 'bindingOpened', binding, instanceId, service, expected: candidate.proof });
        }
        host.post({ kind: 'bindingChecked', binding, read: { kind: 'unchanged' }, remainActive: true });
        if (host.query({ kind: 'binding', binding }).kind === 'use' && !closed) return true;
        close();
        return false;
      },
      close: () => { closed = true; close(); },
    };
  }

  async startup(instances: readonly { instanceId: string; service: AppService }[], progress: (status: RouteStartupStatus, final: boolean) => void,
    signal?: AbortSignal): Promise<AppRouteStartup | undefined> {
    const { host, runs } = await this.engine();
    const scopes: RunScope[] = [];
    const close = () => { host.post(...scopes.map(({ scope }) => ({ kind: 'scopeClosed' as const, scope }))); };
    for (const { instanceId, service } of instances) {
      if (signal?.aborted) { close(); return undefined; }
      const scope = this.nextId++;
      scopes.push({ instanceId, scope });
      this.progress.set(scope, progress); this.scopeServices.set(scope, service);
      const outcome = new Promise<ScopeOutcome>(resolve => this.waiters.set(scope, resolve));
      host.post({ kind: 'scopeOpened', scope, instanceId, service, deadlineMs: null, skip: [] },
        { kind: 'scopeWalk', scope, mode: { kind: 'readOnly' }, read: { kind: 'unchanged' } });
      await outcome;
      this.progress.delete(scope); this.scopeServices.delete(scope);
    }
    if (signal?.aborted) { close(); return undefined; }
    let used = false;
    return {
      play: async feeds => {
        if (used) return undefined;
        used = true;
        const id = this.nextId++;
        const run = new AppRouteRun(id, event => runs.event(id, event), () => runs.stop(id));
        runs.start(id, feeds.map(({ feed, instanceId, service }) => ({ feed, instanceId, service })), scopes,
          { effects: effects => run.receive(effects), feeds: views => run.receive([], views) });
        close();
        return run;
      },
      cancel: () => { if (!used) { used = true; close(); } },
    };
  }
}
