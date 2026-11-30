import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Session } from 'electron';
import type { RouteProfile, RouteResult } from './route-store.js';
import {
  ROUTE_CREDENTIAL, ROUTE_PROVIDER_HOSTS, ROUTE_PROVIDERS, parseSidecarRecord, routeAllowedHosts, routePacScript, routePacUrl,
  routeProviderOf, type RouteAssignment, type RouteProvider,
} from './policy.js';

// The kinds the route sidecar runs. OpenVPN and OpenConnect need native
// builds per desktop OS and are not offered.
const SIDECAR_KINDS = ['wireguard', 'http-connect', 'socks5'];
const READY_TIMEOUT_MS = 30000;
// Longer than the sidecar's own 5 s cleanup bound.
const STOP_TIMEOUT_MS = 7000;
const LINE_LIMIT = 4096;

interface Sidecar {
  provider: RouteProvider;
  routeId: string;
  child: ChildProcess;
  // Fresh per sidecar; the sidecar challenges with this realm and accepts only
  // these credentials. Cleared when the sidecar exits.
  credentials?: { username: string; password: string; realm: string };
  port?: number;
  // The PAC script steers this provider's hosts to the sidecar and was checked.
  routed: boolean;
  // Asked to stop; it never becomes routed again.
  stopping: boolean;
  exited: boolean;
  ready: Promise<boolean>;
  exit: Promise<void>;
  tokens: Set<string>;
}

const credential = () => {
  const value = randomBytes(24).toString('base64url');
  if (!ROUTE_CREDENTIAL.test(value)) throw Error('Invalid credential');
  return value;
};

export interface ProxyLogin { isProxy: boolean; scheme: string; host: string; port: number; realm: string }

// One route sidecar per provider whose watch uses an imported route. While a
// provider has a sidecar, its hosts go only there (see routePacScript); a
// sidecar that is starting, failed or exited makes those requests fail, and
// they never fall back to the system network.
export class RouteSessions {
  private readonly sidecars = new Map<RouteProvider, Sidecar>();
  private readonly tokens = new Map<string, { owner: number; provider: RouteProvider }>();
  // Bumped when an owner's page goes away, so a start still in flight for it
  // never leaves a route behind.
  private readonly generations = new Map<number, number>();
  private proxy: Promise<void> = Promise.resolve();
  constructor(private readonly target: Session, private readonly sidecarPath: () => string | undefined,
    private readonly profile: (id: string) => Promise<RouteResult<RouteProfile>>) {}

  get active(): boolean { return this.sidecars.size > 0; }

  // Starts (or joins) the provider's route for one owner's watch. Returns a
  // token for stop, or undefined when the route could not be started.
  async start(owner: number, provider: RouteProvider, routeId: string): Promise<string | undefined> {
    const generation = this.generations.get(owner) ?? 0, released = () => (this.generations.get(owner) ?? 0) !== generation;
    let sidecar = this.sidecars.get(provider);
    // A route that is stopping finishes first; a new one then starts.
    if (sidecar?.stopping) { await sidecar.exit; sidecar = this.sidecars.get(provider); }
    if (sidecar && (sidecar.routeId !== routeId || sidecar.stopping || sidecar.exited)) return undefined;
    if (!sidecar) {
      const created = await this.launch(provider, routeId);
      if (!created) return undefined;
      // Another start for this provider may have won while the profile was read.
      const current = this.sidecars.get(provider);
      if (current) { void this.terminate(created); if (current.routeId !== routeId || current.stopping || current.exited) return undefined; sidecar = current; }
      else { this.sidecars.set(provider, created); sidecar = created; }
    }
    if (released()) {
      if (!sidecar.tokens.size) { await this.terminate(sidecar); this.forget(sidecar); }
      return undefined;
    }
    const token = randomUUID();
    sidecar.tokens.add(token); this.tokens.set(token, { owner, provider });
    if (await sidecar.ready && sidecar.routed && !sidecar.stopping && !sidecar.exited && sidecar.tokens.has(token) && !released()) return token;
    await this.stop(owner, token);
    return undefined;
  }

  private async launch(provider: RouteProvider, routeId: string): Promise<Sidecar | undefined> {
    const path = this.sidecarPath();
    if (!path || !existsSync(path)) return undefined;
    const profile = await this.profile(routeId);
    if (!profile.ok || !SIDECAR_KINDS.includes(profile.value.kind)) return undefined;
    const credentials = { username: credential(), password: credential(), realm: credential() };
    let child: ChildProcess;
    try {
      // No inherited environment, and stderr is discarded: nothing the
      // sidecar prints reaches a log.
      child = spawn(path, [], { stdio: ['pipe', 'pipe', 'ignore'], env: {}, windowsHide: true });
    } catch { return undefined; }
    let markReady!: (ready: boolean) => void, markExit!: () => void;
    const sidecar: Sidecar = { provider, routeId, child, credentials, routed: false, stopping: false, exited: false, tokens: new Set(),
      ready: new Promise(resolve => { markReady = resolve; }), exit: new Promise(resolve => { markExit = resolve; }) };
    const timer = setTimeout(() => { markReady(false); void this.terminate(sidecar); }, READY_TIMEOUT_MS);
    let phase: 'input' | 'starting' | 'ready' | 'failed' = 'input', buffer = '';
    const failed = () => { phase = 'failed'; clearTimeout(timer); markReady(false); void this.terminate(sidecar); };
    const ended = () => {
      if (sidecar.exited) return;
      clearTimeout(timer); markReady(false);
      sidecar.exited = true; sidecar.stopping = true; sidecar.routed = false; sidecar.credentials = undefined; markExit();
      // The provider's hosts stay steered to the dead port and blocked until
      // the watch that owns them stops; an idle exit releases them.
      if (!sidecar.tokens.size) this.forget(sidecar);
    };
    // A process that never started emits only "error".
    child.on('error', () => { failed(); if (child.pid === undefined) ended(); });
    child.on('exit', ended);
    child.stdin!.on('error', () => {});
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      if (phase === 'failed') return;
      buffer += chunk;
      if (buffer.length > LINE_LIMIT) { failed(); return; }
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const record = parseSidecarRecord(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        if (record?.phase === 'starting' && phase === 'input') phase = 'starting';
        else if (record?.phase === 'ready' && phase === 'starting') {
          phase = 'ready'; clearTimeout(timer); sidecar.port = record.port;
          void this.applyProxy().then(() => this.verify(sidecar), () => false).then(routed => {
            sidecar.routed = routed && !sidecar.stopping && !sidecar.exited; markReady(sidecar.routed);
            if (!sidecar.routed) void this.terminate(sidecar);
          });
        } else if (record?.phase === 'closed') { markReady(false); void this.terminate(sidecar); }
        else { failed(); return; }
      }
    });
    child.stdin!.write(JSON.stringify({ kind: profile.value.kind, profile: profile.value.configuration, ...credentials,
      allowedHosts: routeAllowedHosts(provider) }) + '\n');
    return sidecar;
  }

  // Confirms Chromium resolves the provider's hosts to this sidecar only.
  private async verify(sidecar: Sidecar): Promise<boolean> {
    try {
      const expected = `PROXY 127.0.0.1:${sidecar.port}`;
      const exact = ROUTE_PROVIDER_HOSTS[sidecar.provider].filter(host => !host.includes('*'));
      for (const host of exact) if (await this.target.resolveProxy(`https://${host}/`) !== expected) return false;
      return true;
    } catch { return false; }
  }

  private applyProxy(): Promise<void> {
    this.proxy = this.proxy.catch(() => {}).then(async () => {
      const assignments: RouteAssignment[] = [...this.sidecars.values()]
        .filter(sidecar => sidecar.port !== undefined).map(sidecar => ({ provider: sidecar.provider, port: sidecar.port! }));
      if (!assignments.length) await this.target.setProxy({ mode: 'system' });
      else await this.target.setProxy({ mode: 'pac_script', pacScript: routePacUrl(routePacScript(assignments)) });
      // Connections opened under the previous configuration are not reused.
      await this.target.closeAllConnections();
    });
    return this.proxy;
  }

  // Asks the sidecar to stop and close its route, then closes its stdin (its
  // ownership signal), and kills it if it has not exited in time.
  private terminate(sidecar: Sidecar): Promise<void> {
    sidecar.stopping = true; sidecar.routed = false;
    if (!sidecar.exited) {
      try { sidecar.child.stdin?.end('stop\n'); } catch {}
      const kill = setTimeout(() => { if (!sidecar.exited) sidecar.child.kill('SIGKILL'); }, STOP_TIMEOUT_MS);
      void sidecar.exit.then(() => clearTimeout(kill));
    }
    return sidecar.exit;
  }

  private forget(sidecar: Sidecar): void {
    if (this.sidecars.get(sidecar.provider) !== sidecar) return;
    this.sidecars.delete(sidecar.provider);
    void this.applyProxy().then(() => this.target.clearAuthCache()).catch(() => {});
  }

  async stop(owner: number, token: string): Promise<boolean> {
    const held = this.tokens.get(token);
    if (!held || held.owner !== owner) return false;
    this.tokens.delete(token);
    const sidecar = this.sidecars.get(held.provider);
    if (!sidecar || !sidecar.tokens.delete(token)) return true;
    if (!sidecar.tokens.size) {
      await this.terminate(sidecar);
      this.forget(sidecar);
      await this.proxy.catch(() => {});
    }
    return true;
  }

  // Stops everything one window owns, when it closes or reloads.
  async release(owner: number): Promise<void> {
    this.generations.set(owner, (this.generations.get(owner) ?? 0) + 1);
    await Promise.all([...this.tokens].filter(([, held]) => held.owner === owner).map(([token]) => this.stop(owner, token)));
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.tokens].map(([token, held]) => this.stop(held.owner, token)));
    await Promise.all([...this.sidecars.values()].map(sidecar => this.terminate(sidecar)));
  }

  // Last resort at process exit: the sidecars also stop on stdin EOF.
  killAll(): void {
    for (const sidecar of this.sidecars.values()) if (!sidecar.exited) sidecar.child.kill('SIGKILL');
  }

  // A request to a routed provider's host while its route is not carrying
  // traffic (starting, failed or exited) is cancelled.
  blocks(url: string): boolean {
    let host: string;
    try { host = new URL(url).hostname; } catch { return false; }
    const provider = routeProviderOf(host), sidecar = provider && this.sidecars.get(provider);
    return !!sidecar && (!sidecar.routed || sidecar.exited);
  }

  // Credentials for the sidecar's 407 challenge: only the exact loopback
  // host, port and realm of a routed sidecar, for one of its provider's hosts.
  credentials(auth: ProxyLogin, url: string): { username: string; password: string } | undefined {
    if (!auth.isProxy || auth.scheme.toLowerCase() !== 'basic' || auth.host !== '127.0.0.1') return undefined;
    let host: string;
    try { host = new URL(url).hostname; } catch { return undefined; }
    for (const provider of ROUTE_PROVIDERS) {
      const sidecar = this.sidecars.get(provider), credentials = sidecar?.credentials;
      if (sidecar && credentials && sidecar.routed && !sidecar.exited && sidecar.port === auth.port && credentials.realm === auth.realm &&
        routeProviderOf(host) === provider) return { username: credentials.username, password: credentials.password };
    }
    return undefined;
  }
}
