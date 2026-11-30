import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session } from 'electron';
import type { RouteProfile, RouteResult } from './route-store.js';
import { RouteProcess, freshCredentials, type ProxyCredentials } from './route-process.js';
import {
  ROUTE_PROVIDER_HOSTS, ROUTE_PROVIDERS, routeAllowedHosts, routeProviderOf, validRouteAssignments, validRouteId,
  type RouteAssignments, type RouteHosts, type RouteProvider,
} from './policy.js';

// The kinds the route sidecar runs. OpenVPN and OpenConnect need native
// builds per desktop OS and are not offered.
const SIDECAR_KINDS = ['wireguard', 'http-connect', 'socks5'];
const ASSIGNMENTS = 'route-assignments.json';
const DISPATCHER_RESTARTS = 3;
const READY_WAIT_MS = 40000;

interface ProviderRoute {
  routeId: string | undefined;
  state: 'starting' | 'ready' | 'failed';
  process?: RouteProcess;
  credentials?: ProxyCredentials;
}

export interface ProxyLogin { isProxy: boolean; scheme: string; host: string; port: number; realm: string }
export interface RoutePaths { dispatcher(): string | undefined; sidecar(): string | undefined }

// Routes provider traffic like Android: whenever a provider's first route is
// an imported one, all of that provider's hosts go only through it.
//
// The app session's only proxy is one route-dispatcher process. Its table
// sends each routed provider's hosts to that provider's route-sidecar, or
// refuses them while the route is starting or failed; everything else goes
// direct. Main also cancels routed requests that are not ready, and every
// request while the dispatcher is unavailable, so nothing falls back to the
// system network.
export class RouteManager {
  private assignments: RouteAssignments = { abema: 'system', twitch: 'system' };
  private readonly routes = new Map<RouteProvider, ProviderRoute>();
  private dispatcher?: RouteProcess;
  private dispatcherCredentials?: ProxyCredentials;
  private revision = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private restarts = 0;
  private closing = false;
  private readonly file: string;
  constructor(private readonly target: Session, private readonly paths: RoutePaths,
    private readonly profile: (id: string) => Promise<RouteResult<RouteProfile>>, directory: string,
    private readonly hosts: RouteHosts = ROUTE_PROVIDER_HOSTS, private readonly bypass = '') {
    this.file = join(directory, ASSIGNMENTS);
  }

  private changed() { for (const listener of [...this.listeners]) { try { listener(); } catch {} } }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  // Before any page loads: the saved assignments, the dispatcher with its
  // table, and the session proxy.
  async open(): Promise<void> {
    try {
      const saved: unknown = JSON.parse(await readFile(this.file, 'utf8'));
      if (validRouteAssignments(saved)) this.assignments = saved;
    } catch {}
    await this.serial(async () => { await this.startDispatcher(); await this.reconcile(); });
  }

  private async startDispatcher(): Promise<boolean> {
    if (this.closing) return false;
    const credentials = freshCredentials();
    let started: RouteProcess | undefined;
    started = await RouteProcess.start(this.paths.dispatcher(), credentials, () => this.dispatcherEnded(started));
    if (!started || this.closing) { await started?.stop(); return false; }
    this.dispatcher = started; this.dispatcherCredentials = credentials;
    // The table is in place before the session uses the dispatcher, so a
    // routed provider is never direct.
    if (!await this.pushTable()) return false;
    await this.target.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${started.port}`, proxyBypassRules: this.bypass });
    await this.target.closeAllConnections();
    this.changed();
    return true;
  }

  // A dead dispatcher leaves the session pointed at its closed port, and
  // blocks() cancels every request, until a replacement is in place.
  private dispatcherEnded(process: RouteProcess | undefined) {
    if (!process || this.dispatcher !== process) return;
    this.dispatcher = undefined; this.dispatcherCredentials = undefined;
    this.changed();
    if (this.closing || ++this.restarts > DISPATCHER_RESTARTS) return;
    void this.serial(() => this.startDispatcher());
  }

  private table() {
    return [...this.routes].map(([provider, route]) => route.state === 'ready' && route.process?.port && route.credentials
      ? { hosts: routeAllowedHosts(provider, this.hosts), state: 'ready', port: route.process.port,
        username: route.credentials.username, password: route.credentials.password }
      : { hosts: routeAllowedHosts(provider, this.hosts), state: route.state === 'starting' ? 'starting' : 'failed' });
  }

  private async pushTable(): Promise<boolean> {
    const dispatcher = this.dispatcher;
    if (!dispatcher) return false;
    const revision = ++this.revision;
    if (await dispatcher.apply(revision, { revision, routes: this.table() })) return true;
    // A dispatcher that cannot take its table is not trusted with traffic.
    if (this.dispatcher === dispatcher) { this.dispatcher = undefined; this.dispatcherCredentials = undefined; this.changed(); }
    void dispatcher.stop();
    return false;
  }

  // Brings the sidecars and the table in line with the assignments.
  private async reconcile(): Promise<void> {
    for (const provider of ROUTE_PROVIDERS) {
      const wanted = this.assignments[provider], current = this.routes.get(provider);
      if (wanted === 'system') {
        if (!current) continue;
        this.routes.delete(provider);
        await this.pushTable(); this.changed();
        await current.process?.stop();
        continue;
      }
      const routeId = validRouteId(wanted) ? wanted : undefined;
      if (current && current.routeId === routeId && current.state !== 'failed') continue;
      // Refuse first, then replace the route.
      const next: ProviderRoute = { routeId, state: routeId ? 'starting' : 'failed' };
      this.routes.set(provider, next);
      await this.pushTable(); this.changed();
      await current?.process?.stop();
      if (!routeId) continue;
      const profile = await this.profile(routeId);
      if (!profile.ok || !SIDECAR_KINDS.includes(profile.value.kind) || this.closing) {
        next.state = 'failed'; await this.pushTable(); this.changed(); continue;
      }
      const credentials = freshCredentials();
      let process: RouteProcess | undefined;
      process = await RouteProcess.start(this.paths.sidecar(), { kind: profile.value.kind, profile: profile.value.configuration,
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

  // The page's current assignments. A failed route is retried.
  assign(next: RouteAssignments): Promise<void> {
    return this.serial(async () => {
      if (this.closing) return;
      this.assignments = { ...next };
      const partial = `${this.file}.${randomUUID()}.tmp`;
      try { await writeFile(partial, JSON.stringify(this.assignments), { mode: 0o600, flag: 'wx' }); await rename(partial, this.file); }
      catch { await rm(partial, { force: true }).catch(() => {}); }
      if (!this.dispatcher) await this.startDispatcher();
      await this.reconcile();
    });
  }

  // Saved routes changed: a provider whose route was removed fails closed.
  refresh(): Promise<void> {
    return this.serial(async () => {
      for (const route of this.routes.values()) {
        if (!route.routeId || route.state === 'failed' || (await this.profile(route.routeId)).ok) continue;
        const process = route.process;
        route.state = 'failed'; route.process = undefined; route.credentials = undefined;
        await this.pushTable(); this.changed();
        await process?.stop();
      }
    });
  }

  // Waits until the provider's route is this saved route and ready.
  async ready(provider: RouteProvider, routeId: string): Promise<boolean> {
    if (this.assignments[provider] !== routeId) return false;
    if (this.routes.get(provider)?.state === 'failed' || !this.dispatcher) await this.assign(this.assignments);
    const state = () => {
      const route = this.routes.get(provider);
      return this.assignments[provider] === routeId && route?.routeId === routeId && this.dispatcher ? route.state : 'failed';
    };
    if (state() !== 'starting') return state() === 'ready';
    return new Promise(resolve => {
      const done = (value: boolean) => { clearTimeout(timer); this.listeners.delete(check); resolve(value); };
      const check = () => { const current = state(); if (current !== 'starting') done(current === 'ready'); };
      const timer = setTimeout(() => done(false), READY_WAIT_MS);
      this.listeners.add(check);
    });
  }

  get active(): boolean { return !!this.dispatcher || [...this.routes.values()].some(route => route.process && !route.process.exited); }

  async stopAll(): Promise<void> {
    this.closing = true;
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

  // Cancels a network request while the dispatcher is unavailable, or when it
  // belongs to a routed provider whose route is not ready.
  blocks(url: string): boolean {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return false;
    if (!this.dispatcher) return true;
    const provider = routeProviderOf(parsed.hostname, this.hosts), route = provider && this.routes.get(provider);
    return !!route && route.state !== 'ready';
  }

  // Credentials for the dispatcher's 407 challenge: only its exact loopback
  // host, port and realm.
  credentials(auth: ProxyLogin): { username: string; password: string } | undefined {
    const dispatcher = this.dispatcher, credentials = this.dispatcherCredentials;
    if (!dispatcher || !credentials || dispatcher.exited || !auth.isProxy || auth.scheme.toLowerCase() !== 'basic' ||
      auth.host !== '127.0.0.1' || auth.port !== dispatcher.port || auth.realm !== credentials.realm) return undefined;
    return { username: credentials.username, password: credentials.password };
  }
}
