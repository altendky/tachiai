import type { ProxyConfig, Session } from 'electron';
import type { AppRouteKind } from '#shared/app-route-profile';
import type { RouteProfile, RouteResult } from './route-store.js';
import { RouteProcess, freshCredentials, routeKinds, type ProxyCredentials } from './route-process.js';
import {
  ROUTE_PROVIDER_HOSTS, ROUTE_PROVIDERS, routeAllowedHosts, routeProviderOf, validRouteId,
  type RouteAssignment, type RouteAssignments, type RouteHosts, type RouteProvider,
} from './policy.js';

const DISPATCHER_RESTARTS = 3;
const READY_WAIT_MS = 45000;

interface ProviderRoute {
  assignment: Assignment;
  routeId: string | undefined;
  state: 'starting' | 'ready' | 'failed';
  process?: RouteProcess;
  credentials?: ProxyCredentials;
}

// The part of an Electron session the manager drives.
export type ProxySession = Pick<Session, 'setProxy' | 'closeAllConnections'>;

// Until the page reports a provider's route, it is unknown, and refused.
type Assignment = RouteAssignment | 'pending';

// What a provider's traffic uses now: System network or a saved route id.
export type RouteTarget = 'system' | string;

// At most this many playback holds at once, across every owner.
const HOLD_LIMIT = 16;

export interface ProxyLogin { isProxy: boolean; scheme: string; host: string; port: number; realm: string }
// nativeSidecar is the build with OpenVPN and OpenConnect, where this OS has
// one (#862); it may be absent.
export interface RoutePaths { dispatcher(): string | undefined; sidecar(): string | undefined; nativeSidecar?(): string | undefined }

// Routes provider traffic like Android: whenever a provider's first route is
// an imported one, all of that provider's hosts go only through it.
//
// The app session's only proxy is one route-dispatcher process. Its table
// sends each routed provider's hosts to that provider's route-sidecar, or
// refuses them while the route is unknown, starting or failed; everything
// else goes direct. Main also cancels a routed provider's requests that are
// not ready. Without a dispatcher, providers on the system network and other
// hosts still work, and every provider that is not on the system network is
// refused.
//
// As on Android, where a playback run owns its route session until its feeds
// stop (RouteSession, RouteLease), playback holds each provider's current
// route: while held, a change to the provider's assignment, or the deletion of
// its saved route, waits until every hold is released, so a playing feed
// neither moves to another route nor falls back to the system network. Only
// automatic route recovery (#971) may move it.
export class RouteManager {
  private assignments: Record<RouteProvider, Assignment> = { abema: 'pending', twitch: 'pending' };
  // Counts each provider's route changes, so a sign-in can tell that its
  // route was replaced even when the same assignment returns (A, system, A).
  private generations: Record<RouteProvider, number> = { abema: 0, twitch: 0 };
  private readonly routes = new Map<RouteProvider, ProviderRoute>();
  // Playback holds: each owner's held route per provider.
  private readonly holds = new Map<string, Map<RouteProvider, RouteTarget>>();
  // Set only once the session's proxy is this process, with its table.
  private dispatcher?: RouteProcess;
  private dispatcherCredentials?: ProxyCredentials;
  private proxied = false;
  private revision = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private restarts = 0;
  private closing = false;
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
    private readonly profile: (id: string) => Promise<RouteResult<RouteProfile>>,
    private readonly hosts: RouteHosts = ROUTE_PROVIDER_HOSTS, private readonly bypass = '') {}

  private changed() { for (const listener of [...this.listeners]) { try { listener(); } catch {} } }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  // Before any page loads: the dispatcher, refusing every provider until the
  // page reports its routes.
  async open(): Promise<void> {
    const [pure, native] = await Promise.all([routeKinds(this.paths.sidecar()), routeKinds(this.paths.nativeSidecar?.())]);
    this.native = native.filter(kind => !pure.includes(kind));
    this.offered = [...pure, ...this.native];
    await this.serial(async () => { await this.reconcile(); await this.startDispatcher(); });
  }

  // The kinds of saved route this app can run.
  get kinds(): readonly AppRouteKind[] { return this.offered; }

  private async startDispatcher(): Promise<boolean> {
    if (this.closing || this.dispatcher) return !!this.dispatcher;
    const credentials = freshCredentials();
    let started: RouteProcess | undefined;
    started = await RouteProcess.start(this.paths.dispatcher(), credentials, () => this.dispatcherEnded(started));
    if (!started || this.closing || !await this.pushTable(started)) { await started?.stop(); await this.unproxied(); return false; }
    try {
      await this.target.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${started.port}`, proxyBypassRules: this.bypass });
      await this.target.closeAllConnections();
    } catch { await started.stop(); await this.unproxied(); return false; }
    this.proxy = { mode: 'fixed_servers', proxyRules: `127.0.0.1:${started.port}`, proxyBypassRules: this.bypass };
    await this.followProxy();
    if (started.exited) return false;
    this.dispatcher = started; this.dispatcherCredentials = credentials; this.proxied = true;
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
    this.dispatcher = undefined; this.dispatcherCredentials = undefined;
    this.changed();
    void this.serial(async () => {
      if (this.closing) return;
      if (++this.restarts > DISPATCHER_RESTARTS || !await this.startDispatcher()) await this.unproxied();
    });
  }

  private table() {
    return [...this.routes].map(([provider, route]) => route.state === 'ready' && route.process?.port && route.credentials
      ? { hosts: routeAllowedHosts(provider, this.hosts), state: 'ready', port: route.process.port,
        username: route.credentials.username, password: route.credentials.password }
      : { hosts: routeAllowedHosts(provider, this.hosts), state: route.state === 'starting' ? 'starting' : 'failed' });
  }

  // Sends the table and, once it is acknowledged, closes the session's
  // connections, so none opened under the previous table is reused.
  private async pushTable(target = this.dispatcher): Promise<boolean> {
    if (!target) return false;
    const revision = ++this.revision;
    if (await target.apply(revision, { revision, routes: this.table() })) {
      if (target === this.dispatcher) { await this.target.closeAllConnections().catch(() => {}); await this.closeAttached(); }
      return true;
    }
    // A dispatcher that cannot take its table is not trusted with traffic.
    if (this.dispatcher === target) { this.dispatcher = undefined; this.dispatcherCredentials = undefined; this.changed(); }
    void target.stop();
    return false;
  }

  // Brings the sidecars and the table in line with the assignments.
  private async reconcile(): Promise<void> {
    for (const provider of ROUTE_PROVIDERS) {
      const wanted = this.assignments[provider], current = this.routes.get(provider);
      // A held route stays until playback releases it; only the same route
      // may be retried meanwhile.
      if (this.postponed(provider)) continue;
      if (wanted === 'system') {
        if (!current) continue;
        this.routes.delete(provider);
        await this.pushTable(); this.changed();
        await current.process?.stop();
        continue;
      }
      if (current && current.assignment === wanted && (current.state !== 'failed' || !current.routeId)) continue;
      const routeId = validRouteId(wanted) ? wanted : undefined;
      // Refuse first, then replace the route. An unknown route stays
      // "starting" until the page reports it; a conflict is "failed".
      const next: ProviderRoute = { assignment: wanted, routeId, state: routeId || wanted === 'pending' ? 'starting' : 'failed' };
      this.routes.set(provider, next);
      await this.pushTable(); this.changed();
      await current?.process?.stop();
      if (!routeId) continue;
      const profile = await this.profile(routeId);
      if (!profile.ok || !this.offered.includes(profile.value.kind) || this.closing) {
        next.state = 'failed'; await this.pushTable(); this.changed(); continue;
      }
      const credentials = freshCredentials();
      let process: RouteProcess | undefined;
      const path = this.native.includes(profile.value.kind) ? this.paths.nativeSidecar?.() : this.paths.sidecar();
      process = await RouteProcess.start(path, { kind: profile.value.kind, profile: profile.value.configuration,
        ...credentials, allowedHosts: routeAllowedHosts(provider, this.hosts) }, () => this.sidecarEnded(provider, process));
      if (process && !process.exited && !this.closing) { next.process = process; next.credentials = credentials; next.state = 'ready'; }
      else { await process?.stop(); next.state = 'failed'; }
      await this.pushTable(); this.changed();
    }
  }

  // A sidecar that exits makes its provider fail closed until it is retried.
  private sidecarEnded(provider: RouteProvider, process: RouteProcess | undefined) {
    const route = this.routes.get(provider);
    if (!process || route?.process !== process || route.state !== 'ready') return;
    route.state = 'failed'; route.credentials = undefined;
    this.changed();
    void this.serial(() => this.pushTable());
  }

  // The page's current assignments. A failed route, or a missing
  // dispatcher, is retried.
  assign(next: RouteAssignments): Promise<void> {
    return this.serial(async () => {
      if (this.closing) return;
      const changed = ROUTE_PROVIDERS.filter(provider => this.assignments[provider] !== next[provider]);
      for (const provider of changed) this.generations[provider]++;
      this.assignments = { abema: next.abema, twitch: next.twitch };
      if (changed.length) this.changed();
      await this.settle();
    });
  }

  private async settle(): Promise<void> {
    await this.reconcile();
    if (!this.dispatcher) await this.startDispatcher();
  }

  // Saved routes changed: a provider whose route was removed fails closed,
  // once no playback holds it.
  refresh(): Promise<void> { return this.serial(() => this.removed()); }

  private async removed(): Promise<void> {
    for (const [provider, route] of this.routes) {
      if (this.held(provider) !== undefined || !route.routeId || route.state === 'failed' || (await this.profile(route.routeId)).ok) continue;
      this.generations[provider]++;
      const process = route.process;
      route.state = 'failed'; route.process = undefined; route.credentials = undefined;
      await this.pushTable(); this.changed();
      await process?.stop();
    }
  }

  // The route a provider's traffic uses now; undefined while it is refused
  // as unknown or conflicting. Before the page first reports its routes,
  // nothing is applied.
  private applied(provider: RouteProvider): RouteTarget | undefined {
    const route = this.routes.get(provider);
    if (route) return route.routeId;
    return this.assignments[provider] === 'system' || this.held(provider) === 'system' ? 'system' : undefined;
  }

  // The route playback holds for this provider, if any.
  private held(provider: RouteProvider): RouteTarget | undefined {
    for (const held of this.holds.values()) { const route = held.get(provider); if (route !== undefined) return route; }
    return undefined;
  }

  // Whether a hold keeps a provider on a route other than its assignment.
  private postponed(provider: RouteProvider): boolean {
    const held = this.held(provider);
    return held !== undefined && held !== this.assignments[provider];
  }

  // Playback starts using this provider's current route. Refused unless the
  // provider uses exactly this route now. Until released, the provider keeps
  // it: assignment changes and the route's deletion wait.
  hold(owner: string, provider: RouteProvider, route: RouteTarget): Promise<boolean> {
    return this.serial(async () => {
      if (this.closing || this.applied(provider) !== route) return false;
      const held = this.holds.get(owner);
      if (held?.has(provider)) return held.get(provider) === route;
      if ([...this.holds.values()].reduce((count, entry) => count + entry.size, 0) >= HOLD_LIMIT) return false;
      this.holds.set(owner, (held ?? new Map()).set(provider, route));
      return true;
    });
  }

  // Playback stopped using this owner's route for one provider, or for all.
  // Once nothing holds a provider, its waiting changes apply.
  release(owner: string, provider?: RouteProvider): Promise<void> {
    return this.serial(async () => {
      const held = this.holds.get(owner);
      if (!held) return;
      if (provider) held.delete(provider); else held.clear();
      if (!held.size) this.holds.delete(owner);
      if (this.closing) return;
      await this.reconcile(); await this.removed();
      this.changed();
    });
  }

  // Every owner whose name starts with this prefix, such as one window's.
  releaseAll(prefix: string): Promise<void> {
    return Promise.all([...this.holds.keys()].filter(owner => owner.startsWith(prefix)).map(owner => this.release(owner))).then(() => {});
  }

  // Waits, after any assignment already sent, until the provider's traffic
  // uses this route: a saved route once it is ready, or the system network.
  // While playback holds another route, the assigned one waits for its
  // release without a time limit, as a starting route waits; a held route
  // stays ready for its playback after the assignment moves away.
  async ready(provider: RouteProvider, target: RouteTarget): Promise<boolean> {
    await this.serial(async () => {});
    if (this.assignments[provider] !== target && this.held(provider) !== target) return false;
    if (target !== 'system' && !this.postponed(provider) && (this.routes.get(provider)?.state === 'failed' || !this.dispatcher))
      await this.serial(async () => { if (!this.closing) await this.settle(); });
    const state = (): ProviderRoute['state'] | 'held' => {
      if (this.closing) return 'failed';
      if (this.assignments[provider] === target && this.postponed(provider)) return 'held';
      if (this.assignments[provider] !== target && this.held(provider) !== target) return 'failed';
      const route = this.routes.get(provider);
      if (target === 'system') return route ? 'failed' : 'ready';
      return route?.routeId === target && this.dispatcher ? route.state : 'failed';
    };
    const first = state();
    if (first === 'ready' || first === 'failed') return first === 'ready';
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (value: boolean) => { clearTimeout(timer); this.listeners.delete(check); resolve(value); };
      const check = () => {
        const current = state();
        if (current === 'ready' || current === 'failed') done(current === 'ready');
        else if (current === 'held') { clearTimeout(timer); timer = undefined; }
        else timer ??= setTimeout(() => done(false), READY_WAIT_MS);
      };
      this.listeners.add(check);
      check();
    });
  }

  // Waits, after any assignment already sent, until the provider's current
  // route carries its traffic: true on the system network or once its route
  // is ready; false while it is unknown, conflicting or failed. While
  // playback holds another route, it waits for that route's release.
  async settled(provider: RouteProvider): Promise<boolean> {
    await this.serial(async () => {});
    const assignment = this.assignments[provider];
    return assignment === 'system' || validRouteId(assignment) ? this.ready(provider, assignment) : false;
  }

  // The provider's current route identity: its assignment ('system', a saved
  // route id, 'conflict' or 'pending') and how many times it has changed.
  identity(provider: RouteProvider): string { return `${this.assignments[provider]}#${this.generations[provider]}`; }

  // Runs on every route state change, until the returned function is called.
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  get active(): boolean { return !!this.dispatcher || [...this.routes.values()].some(route => route.process && !route.process.exited); }

  async stopAll(): Promise<void> {
    this.closing = true;
    this.changed();
    await this.serial(async () => {
      const processes = [this.dispatcher, ...[...this.routes.values()].map(route => route.process)];
      await Promise.all(processes.map(process => process?.stop()));
    });
  }

  // Last resort at process exit: route processes also stop on stdin EOF.
  killAll(): void {
    this.dispatcher?.kill();
    for (const route of this.routes.values()) route.process?.kill();
  }

  // Cancels a request for a provider that is not on the system network unless
  // its route is ready and the dispatcher carries it. Names under a provider's
  // patterns count as that provider's, even when the grammar refuses them.
  blocks(url: string): boolean {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return false;
    const provider = routeProviderOf(parsed.hostname, this.hosts);
    if (!provider) return false;
    // What the provider uses now, which a playback hold may keep after its
    // assignment has moved: direct only on the system network.
    const route = this.routes.get(provider);
    if (!route) return this.applied(provider) !== 'system';
    return !this.dispatcher || route.state !== 'ready';
  }

  // Whether a URL's provider has a route change waiting for playback to
  // release its held route: traffic chosen for the new route must wait.
  moving(url: string): boolean {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    const provider = routeProviderOf(parsed.hostname, this.hosts);
    return provider !== undefined && this.postponed(provider);
  }

  // Whether a URL's host is one of this provider's, which its route carries.
  carries(provider: RouteProvider, url: string): boolean {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    return routeProviderOf(parsed.hostname, this.hosts) === provider;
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
