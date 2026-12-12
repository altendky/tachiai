import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { APP_ROUTE_KINDS, type AppRouteKind } from '#shared/app-route-profile';
import type { RouteSidecarRecord, RouteTransportLimits } from '../../../build/core/node/tachiai_core_web.js';

// The waits on a route process and the process's own bounds are the shared
// core's route_transport_limits: readyMs above the native startup, applyMs
// for a --kinds report, stopMs above the cleanup. The process receives them
// in its configuration line. An update's acknowledgement waits the caller's
// bound, the core's route install bound (#1498).
const LINE_LIMIT = 4096;

// A fresh local proxy credential, checked against the core's grammar for the
// route processes' credentials (route_credential_valid).
export const routeCredential = (valid: (value: string) => boolean) => {
  const value = randomBytes(24).toString('base64url');
  if (!valid(value)) throw Error('Invalid credential');
  return value;
};

// Windows needs SYSTEMROOT (and WINDIR) for networking; nothing else is
// passed, so no proxy, credential or debug variable reaches a route process.
const ENVIRONMENT = ['SYSTEMROOT', 'WINDIR'];
export function routeEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] =>
    ENVIRONMENT.includes(entry[0].toUpperCase()) && typeof entry[1] === 'string'));
}

// The kinds a route-sidecar build runs, from its "--kinds" report: none when
// the binary is missing, fails or answers with anything unexpected.
export function routeKinds(path: string | undefined, limits: RouteTransportLimits): Promise<AppRouteKind[]> {
  if (!path || !existsSync(path)) return Promise.resolve([]);
  return new Promise(resolve => {
    try {
      execFile(path, ['--kinds'], { env: routeEnvironment(), timeout: limits.applyMs, maxBuffer: LINE_LIMIT, windowsHide: true },
        (error, stdout) => resolve(error ? [] : parseRouteKinds(stdout)));
    } catch { resolve([]); }
  });
}

export function parseRouteKinds(text: string): AppRouteKind[] {
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join(',') !== 'kinds') return [];
    const kinds = (value as { kinds: unknown }).kinds;
    if (!Array.isArray(kinds) || kinds.length > APP_ROUTE_KINDS.length || new Set(kinds).size !== kinds.length ||
      !kinds.every(kind => (APP_ROUTE_KINDS as readonly unknown[]).includes(kind))) return [];
    return kinds as AppRouteKind[];
  } catch { return []; }
}

export interface ProxyCredentials { username: string; password: string; realm: string }
export const freshCredentials = (valid: (value: string) => boolean): ProxyCredentials =>
  ({ username: routeCredential(valid), password: routeCredential(valid), realm: routeCredential(valid) });

// One owned route-engine process (route-sidecar or route-dispatcher): one
// private configuration line on stdin, kept open as the ownership signal;
// stdout carries only phase records. Nothing it prints reaches a log.
export class RouteProcess {
  port?: number;
  exited = false;
  stopping = false;
  readonly exit: Promise<void>;
  private readonly child: ChildProcess;
  private readonly acks = new Map<number, (applied: boolean) => void>();
  private markExit!: () => void;
  private constructor(path: string, private readonly limits: RouteTransportLimits, private readonly ended: () => void) {
    this.exit = new Promise(resolve => { this.markExit = resolve; });
    // Only what the OS needs to start a process, and stderr is discarded.
    this.child = spawn(path, [], { stdio: ['pipe', 'pipe', 'ignore'], env: routeEnvironment(), windowsHide: true });
  }

  // Starts the process and resolves once it reports ready, or undefined.
  // `parse` reads one stdout line: the shared core's route_sidecar_record.
  static async start(path: string | undefined, configuration: object, limits: RouteTransportLimits, ended: () => void,
    parse: (line: string) => RouteSidecarRecord | null): Promise<RouteProcess | undefined> {
    if (!path || !existsSync(path)) return undefined;
    let owned: RouteProcess;
    try { owned = new RouteProcess(path, limits, ended); } catch { return undefined; }
    return await owned.run({ ...configuration, limits }, parse) ? owned : (await owned.stop(), undefined);
  }

  private run(configuration: object, parse: (line: string) => RouteSidecarRecord | null): Promise<boolean> {
    return new Promise(resolve => {
      let phase: 'input' | 'starting' | 'ready' | 'failed' = 'input', buffer = '';
      const timer = setTimeout(() => fail(), this.limits.readyMs);
      const fail = () => { if (phase !== 'ready') resolve(false); phase = 'failed'; clearTimeout(timer); void this.stop(); };
      const finished = () => {
        if (this.exited) return;
        this.exited = true; this.stopping = true; clearTimeout(timer);
        if (phase !== 'ready') resolve(false);
        for (const ack of this.acks.values()) ack(false);
        this.acks.clear(); this.markExit(); this.ended();
      };
      // A process that never started emits only "error".
      this.child.on('error', () => { fail(); if (this.child.pid === undefined) finished(); });
      this.child.on('exit', finished);
      this.child.stdin!.on('error', () => {});
      this.child.stdout!.setEncoding('utf8');
      this.child.stdout!.on('data', (chunk: string) => {
        if (phase === 'failed') return;
        buffer += chunk;
        if (buffer.length > LINE_LIMIT) { fail(); return; }
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const record = parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
          if (record?.kind === 'starting' && phase === 'input') phase = 'starting';
          else if (record?.kind === 'ready' && phase === 'starting') { phase = 'ready'; clearTimeout(timer); this.port = record.port; resolve(true); }
          else if (record?.kind === 'applied' && phase === 'ready' && this.acks.has(record.revision)) {
            this.acks.get(record.revision)!(true); this.acks.delete(record.revision);
          } else { fail(); return; }
        }
      });
      this.child.stdin!.write(JSON.stringify(configuration) + '\n');
    });
  }

  // Sends one update line and waits at most `timeoutMs` for its
  // acknowledgement.
  apply(revision: number, update: object, timeoutMs: number): Promise<boolean> {
    if (this.exited || this.stopping) return Promise.resolve(false);
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.acks.delete(revision); resolve(false); }, timeoutMs);
      this.acks.set(revision, applied => { clearTimeout(timer); resolve(applied); });
      try { this.child.stdin!.write(JSON.stringify(update) + '\n'); } catch { this.acks.get(revision)?.(false); this.acks.delete(revision); }
    });
  }

  // Asks it to stop, closes stdin, and kills it if it has not exited in time.
  stop(): Promise<void> {
    this.stopping = true;
    if (!this.exited) {
      try { this.child.stdin?.end('stop\n'); } catch {}
      const kill = setTimeout(() => { if (!this.exited) this.child.kill('SIGKILL'); }, this.limits.stopMs);
      void this.exit.then(() => clearTimeout(kill));
    }
    return this.exit;
  }

  kill(): void { if (!this.exited) this.child.kill('SIGKILL'); }
  get pid(): number | undefined { return this.child.pid; }
}
