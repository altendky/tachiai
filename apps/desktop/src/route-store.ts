import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_ROUTE_KINDS, AppRouteError, parseAppRoute, privateAppRouteConfiguration, restoreAppRoute, type AppRouteFailure,
  type AppRouteKind } from '#shared/app-route-profile';
import { loadModel, type TachiaiModel } from './core.js';
import { ROUTE_TEXT_LIMIT, validRouteId, validRouteName } from './policy.js';

// publicKey: a non-secret key to match against the provider's list (WireGuard),
// derived here so the private key stays in this process; otherwise null.
export interface RouteSummary { id: string; name: string; kind: AppRouteKind; endpoint: string; publicKey: string | null }
// Main-process only. The configuration never leaves the main process except
// as the sidecar's stdin line.
export interface RouteProfile { kind: AppRouteKind; configuration: string }
interface Entry { id: string; name: string; kind: AppRouteKind; configuration: string }
// Main-process only, like RouteProfile.
export type SavedRoute = Entry;

// The OS-backed string encryption the store needs. Electron's safeStorage
// provides it; tests substitute their own.
export interface RouteEncryption {
  available(): Promise<boolean>;
  encrypt(plaintext: string): Promise<Buffer>;
  decrypt(ciphertext: Buffer): Promise<string>;
}

export type RouteResult<T> = { ok: true; value: T } | { ok: false; category: AppRouteFailure };

const MAXIMUM_ROUTES = 8;
const FILE = 'route-profiles.bin';
const fail = (category: AppRouteFailure): never => { throw new AppRouteError(category); };

// A stored profile must restore as its kind (parse rules only, as Android);
// it is kept as stored, not required to equal the parser's canonical output.
function entries(model: TachiaiModel, value: unknown): Entry[] {
  const record = value as { schema?: unknown; entries?: unknown };
  if (!record || typeof record !== 'object' || Object.keys(record).sort().join(',') !== 'entries,schema' || record.schema !== 1 ||
    !Array.isArray(record.entries) || record.entries.length > MAXIMUM_ROUTES) fail('STORAGE');
  const found = (record.entries as unknown[]).map(raw => {
    const item = raw as Record<string, unknown>;
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'configuration,id,kind,name' ||
      !validRouteId(item.id) || !validRouteName(item.name) || !(APP_ROUTE_KINDS as readonly unknown[]).includes(item.kind) ||
      typeof item.configuration !== 'string') fail('STORAGE');
    restoreAppRoute(model, item.kind as AppRouteKind, item.configuration as string);
    return { id: item.id as string, name: item.name as string, kind: item.kind as AppRouteKind, configuration: item.configuration as string };
  });
  if (new Set(found.map(entry => entry.id)).size !== found.length) fail('STORAGE');
  return found;
}

const summaries = (model: TachiaiModel, value: readonly Entry[]): RouteSummary[] => value.map(entry => {
  const profile = restoreAppRoute(model, entry.kind, entry.configuration);
  return { id: entry.id, name: entry.name, kind: entry.kind, endpoint: profile.endpoint, publicKey: profile.publicKey };
});

// Saved route profiles, encrypted with OS-backed storage in the profile
// directory. Operations run one at a time. If OS encryption is unavailable
// the routes are unavailable; they are never stored weakly.
export class RouteStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  // offers(kind) says whether this build runs that kind; a route it cannot run
  // is not saved. model() supplies the shared data model (core.ts), which
  // parses and restores the profiles.
  constructor(directory: string, private readonly encryption: RouteEncryption, private readonly changed: () => void,
    private readonly offers: (kind: AppRouteKind) => boolean = () => true, private readonly model: () => TachiaiModel = loadModel) {
    this.file = join(directory, FILE);
  }
  private run<T>(work: () => Promise<T>): Promise<RouteResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }),
      error => ({ ok: false as const, category: error instanceof AppRouteError ? error.category : 'STORAGE' as AppRouteFailure }));
    this.queue = next;
    return next;
  }
  private async read(): Promise<Entry[]> {
    if (!await this.encryption.available()) fail('STORAGE');
    let raw: Buffer;
    try { raw = await readFile(this.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; fail('STORAGE'); }
    try {
      if (raw!.byteLength > ROUTE_TEXT_LIMIT * 4) fail('STORAGE');
      const plaintext = await this.encryption.decrypt(raw!);
      if (Buffer.byteLength(plaintext, 'utf8') > ROUTE_TEXT_LIMIT) fail('STORAGE');
      return entries(this.model(), JSON.parse(plaintext));
    } catch { fail('STORAGE'); }
    return [];
  }
  private async write(updated: Entry[]): Promise<RouteSummary[]> {
    const plaintext = JSON.stringify({ schema: 1, entries: updated });
    if (updated.length > MAXIMUM_ROUTES || Buffer.byteLength(plaintext, 'utf8') > ROUTE_TEXT_LIMIT) fail('LIMIT');
    if (!await this.encryption.available()) fail('STORAGE');
    const partial = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(partial, await this.encryption.encrypt(plaintext), { mode: 0o600, flag: 'wx' });
      await rename(partial, this.file);
    } catch {
      await rm(partial, { force: true }).catch(() => {});
      fail('STORAGE');
    }
    try { this.changed(); } catch {}
    return summaries(this.model(), updated);
  }
  list(): Promise<RouteResult<RouteSummary[]>> {
    return this.run(async () => { const found = await this.read(); return found.length ? summaries(this.model(), found) : []; });
  }
  add(name: string, text: string): Promise<RouteResult<RouteSummary[]>> {
    return this.run(async () => {
      if (!validRouteName(name)) fail('NAME');
      // Admitted again here, for the kinds this build runs: the stored text is
      // the model's canonical output.
      const profile = parseAppRoute(this.model(), text, APP_ROUTE_KINDS.filter(kind => this.offers(kind)));
      const configuration = privateAppRouteConfiguration(profile);
      const previous = await this.read();
      if (previous.length >= MAXIMUM_ROUTES) fail('LIMIT');
      return this.write([...previous, { id: randomUUID(), name, kind: profile.kind, configuration }]);
    });
  }
  remove(id: string): Promise<RouteResult<RouteSummary[]>> {
    return this.run(async () => {
      if (!validRouteId(id)) fail('MISSING');
      const previous = await this.read();
      if (!previous.some(entry => entry.id === id)) fail('MISSING');
      return this.write(previous.filter(entry => entry.id !== id));
    });
  }
  // For the route engine in this process only: every saved route with its
  // private configuration, in saved order.
  inventory(): Promise<RouteResult<SavedRoute[]>> {
    return this.run(async () => (await this.read()).map(entry => ({ ...entry })));
  }
  // For the route sessions in this process only.
  profile(id: string): Promise<RouteResult<RouteProfile>> {
    return this.run(async () => {
      const found = validRouteId(id) ? (await this.read()).find(entry => entry.id === id) : undefined;
      if (!found) fail('MISSING');
      // The restored canonical configuration, as Android hands its engine.
      return { kind: found!.kind, configuration: privateAppRouteConfiguration(restoreAppRoute(this.model(), found!.kind, found!.configuration)) };
    });
  }
}
