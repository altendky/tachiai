import { createHmac, randomBytes } from 'node:crypto';
import type { ProxyConfig, Session } from 'electron';
import type { AppRouteKind } from '#shared/app-route-profile';
import { ROUTE_SWITCH_TAG, diagnosticFields, routeDiagnosticFields, routeProgressFields, type DiagnosticField, type DiagnosticTag, type RouteSwitchCore } from '#shared/diagnostic-fields';
import { PER_SERVICE, RouteEngineHost, RouteRuns, type RouteCore, type RunEvent, type RunSink } from '#shared/route-engine-host';
import type {
  ConfiguredRoute, FailureRoute, InstanceRoutes, RouteChoice, RouteConfigurationNames, RouteDispatchLimits, RouteTransportLimits, RouteSidecarRecord, RouteEffect, RouteFeedSlot, RouteFeedTransport, RoutePool, RouteSettings,
  CleanupRecoveryPolicy, PlaybackLimits, RouteAnswer, RouteEngineState, RouteEvent, RouteQuery, RouteStartupLimits, RouteStartupProgress, RouteStartupStatus, RouteTransportEvidence, RunScope, ScopeOutcome,
} from '../../../build/core/node/tachiai_core_web.js';
import type { RouteResult, SavedRoute } from './route-store.js';
import { RouteProcess, freshCredentials, routeKinds, type ProxyCredentials } from './route-process.js';
import { probeRoute, ROUTE_CANCELLED, ROUTE_REFUSED } from './route-probe.js';
import { ROUTE_PROVIDERS, routeAllowedHosts, routeProviderHosts, routeProviderOf, type RouteHostCore, type RouteHosts, type RouteProvider } from './policy.js';

// The dispatcher's restarts, an attempt's longest wait for its route's
// tunnel, how long a request failure stays the provider's latest transport
// evidence, and a page read's wait for its network error among those kept:
// the shared core's (route_dispatch_limits).

// The part of an Electron session the manager drives.
export type ProxySession = Pick<Session, 'setProxy' | 'closeAllConnections'>;

// A proxy install that outlasted its bound.
const INSTALL_TIMED_OUT = Symbol('install timed out');
function installed(work: Promise<void>, limitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(INSTALL_TIMED_OUT), limitMs); })])
    .finally(() => clearTimeout(timer));
}

// What the manager needs from the shared core's Node build (core.ts).
export interface RouteManagerCore extends RouteCore, RouteHostCore, RouteSwitchCore {
  routePool(instance: InstanceRoutes): RoutePool;
  routeStartupStatus(progress: RouteStartupProgress): RouteStartupStatus;
  chromiumTransportEvidence(error: string): RouteTransportEvidence | null;
  cleanupRecoveryPolicy(): CleanupRecoveryPolicy;
  playbackLimits(): PlaybackLimits;
  routeStartupLimits(): RouteStartupLimits;
  routeDispatchLimits(): RouteDispatchLimits;
  routeTransportLimits(): RouteTransportLimits;
  routeCredentialValid(value: string): boolean;
  routeStartupStatusFinal(status: RouteStartupStatus): boolean;
  routeDisplayName(choice: RouteChoice, savedName: string | null): string;
  routeSidecarRecord(line: string): RouteSidecarRecord | null;
  routeConfigurationNames(): RouteConfigurationNames;
}

// One provider instance's configured routes as the page reports them, in
// order: 'system' or a saved route's id.
export interface RouteInstance { id: string; service: RouteProvider; routes: string[] }

export interface ProxyLogin { isProxy: boolean; scheme: string; host: string; port: number; realm: string }
// nativeSidecar is the build with OpenVPN and OpenConnect, where this OS has
// one (#862); it may be absent.
export interface RoutePaths { dispatcher(): string | undefined; sidecar(): string | undefined; nativeSidecar?(): string | undefined }

// One saved route's transport: its sidecar, keyed by the route's
// configuration key, held by the engine (StartRoute until StopRoute) and by
// the walks' attempts.
interface Transport {
  key: string; kind: AppRouteKind; configuration: string;
  // The model's transport values for the sidecar; null where it refuses them.
  values: string | null;
  state: 'starting' | 'ready' | 'failed'; process?: RouteProcess; credentials?: ProxyCredentials;
  held: boolean; attempts: number; started: Promise<boolean>;
  // A playback run held it (StartRoute); its stop holds Watch back.
  playback?: boolean;
}
// A walk: a window's Watch startup, or main's own walk for a provider whose
// traffic has no route yet (accounts, catalogs and the ABEMA runtime).
interface Walk {
  owner: string; service: RouteProvider; scopes: RunScope[]; waiters: Map<number, (outcome: ScopeOutcome) => void>;
  progress?: (status: RouteStartupStatus, final: boolean) => void; cancelled: boolean; background: boolean;
}
type Entry = { state: 'direct' } | { state: 'ready'; port: number; credentials: ProxyCredentials } | { state: 'starting' | 'failed' };

// What the dispatcher does with a provider: direct, refused, or which route port.
const carried = (entry: Entry) => entry.state === 'ready' ? `ready:${entry.port}` : entry.state;
const basic = (credentials: ProxyCredentials) => `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;

// Routes provider traffic with the shared core's route engine, as Android
// does (docs/src/project/core-route-ownership.md): a provider's configured
// routes are tried in order (the startup walk), a playing provider keeps its
// route until automatic route recovery or a settings change moves it, and
// nothing ever falls back to the System network unless it is configured.
//
// The desktop carries one route per provider for the whole app (UX-014): the
// engine runs with per-service routing, and its answer for each provider
// decides what carries that provider's hosts. The app session's only proxy is
// one route-dispatcher process. Its table sends each routed provider's hosts
// to its route's route-sidecar, or refuses them while that route is unknown,
// starting or failed; everything else goes direct, as do the hosts of a
// provider on the System network. Main also cancels a routed provider's
// requests that are not ready. Without a dispatcher, providers on the System
// network and other hosts still work, and every other provider is refused.
//
// Every engine step runs in this process, one at a time; route processes
// start and stop on the manager's serial queue, and their completions return
// to the engine as events.
export class RouteManager {
  private readonly host: RouteEngineHost;
  private readonly runs: RouteRuns;
  private readonly secret = randomBytes(32);
  // The page's provider instances, and what the store held for them.
  private instances?: RouteInstance[];
  private readonly saved = new Map<string, SavedRoute & { key: string }>();
  private readonly names = new Map<string, string>();
  private readonly transports = new Map<string, Transport>();
  private readonly walks = new Set<Walk>();
  // A window's finished startup, waiting for its playback run.
  private readonly startups = new Map<string, { walks: Walk[]; scopes: RunScope[] }>();
  private readonly attempts = new Map<number, AbortController>();
  private readonly runOwners = new Map<number, string>();
  private readonly bindingOwners = new Map<number, string>();
  private readonly evidence = new Map<RouteProvider, { evidence: RouteTransportEvidence; at: number }>();
  // Each provider's recent request failures with transport evidence, by wall
  // clock, for a page's failed read, and the reads waiting for one.
  private readonly failures: Record<RouteProvider, { evidence: RouteTransportEvidence; at: number }[]> = { abema: [], twitch: [] };
  private readonly failureWaiters = new Set<() => void>();
  // Each provider's latest walk status line, the instance it walked and its
  // place in the sequence of every walk's progress.
  private readonly walked: Partial<Record<RouteProvider, { instanceId: string; status: RouteStartupStatus; progress: number }>> = {};
  private walkProgress = 0;
  private nextId = 1;
  // Each provider's route and route lists, and how often they have changed,
  // so an ABEMA sign-in can tell that its route moved or its instances'
  // routes changed, even when the same route returns.
  private identities: Record<RouteProvider, string> = { abema: '', twitch: '' };
  private generations: Record<RouteProvider, number> = { abema: 0, twitch: 0 };
  // What the dispatcher's last acknowledged table did with each provider.
  private pushed: Record<RouteProvider, string> = { abema: 'starting', twitch: 'starting' };
  private tableQueued = false;
  // The queued table's push: each engine step queues one, behind the step's
  // own work on the serial queue.
  private tabled: Promise<void> = Promise.resolve();
  // Set only once the session's proxy is this process, with its table.
  private dispatcher?: RouteProcess;
  private dispatcherCredentials?: ProxyCredentials;
  private proxied = false;
  private revision = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private restarts = 0;
  private readonly limits: RouteDispatchLimits;
  // The route processes' own limits and the waits on them (route_transport_limits).
  private readonly transportLimits: RouteTransportLimits;
  // The System network's and a missing saved route's configurations (the
  // shared core's route_configuration_names).
  private readonly configurations: RouteConfigurationNames;
  // A route process's stdout line, by the shared core's rule.
  private readonly sidecarRecord = (line: string) => this.core.routeSidecarRecord(line);
  private closing = false;
  // Playback routes whose sidecar stop is still running. Watch waits for
  // them, as Android's picker does while a previous route is stopping.
  private stopping = 0;
  // A playback route's stop that did not finish within the core's cleanup
  // timeout (Android's ROUTE_CLEANUP_UNCONFIRMED): playback stays blocked
  // until the app restarts, even if that stop finishes later.
  private cleanupUnconfirmed = false;
  // Every sidecar still stopping, and each configuration's latest stop: a
  // new sidecar for the same configuration (the same tunnel identity)
  // starts only once the old one has exited.
  private readonly stoppingTransports = new Set<Transport>();
  private readonly stops = new Map<string, Promise<void>>();
  // The app session's current proxy, which attached sessions share.
  private proxy: ProxyConfig = { mode: 'system' };
  // Other sessions that must use the app session's route, such as ABEMA's
  // sign-in window (#882), each with what to do if it cannot follow it.
  private readonly attached = new Map<ProxySession, () => void>();
  // The kinds the sidecar build reports. OpenVPN and OpenConnect need native
  // builds per desktop OS, so a build may not offer them.
  private offered: readonly AppRouteKind[] = [];
  // Kinds only the native build runs; the pure-Go build runs the rest.
  private native: readonly AppRouteKind[] = [];
  constructor(private readonly target: ProxySession, private readonly paths: RoutePaths,
    private readonly inventory: () => Promise<RouteResult<SavedRoute[]>>, private readonly core: RouteManagerCore,
    private readonly hosts: RouteHosts = routeProviderHosts(core), private readonly bypass = '',
    // The diagnostics file (diagnostic-log.ts): route walks, attempts,
    // switches and route processes, by ordinal and kind, never by name.
    private readonly diagnostic: (tag: DiagnosticTag, fields: DiagnosticField[]) => void = () => {}) {
    this.limits = core.routeDispatchLimits();
    this.transportLimits = core.routeTransportLimits();
    this.configurations = core.routeConfigurationNames();
    this.host = new RouteEngineHost(core, PER_SERVICE, effect => this.effect(effect), () => this.drained());
    this.runs = new RouteRuns(() => this.host, core, service => this.latestEvidence(service),
      diagnostic => this.log(routeDiagnosticFields(core, diagnostic), ROUTE_SWITCH_TAG));
  }

  // The shared module's declarations name the core's types by a path that
  // only resolves from the web sources.
  private get engine(): RouteEngineState { return this.host.engine as RouteEngineState; }
  private query(query: RouteQuery): RouteAnswer { return this.host.query(query) as RouteAnswer; }
  // route_for(Service), asked on every request by blocks(): answered once
  // per engine state.
  private answered?: { state: RouteEngineState; answers: Partial<Record<RouteProvider, RouteAnswer>>; configured: Partial<Record<RouteProvider, Set<string>>> };
  private serviceAnswer(service: RouteProvider): RouteAnswer {
    return this.answers().answers[service] ??= this.query({ kind: 'service', service });
  }
  private answers() {
    const state = this.engine;
    if (this.answered?.state !== state) this.answered = { state, answers: {}, configured: {} };
    return this.answered;
  }
  // The configurations the provider's instances configure now.
  private configured(service: RouteProvider): Set<string> {
    return this.answers().configured[service] ??= new Set((this.engine.settings?.instances ?? []).filter(instance => instance.service === service)
      .flatMap(instance => instance.routes.map(route => route.choice.kind === 'systemNetwork' ? this.configurations.system : route.config.kind === 'key' ? route.config.key : this.configurations.missing)));
  }
  private post(...events: RouteEvent[]): void { this.host.post(...events); }

  private changed() { for (const listener of [...this.listeners]) { try { listener(); } catch {} } }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  // Before any page loads: the dispatcher, refusing every provider until the
  // page reports its routes.
  async open(): Promise<void> {
    const [pure, native] = await Promise.all([routeKinds(this.paths.sidecar(), this.transportLimits), routeKinds(this.paths.nativeSidecar?.(), this.transportLimits)]);
    this.native = native.filter(kind => !pure.includes(kind));
    this.offered = [...pure, ...this.native];
    await this.serial(() => this.startDispatcher());
  }

  // The kinds of saved route this app can run.
  get kinds(): readonly AppRouteKind[] { return this.offered; }

  // ---- Settings

  // The page's provider instances and their ordered routes. Resolves once
  // the dispatcher has the table for them.
  settings(instances: readonly RouteInstance[]): Promise<void> {
    return this.serial(async () => {
      if (this.closing) return;
      this.instances = instances.map(instance => ({ id: instance.id, service: instance.service, routes: [...instance.routes] }));
      await this.observe();
    }).then(() => this.tabled);
  }

  // Saved routes changed: the same instances, with the store's routes now.
  // Like settings(), resolves once the dispatcher has the table for them, so
  // a deleted route carries nothing from then on.
  refresh(): Promise<void> { return this.serial(() => this.observe()).then(() => this.tabled); }

  // The engine's settings: each instance's routes with an opaque key for each
  // saved route's configuration, derived here as Android derives it, and
  // whether this build runs its kind (UX-016, D4).
  private async read(): Promise<RouteSettings | undefined> {
    if (!this.instances) return undefined;
    const inventory = await this.inventory();
    if (!inventory.ok) return undefined;
    this.saved.clear();
    for (const entry of inventory.value) {
      // Equal for equal configurations within this run of the app; never the
      // configuration itself.
      const key = createHmac('sha256', this.secret).update(`${entry.kind}\n${entry.configuration}`).digest('hex');
      this.saved.set(entry.id, { ...entry, key }); this.names.set(entry.id, entry.name);
    }
    return { instances: this.instances.map(instance => ({ instanceId: instance.id, service: instance.service,
      routes: instance.routes.map((route): ConfiguredRoute => {
        // Each route's name is the shared core's (route_display_name).
        if (route === 'system') return { choice: { kind: 'systemNetwork' }, config: { kind: 'systemNetwork' }, runnable: true,
          name: this.core.routeDisplayName({ kind: 'systemNetwork' }, null) };
        const entry = this.saved.get(route);
        return { choice: { kind: 'saved', routeId: route }, config: entry ? { kind: 'key', key: entry.key } : { kind: 'missing' },
          runnable: !entry || this.offered.includes(entry.kind), name: this.core.routeDisplayName({ kind: 'saved', routeId: route }, entry?.name ?? this.names.get(route) ?? null) };
      }) })) };
  }

  private async observe(): Promise<void> {
    if (!this.instances || this.closing) return;
    const settings = await this.read();
    this.post({ kind: 'settingsObserved', read: settings ? { kind: 'snapshot', settings } : { kind: 'failed' } });
    this.ensureAll();
  }

  private log(fields: DiagnosticField[], tag: DiagnosticTag = 'routeEngine'): void { try { this.diagnostic(tag, fields); } catch {} }

  // ---- Engine effects

  private effect(effect: RouteEffect): void {
    if (this.runs.handle(effect)) return;
    switch (effect.kind) {
      case 'progress': {
        const walk = this.walkOf(effect.scope), instanceId = walk?.scopes.find(entry => entry.scope === effect.scope)?.instanceId;
        if (!walk || walk.cancelled || !instanceId) return;
        const status = this.core.routeStartupStatus(effect.progress);
        this.log(routeProgressFields(walk.service, effect.progress));
        walk.progress?.(status, this.core.routeStartupStatusFinal(status));
        this.walked[walk.service] = { instanceId, status, progress: ++this.walkProgress };
        this.changed();
        return;
      }
      case 'tryRoute': this.attempt(effect.scope, effect.attempt, effect.instanceId, effect.candidate.configuration, effect.deadlineMs); return;
      case 'cancelAttempts': this.attempts.get(effect.scope)?.abort(); return;
      case 'scopeResult': {
        const walk = this.walkOf(effect.scope), resolve = walk?.waiters.get(effect.scope);
        walk?.waiters.delete(effect.scope); resolve?.(effect.outcome);
        return;
      }
      case 'startRoute': this.startRoute(effect.route); return;
      case 'stopRoute': this.stopRoute(effect.route); return;
      case 'awaitScopeCleanup': {
        // A desktop attempt holds nothing once it has answered.
        const { switch: id, instanceId } = effect;
        queueMicrotask(() => this.post({ kind: 'scopeCleanupReady', switch: id, instanceId, admission: 'ready' }));
        return;
      }
      case 'readSettings':
        void this.serial(async () => {
          const settings = await this.read();
          this.post({ kind: 'settingsObserved', read: settings ? { kind: 'snapshot', settings } : { kind: 'failed' } });
        });
        return;
      // retireScopes: a run's startup scopes close when it starts.
      default: return;
    }
  }

  private walkOf(scope: number): Walk | undefined {
    for (const walk of this.walks) if (walk.scopes.some(entry => entry.scope === scope)) return walk;
    return undefined;
  }

  private serviceOf(instanceId: string): RouteProvider | undefined {
    return this.instances?.find(instance => instance.id === instanceId)?.service;
  }

  // R2's provider attempt. System network is admitted as it is. A saved
  // route is started and asked for a tunnel to one of the provider's hosts
  // (route-probe.ts).
  private attempt(scope: number, attempt: number, instanceId: string, configuration: string, deadlineMs: number | null): void {
    const reply = (evidence: RouteTransportEvidence | undefined, reason: 'transport' | 'configurationUnavailable' = 'transport') => {
      const admitted = evidence === undefined && reason === 'transport';
      this.log(diagnosticFields([['provider', this.serviceOf(instanceId)], ['event', 'ATTEMPT'], ['attempt', attempt],
        ['outcome', admitted ? 'ADMITTED' : 'REJECTED'], ['reason', admitted ? undefined : reason], ['failure', evidence?.failure], ['phase', evidence?.phase]]));
      this.post({ kind: 'attemptResult', scope, attempt, read: { kind: 'unchanged' },
        outcome: admitted ? { kind: 'admitted' } : { kind: 'rejected', rejection: { reason, transport: evidence ?? null } } });
    };
    if (configuration === this.configurations.system) { queueMicrotask(() => reply(undefined)); return; }
    const service = this.serviceOf(instanceId), transport = this.transport(configuration);
    if (!service) { queueMicrotask(() => reply(undefined, 'configurationUnavailable')); return; }
    if (!transport) { queueMicrotask(() => reply(ROUTE_REFUSED)); return; }
    const controller = new AbortController();
    this.attempts.get(scope)?.abort(); this.attempts.set(scope, controller);
    transport.attempts++;
    void (async () => {
      let evidence: RouteTransportEvidence | undefined;
      try {
        const started = await transport.started;
        const probeMs = this.limits.probeMs, limit = Math.min(probeMs, deadlineMs === null ? probeMs : deadlineMs - this.host.now());
        evidence = controller.signal.aborted ? ROUTE_CANCELLED : !started || !transport.process?.port || !transport.credentials ? ROUTE_REFUSED
          : await probeRoute(transport.process.port, basic(transport.credentials), `${this.hosts[service][0]}:443`, limit, controller.signal);
      } catch { evidence = ROUTE_REFUSED; }
      finally { transport.attempts--; if (this.attempts.get(scope) === controller) this.attempts.delete(scope); }
      reply(evidence);
      this.releaseTransport(transport);
    })();
  }

  // ---- Transports

  // A saved route's transport, started unless it is running.
  private transport(key: string): Transport | undefined {
    const current = this.transports.get(key);
    if (current && current.state !== 'failed') return current;
    const entry = [...this.saved.values()].find(value => value.key === key);
    if (!entry || !this.offered.includes(entry.kind) || this.closing) return undefined;
    const transport: Transport = { key, kind: entry.kind, configuration: entry.configuration, values: entry.transport, state: 'starting',
      // Attempts still running count against the failed transport they used;
      // a playback route stays playback's when its failed sidecar is replaced.
      held: current?.held ?? false, playback: current?.playback, attempts: 0, started: Promise.resolve(false) };
    this.transports.set(key, transport);
    const previous = this.stops.get(key) ?? Promise.resolve();
    transport.started = previous.then(() => this.serial(() => this.launch(transport)));
    this.queueTable();
    return transport;
  }

  private async launch(transport: Transport): Promise<boolean> {
    if (this.transports.get(transport.key) !== transport || this.closing) { transport.state = 'failed'; return false; }
    const credentials = freshCredentials(value => this.core.routeCredentialValid(value));
    let process: RouteProcess | undefined;
    const path = this.native.includes(transport.kind) ? this.paths.nativeSidecar?.() : this.paths.sidecar();
    // One saved route may carry both providers: its sidecar admits both
    // providers' hosts, and the dispatcher sends it only the hosts of the
    // providers it carries. The sidecar reads only the model's values; a
    // route the model will not run fails as the sidecar's refusal did.
    const values = transport.values === null ? undefined : JSON.parse(transport.values) as object;
    process = values && await RouteProcess.start(path, { kind: transport.kind, transport: values, ...credentials,
      allowedHosts: ROUTE_PROVIDERS.map(provider => routeAllowedHosts(provider, this.hosts)).join(',') }, this.transportLimits, () => this.sidecarEnded(transport, process),
      this.sidecarRecord);
    if (!process || process.exited || this.closing || this.transports.get(transport.key) !== transport) {
      this.log(diagnosticFields([['process', 'SIDECAR'], ['kind', transport.kind], ['event', process ? 'STOPPED' : 'START_FAILED']]));
      await process?.stop(); transport.state = 'failed'; this.queueTable(); return false;
    }
    this.log(diagnosticFields([['process', 'SIDECAR'], ['kind', transport.kind], ['event', 'STARTED']]));
    transport.process = process; transport.credentials = credentials; transport.state = 'ready';
    this.queueTable();
    return true;
  }

  // A sidecar that exits fails its route closed: its providers' traffic is
  // refused, and playback on it recovers through the engine.
  private sidecarEnded(transport: Transport, process: RouteProcess | undefined) {
    if (!process || transport.process !== process || transport.state !== 'ready') return;
    this.log(diagnosticFields([['process', 'SIDECAR'], ['kind', transport.kind], ['event', 'EXITED']]));
    transport.state = 'failed'; transport.credentials = undefined;
    this.queueTable(); this.changed();
  }

  private releaseTransport(transport: Transport): void {
    if (transport.held || transport.attempts > 0 || this.transports.get(transport.key) !== transport) return;
    this.transports.delete(transport.key);
    this.queueTable();
    void this.stopTransport(transport);
  }

  // Stops a released transport's sidecar once the table that no longer
  // names it is pushed, beside the serial queue, so other routes' starts do
  // not wait for it. Until a playback route's sidecar has exited,
  // routesStopping() holds Watch back; a route only walks or reads used
  // does not, as on Android. True once it has exited; false once a playback
  // route's stop outlasts the core's cleanup timeout or fails, which leaves
  // route cleanup unconfirmed.
  private stopTransport(transport: Transport): Promise<boolean> {
    const playback = transport.playback === true, tabled = this.tabled;
    if (playback) { this.stopping++; this.changed(); }
    this.stoppingTransports.add(transport);
    let timer: ReturnType<typeof setTimeout> | undefined, late: (confirmed: boolean) => void = () => {};
    const unconfirmed = () => {
      if (playback && !this.cleanupUnconfirmed) { this.cleanupUnconfirmed = true; this.changed(); }
      return false;
    };
    const exited: Promise<void> = (async () => {
      await tabled.catch(() => {});
      await transport.started.catch(() => false);
      const process = transport.process;
      // The cleanup timeout runs from the stop itself, as Android's runs from
      // the viewer's end: waiting for the table or for this sidecar's own
      // start does not count against it.
      if (playback && process) timer = setTimeout(() => late(unconfirmed()), this.core.cleanupRecoveryPolicy().timeoutMs);
      await process?.stop();
    })().finally(() => {
      clearTimeout(timer);
      this.stoppingTransports.delete(transport);
      if (this.stops.get(transport.key) === settled) this.stops.delete(transport.key);
      if (playback) { this.stopping--; this.changed(); }
    });
    const settled = exited.then(() => {}, () => {});
    this.stops.set(transport.key, settled);
    const stopped = exited.then(() => true, unconfirmed);
    if (!playback) return stopped;
    return Promise.race([stopped, new Promise<boolean>(resolve => { late = resolve; })]);
  }


  private startRoute(route: string): void {
    const ok = (value: boolean) => queueMicrotask(() => this.post({ kind: 'routeStarted', route, ok: value }));
    if (route === this.configurations.system) { ok(true); return; }
    const transport = this.transport(route);
    if (!transport) { ok(false); return; }
    transport.held = true; transport.playback = true;
    void transport.started.then(ok, () => ok(false));
  }

  private stopRoute(route: string): void {
    const stopped = (confirmed = true) => queueMicrotask(() => this.post({ kind: 'routeStopped', route, confirmed }));
    const transport = this.transports.get(route);
    if (route === this.configurations.system || !transport) { stopped(); return; }
    transport.held = false;
    if (transport.attempts > 0) { stopped(); return; }
    this.transports.delete(route);
    this.queueTable();
    void this.stopTransport(transport).then(stopped);
  }

  // ---- The dispatcher's table

  // What carries a provider's traffic now: the engine's route for it, and
  // the state of that route's sidecar.
  private entry(provider: RouteProvider): Entry {
    if (this.closing) return { state: 'failed' };
    const answer = this.serviceAnswer(provider);
    if (answer.kind === 'wait') return { state: 'starting' };
    if (answer.kind !== 'use') return { state: 'failed' };
    // A playing selection outlives its route's removal until its switch moves
    // it; meanwhile a route no instance configures carries nothing.
    if (!this.configured(provider).has(answer.candidate.configuration)) return { state: 'failed' };
    if (answer.candidate.configuration === this.configurations.system) return { state: 'direct' };
    const transport = this.transports.get(answer.candidate.configuration);
    if (transport?.state === 'ready' && transport.process?.port && transport.credentials)
      return { state: 'ready', port: transport.process.port, credentials: transport.credentials };
    return { state: transport?.state === 'starting' ? 'starting' : 'failed' };
  }

  private table(): object[] {
    return ROUTE_PROVIDERS.flatMap((provider): object[] => {
      const entry = this.entry(provider), hosts = routeAllowedHosts(provider, this.hosts);
      return entry.state === 'direct' ? [] : entry.state === 'ready'
        ? [{ hosts, state: 'ready', port: entry.port, username: entry.credentials.username, password: entry.credentials.password }]
        : [{ hosts, state: entry.state }];
    });
  }

  private queueTable(): void {
    if (this.tableQueued || this.closing) return;
    this.tableQueued = true;
    this.tabled = this.serial(async () => {
      this.tableQueued = false;
      if (this.closing) return;
      if (!this.dispatcher) await this.startDispatcher(); else await this.pushTable();
      this.changed();
    });
  }

  // After each engine step: the runs' effects, the providers' identities,
  // the table and anyone waiting for a route.
  private drained(): void {
    this.runs.settled();
    for (const provider of ROUTE_PROVIDERS) {
      const answer = this.serviceAnswer(provider);
      const pools = (this.engine.settings?.instances ?? []).filter(instance => instance.service === provider)
        .map(instance => [instance.instanceId, instance.routes.map(route => [route.choice, route.config])]);
      const identity = JSON.stringify([answer.kind === 'use' ? answer.candidate.configuration : answer.kind, pools]);
      if (identity !== this.identities[provider]) { this.identities[provider] = identity; this.generations[provider]++; }
    }
    this.queueTable();
    this.changed();
  }

  private async startDispatcher(): Promise<boolean> {
    if (this.closing || this.dispatcher) return !!this.dispatcher;
    const credentials = freshCredentials(value => this.core.routeCredentialValid(value));
    let started: RouteProcess | undefined;
    started = await RouteProcess.start(this.paths.dispatcher(), credentials, this.transportLimits, () => this.dispatcherEnded(started), this.sidecarRecord);
    const dispatcherEvent = (event: string) => this.log(diagnosticFields([['process', 'DISPATCHER'], ['event', event]]));
    if (!started || this.closing || !await this.pushTable(started)) {
      dispatcherEvent(started ? 'TABLE_FAILED' : 'START_FAILED'); await started?.stop(); await this.unproxied(); return false;
    }
    // The session's proxy is installed within the core's route install
    // bound, as Android's WebView proxy override (#1498). One that outlasts
    // it is put back to the system network behind it.
    try {
      await installed(this.target.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${started.port}`, proxyBypassRules: this.bypass }),
        this.core.playbackLimits().routeInstallMs);
      await this.target.closeAllConnections();
    } catch (error) {
      dispatcherEvent('PROXY_FAILED'); await started.stop();
      if (error === INSTALL_TIMED_OUT) await this.target.setProxy({ mode: 'system' }).catch(() => {});
      await this.unproxied(); return false;
    }
    this.proxy = { mode: 'fixed_servers', proxyRules: `127.0.0.1:${started.port}`, proxyBypassRules: this.bypass };
    await this.followProxy();
    if (started.exited) return false;
    this.dispatcher = started; this.dispatcherCredentials = credentials; this.proxied = true;
    dispatcherEvent('STARTED');
    this.changed();
    return true;
  }

  // Without a dispatcher the session goes back to the system network, and
  // blocks() refuses every provider that is not on it.
  private async unproxied(): Promise<void> {
    if (!this.proxied) return;
    this.proxied = false;
    this.proxy = { mode: 'system' };
    try { await this.target.setProxy({ mode: 'system' }); await this.target.closeAllConnections(); } catch {}
    await this.followProxy();
  }

  // Attached sessions take the app session's proxy and drop their
  // connections. One that cannot is detached and told, so it stops.
  private async followProxy(only?: ProxySession): Promise<void> {
    for (const [session, lost] of only ? [[only, this.attached.get(only)!] as const] : [...this.attached]) {
      try { await session.setProxy(this.proxy); await session.closeAllConnections(); }
      catch { this.attached.delete(session); try { lost(); } catch {} }
    }
  }

  private closeAttached(): Promise<unknown> {
    return Promise.all([...this.attached.keys()].map(session => session.closeAllConnections().catch(() => {})));
  }

  // Another session that must use the same route as the app session: its
  // proxy follows the app session's from now on, and its connections close
  // whenever the app session's do. Resolves once its proxy is applied.
  // `lost` runs if it ever cannot be kept in step; it is then detached.
  attach(session: ProxySession, lost: () => void): Promise<boolean> {
    return this.serial(async () => {
      if (this.closing) return false;
      this.attached.set(session, lost);
      await this.followProxy(session);
      return this.attached.has(session);
    });
  }

  // A dispatcher that dies is replaced; until then the session still points
  // at its closed port, so nothing goes anywhere.
  private dispatcherEnded(process: RouteProcess | undefined) {
    if (!process || this.dispatcher !== process) return;
    this.log(diagnosticFields([['process', 'DISPATCHER'], ['event', 'EXITED'], ['count', this.restarts]]));
    this.dispatcher = undefined; this.dispatcherCredentials = undefined;
    this.changed();
    void this.serial(async () => {
      if (this.closing) return;
      if (++this.restarts > this.limits.dispatcherRestarts || !await this.startDispatcher()) await this.unproxied();
    });
  }

  // Sends the table and, once it is acknowledged, closes the session's
  // connections, so none opened under the previous table is reused. The
  // acknowledgement is the route's install, within the core's bound as
  // Android's WebView proxy override (#1498).
  private async pushTable(target = this.dispatcher): Promise<boolean> {
    if (!target) return false;
    const states = Object.fromEntries(ROUTE_PROVIDERS.map(provider => [provider, carried(this.entry(provider))])) as Record<RouteProvider, string>;
    const routes = this.table(), revision = ++this.revision;
    if (await target.apply(revision, { revision, routes }, this.core.playbackLimits().routeInstallMs)) {
      const moved = ROUTE_PROVIDERS.some(provider => this.pushed[provider] !== states[provider]) || JSON.stringify(routes) !== this.lastTable;
      this.pushed = states; this.lastTable = JSON.stringify(routes);
      if (target === this.dispatcher && moved) { await this.target.closeAllConnections().catch(() => {}); await this.closeAttached(); }
      return true;
    }
    // A dispatcher that cannot take its table is not trusted with traffic.
    if (this.dispatcher === target) { this.dispatcher = undefined; this.dispatcherCredentials = undefined; this.changed(); }
    void target.stop();
    return false;
  }
  private lastTable?: string;

  // ---- Walks

  // A provider with configured routes but no route yet walks them, so its
  // accounts, catalogs and runtime files have a route; so does one whose
  // route's process died while no playback holds it.
  private ensure(service: RouteProvider): void {
    if (this.closing || !this.instances || [...this.walks].some(walk => walk.service === service && walk.waiters.size > 0)) return;
    const first = this.instances.find(instance => instance.service === service && instance.routes.length > 0);
    if (!first) return;
    const answer = this.query({ kind: 'service', service });
    if (answer.kind === 'refuse') return;
    if (answer.kind === 'use') {
      const configuration = answer.candidate.configuration, transport = this.transports.get(configuration);
      if (configuration === this.configurations.system || transport && transport.state !== 'failed' || this.held(service)) return;
    }
    const walk: Walk = { owner: '', service, scopes: [], waiters: new Map(), cancelled: false, background: true };
    void this.walk(walk, first.id).then(() => this.closeWalk(walk));
  }

  private ensureAll() { for (const service of ROUTE_PROVIDERS) this.ensure(service); }

  // Whether a playback run holds the provider's route.
  private held(service: RouteProvider): boolean {
    const engine = this.engine, selection = engine.selections.find(entry => entry.service === service);
    return !!selection && engine.runs.some(run => !run.released && run.owners.some(owner =>
      owner.pool.service === service && owner.candidate.configuration === selection.candidate.configuration));
  }

  private walk(walk: Walk, instanceId: string, skip: string[] = []): Promise<ScopeOutcome | undefined> {
    if (walk.cancelled || this.closing) return Promise.resolve(undefined);
    this.walks.add(walk);
    const scope = this.nextId++;
    walk.scopes.push({ instanceId, scope });
    const outcome = new Promise<ScopeOutcome>(resolve => walk.waiters.set(scope, resolve));
    this.post({ kind: 'scopeOpened', scope, instanceId, service: walk.service, deadlineMs: null, skip },
      { kind: 'scopeWalk', scope, mode: { kind: 'readOnly' }, read: { kind: 'unchanged' } });
    return outcome;
  }

  private closeWalk(walk: Walk): void {
    if (!this.walks.delete(walk) && walk.cancelled) return;
    walk.cancelled = true;
    this.post(...walk.scopes.map(({ scope }) => ({ kind: 'scopeClosed' as const, scope })));
    for (const resolve of walk.waiters.values()) resolve({ kind: 'failed', rejection: { reason: 'cancelled', transport: null }, exhausted: false, route: null });
    walk.waiters.clear();
    this.changed();
  }

  // Watch's startup (R2): each selected instance's routes are walked in
  // order, one instance at a time, with each status line for the picker. A
  // provider that a playing viewer holds keeps its route (D5). Resolves to
  // the startup's scopes, kept for its run under `key`, or undefined once
  // cancelled.
  async startup(key: string, instances: readonly { instanceId: string; service: RouteProvider }[],
    progress: (instanceId: string, status: RouteStartupStatus, final: boolean) => void, signal: AbortSignal): Promise<RunScope[] | undefined> {
    await this.serial(async () => {});
    if (this.closing || signal.aborted || this.startups.has(key)) return undefined;
    const walks: Walk[] = [], scopes: RunScope[] = [];
    const cancel = () => { for (const walk of walks) this.closeWalk(walk); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (const { instanceId, service } of instances) {
        // This walk supersedes main's own walk for the provider.
        for (const other of [...this.walks]) if (other.background && other.service === service) this.closeWalk(other);
        const walk: Walk = { owner: key, service, scopes: [], waiters: new Map(), cancelled: false, background: false,
          progress: (status, final) => progress(instanceId, status, final) };
        walks.push(walk);
        const outcome = await this.walk(walk, instanceId);
        if (!outcome || signal.aborted || walk.cancelled) return undefined;
        scopes.push(...walk.scopes);
      }
      this.startups.set(key, { walks, scopes });
      return scopes;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (this.startups.get(key)?.walks !== walks) cancel();
    }
  }

  // ---- Playback

  // A window's playback run, from its startup's scopes. Its effects and its
  // feeds' route lines go to `sink`. Returns the run, or undefined.
  play(owner: string, startup: string, feeds: RouteFeedSlot[], sink: (run: number) => RunSink): number | undefined {
    const started = this.startups.get(startup);
    this.startups.delete(startup);
    if (this.closing || !started || !startup.startsWith(owner)) { for (const walk of started?.walks ?? []) this.closeWalk(walk); return undefined; }
    const run = this.nextId++;
    this.runOwners.set(run, owner);
    this.runs.start(run, feeds, started.scopes, sink(run));
    // The run now owns its routes; its startup scopes have served.
    for (const walk of started.walks) this.closeWalk(walk);
    return run;
  }

  event(owner: string, run: number, event: RunEvent): boolean {
    if (this.runOwners.get(run) !== owner) return false;
    this.runs.event(run, event);
    return true;
  }

  stopPlayback(owner: string, run: number): void {
    if (this.runOwners.get(run) !== owner) return;
    this.runOwners.delete(run);
    this.runs.stop(run);
    this.ensureAll();
  }

  // Everything a window owns ends with it: its runs, its startups and its
  // bindings (navigation, renderer loss, destroy).
  private readonly epochs = new Map<string, number>();
  release(prefix: string): void {
    this.epochs.set(prefix, (this.epochs.get(prefix) ?? 0) + 1);
    for (const [run, owner] of [...this.runOwners]) if (owner === prefix) this.stopPlayback(owner, run);
    for (const [key, started] of [...this.startups]) if (key.startsWith(prefix)) { this.startups.delete(key); for (const walk of started.walks) this.closeWalk(walk); }
    for (const walk of [...this.walks]) if (!walk.background && walk.owner.startsWith(prefix)) this.closeWalk(walk);
    for (const [binding, owner] of [...this.bindingOwners]) if (owner === prefix) this.unbind(owner, binding);
  }

  // ---- Waiting for a provider's route, and bindings

  // Waits until the provider's traffic has a route that carries it: true on
  // System network or once its saved route's sidecar is ready and the
  // dispatcher has it; false while it is refused, or once its walk failed.
  async ready(provider: RouteProvider): Promise<boolean> {
    await this.serial(async () => {});
    this.ensure(provider);
    const state = (): 'ready' | 'failed' | 'waiting' => {
      if (this.closing) return 'failed';
      // A walk may still move the provider's route.
      const entry = this.entry(provider), walking = [...this.walks].some(walk => walk.service === provider && walk.waiters.size > 0);
      if (walking) return 'waiting';
      // No dispatcher, and none to come: only the System network works.
      if (!this.dispatcher && !this.proxied && entry.state !== 'direct') return 'failed';
      if (entry.state === 'direct' && (this.pushed[provider] === 'direct' || !this.proxied)) return 'ready';
      if (entry.state === 'ready' && this.pushed[provider] === carried(entry) && this.dispatcher) return 'ready';
      if (entry.state === 'starting' && this.serviceAnswer(provider).kind === 'use') return 'waiting';
      if (entry.state === 'ready' || entry.state === 'direct') return 'waiting';
      return 'failed';
    };
    const first = state();
    if (first !== 'waiting') return first === 'ready';
    return new Promise(resolve => {
      const done = (value: boolean) => { clearTimeout(timer); this.listeners.delete(check); resolve(value); };
      const check = () => { const current = state(); if (current !== 'waiting') done(current === 'ready'); };
      const timer = setTimeout(() => done(false), this.core.routeStartupLimits().startupDeadlineMs);
      this.listeners.add(check);
    });
  }

  // Each provider's current route ('system' or a saved route's id) and its
  // name, once it carries the provider.
  current(): Record<RouteProvider, { route: string; name: FailureRoute } | null> {
    const named = (provider: RouteProvider) => {
      const answer = this.serviceAnswer(provider), entry = this.entry(provider);
      if (answer.kind !== 'use' || entry.state !== 'direct' && entry.state !== 'ready') return null;
      const choice = answer.candidate.choice;
      return { route: choice.kind === 'systemNetwork' ? 'system' : choice.routeId, name: answer.candidate.name };
    };
    return { abema: named('abema'), twitch: named('twitch') };
  }

  // Whether a route that playback released is still stopping: the picker
  // keeps Watch unavailable until it has (Android's "The previous route is
  // still stopping").
  routesStopping(): boolean { return this.stopping > 0; }

  // Whether a playback route's stop outlasted the core's cleanup timeout or
  // failed (Android's ROUTE_CLEANUP_UNCONFIRMED). It stays true until the app
  // restarts.
  routeCleanupUnconfirmed(): boolean { return this.cleanupUnconfirmed; }

  // Each provider's latest walk (main's own, or a Watch startup's): its
  // status line and the instance it walked. A page's Connection shows it
  // while no route carries the provider.
  walkStatuses(): Record<RouteProvider, { instanceId: string; status: RouteStartupStatus; progress: number } | null> {
    return { abema: this.walked.abema ?? null, twitch: this.walked.twitch ?? null };
  }

  // An account or catalog operation's binding (R4), pinned to the
  // instance's candidate for the provider's current route. Any change to the
  // instance's routes refuses it for good; the next operation binds again.
  async bind(owner: string, instanceId: string, provider: RouteProvider): Promise<number | undefined> {
    const epoch = this.epochs.get(owner) ?? 0;
    if (this.serviceOf(instanceId) !== provider || !await this.ready(provider) || this.closing) return undefined;
    // The window may have gone while the route was awaited.
    if ((this.epochs.get(owner) ?? 0) !== epoch) return undefined;
    const answer = this.serviceAnswer(provider);
    const instance = this.engine.settings?.instances.find(entry => entry.instanceId === instanceId && entry.service === provider);
    if (answer.kind !== 'use' || !instance) return undefined;
    const candidate = this.core.routePool(instance).candidates.find(entry => entry.configuration === answer.candidate.configuration && entry.available);
    if (!candidate) return undefined;
    const binding = this.nextId++;
    this.bindingOwners.set(binding, owner);
    this.post({ kind: 'bindingOpened', binding, instanceId, service: provider, expected: candidate.proof },
      { kind: 'bindingChecked', binding, read: { kind: 'unchanged' }, remainActive: true });
    if (this.admitted(binding, provider)) return binding;
    this.unbind(owner, binding);
    return undefined;
  }

  private admitted(binding: number, provider: RouteProvider): boolean {
    const answer = this.query({ kind: 'binding', binding }), service = this.serviceAnswer(provider);
    const entry = this.entry(provider);
    return answer.kind === 'use' && service.kind === 'use' && service.candidate.configuration === answer.candidate.configuration &&
      (entry.state === 'direct' && (this.pushed[provider] === 'direct' || !this.proxied) || entry.state === 'ready' && this.pushed[provider] === carried(entry));
  }

  // Each request of a bound operation checks its binding first.
  async check(owner: string, binding: number): Promise<boolean> {
    const provider = this.engine.bindings.find(entry => entry.binding === binding)?.service;
    if (this.bindingOwners.get(binding) !== owner || !provider) return false;
    await this.serial(async () => {});
    this.post({ kind: 'bindingChecked', binding, read: { kind: 'unchanged' }, remainActive: true });
    if (this.admitted(binding, provider)) return true;
    // A refused binding stays refused; a route that is only starting again
    // (a dispatcher restart) is waited for.
    if (this.query({ kind: 'binding', binding }).kind !== 'use' || !await this.ready(provider)) return false;
    return this.admitted(binding, provider);
  }

  unbind(owner: string, binding: number): void {
    if (this.bindingOwners.get(binding) !== owner) return;
    this.bindingOwners.delete(binding);
    this.post({ kind: 'bindingClosed', binding });
  }

  // ---- Main's own users: ABEMA's sign-in windows and runtime files

  // The provider's route identity: whether it has a route, and how many
  // times its route or its instances' routes have changed.
  identity(provider: RouteProvider): string {
    const answer = this.serviceAnswer(provider);
    return `${answer.kind === 'use' ? 'route' : answer.kind === 'refuse' ? 'conflict' : 'pending'}#${this.generations[provider]}`;
  }

  // Waits until the provider's current route carries its traffic.
  settled(provider: RouteProvider): Promise<boolean> { return this.ready(provider); }

  // ---- Transport evidence (D6)

  // A request for a provider's host failed: Chromium's network error
  // (core chromiumTransportEvidence) is that provider's latest transport
  // evidence. The dispatcher's refusal of a failed route, and a failure of
  // the route's own tunnel, reach Chromium as a failed tunnel.
  observeError(url: string, error: string): void {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return; }
    const provider = routeProviderOf(this.core, parsed.hostname, this.hosts), evidence = provider && this.core.chromiumTransportEvidence(error);
    if (provider && evidence && !evidence.localCancellation) this.observed(provider, evidence);
  }

  private observed(provider: RouteProvider, evidence: RouteTransportEvidence): void {
    this.evidence.set(provider, { evidence, at: this.host.now() });
    const kept = this.failures[provider];
    kept.push({ evidence, at: Date.now() });
    if (kept.length > this.limits.readEvidenceKept) kept.splice(0, kept.length - this.limits.readEvidenceKept);
    for (const waiter of [...this.failureWaiters]) waiter();
  }

  // A page's provider read failed: the network error of the provider's
  // latest request that failed since the read began (`since`, wall clock),
  // as transport evidence, or none. Only the evidence leaves main, never a URL.
  async readEvidence(provider: RouteProvider, since: number): Promise<RouteTransportEvidence | null> {
    const found = () => this.failures[provider].filter(entry => entry.at >= since).at(-1)?.evidence ?? null;
    const now = found();
    if (now || this.closing) return now;
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.failureWaiters.delete(check); resolve(found()); };
      const check = () => { if (found()) done(); };
      const timer = setTimeout(done, this.limits.readEvidenceWaitMs);
      this.failureWaiters.add(check);
    });
  }

  // A page's read over the provider's route (route `ordinal` of the
  // instance's routes) failed with evidence that the route was unavailable:
  // as Android's walk does, main walks on from the next of the instance's
  // routes, skipping that route and those before it. Exhausted when none is
  // left. False when that route no longer carries the provider or a Watch
  // walks it now.
  advance(instanceId: string, provider: RouteProvider, ordinal: number): boolean {
    if (this.closing || this.serviceOf(instanceId) !== provider) return false;
    if ([...this.walks].some(walk => walk.service === provider && !walk.background && walk.waiters.size > 0)) return false;
    const instance = this.engine.settings?.instances.find(entry => entry.instanceId === instanceId && entry.service === provider);
    const answer = this.serviceAnswer(provider);
    if (!instance || answer.kind !== 'use') return false;
    const candidates = this.core.routePool(instance).candidates;
    if (candidates[ordinal - 1]?.configuration !== answer.candidate.configuration) return false;
    for (const other of [...this.walks]) if (other.background && other.service === provider) this.closeWalk(other);
    const walk: Walk = { owner: '', service: provider, scopes: [], waiters: new Map(), cancelled: false, background: true };
    void this.walk(walk, instanceId, candidates.slice(0, ordinal).map(candidate => candidate.identity)).then(() => this.closeWalk(walk));
    return true;
  }

  private latestEvidence(provider: RouteProvider): RouteFeedTransport | undefined {
    const latest = this.evidence.get(provider), age = latest && this.host.now() - latest.at;
    return latest && age !== undefined && age <= this.limits.evidenceMs ? { evidence: latest.evidence, ageMs: age } : undefined;
  }

  // ---- Request guard and lifecycle

  // Runs on every route state change, until the returned function is called.
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  // Whether any route process runs, including a released sidecar still
  // stopping, so quitting stops them all first.
  get active(): boolean {
    return !!this.dispatcher || [...this.transports.values(), ...this.stoppingTransports]
      .some(transport => transport.process && !transport.process.exited);
  }

  async stopAll(): Promise<void> {
    this.closing = true;
    this.runs.stopAll();
    for (const controller of this.attempts.values()) controller.abort();
    this.host.close();
    this.changed();
    await this.serial(async () => {
      const processes = [this.dispatcher, ...[...this.transports.values()].map(transport => transport.process)];
      await Promise.all(processes.map(process => process?.stop()));
    });
    // Released sidecars stop beside the queue; a start they wait for fails
    // at once now that the manager is closing.
    await Promise.all(this.stops.values());
  }

  // Last resort at process exit: route processes also stop on stdin EOF.
  killAll(): void {
    this.dispatcher?.kill();
    for (const transport of [...this.transports.values(), ...this.stoppingTransports]) transport.process?.kill();
  }

  // Cancels a request for a provider unless its route carries it now: the
  // System network, or a ready route the dispatcher has. Names under a
  // provider's patterns count as that provider's, even when the grammar
  // refuses them. Refusing a provider because its route failed is that
  // provider's transport evidence, as the dispatcher's refusal is (D6).
  blocks(url: string): boolean {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return false;
    const provider = routeProviderOf(this.core, parsed.hostname, this.hosts);
    if (!provider) return false;
    const entry = this.entry(provider);
    if (entry.state === 'direct') return this.proxied && this.pushed[provider] !== 'direct';
    const blocked = !this.dispatcher || entry.state !== 'ready' || this.pushed[provider] !== carried(entry);
    if (blocked && entry.state === 'failed' && this.serviceAnswer(provider).kind === 'use')
      this.observed(provider, ROUTE_REFUSED);
    return blocked;
  }

  // Whether a URL's host is one of this provider's, which its route carries.
  carries(provider: RouteProvider, url: string): boolean {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    return routeProviderOf(this.core, parsed.hostname, this.hosts) === provider;
  }

  // Credentials for the dispatcher's 407 challenge: only its exact loopback
  // host and port, and its realm.
  credentials(auth: ProxyLogin): { username: string; password: string } | undefined {
    const dispatcher = this.dispatcher, credentials = this.dispatcherCredentials;
    if (!dispatcher || !credentials || dispatcher.exited || !auth.isProxy || auth.scheme.toLowerCase() !== 'basic' ||
      auth.host !== '127.0.0.1' || auth.port !== dispatcher.port || auth.realm !== credentials.realm) return undefined;
    return { username: credentials.username, password: credentials.password };
  }
}
