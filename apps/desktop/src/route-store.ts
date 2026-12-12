import { randomUUID } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_ROUTE_KINDS, AppRouteError, admitAppRoute, appKind, appRouteFromParsed, privateAppRouteConfiguration, validAppRouteName,
  type AppRouteFailure, type AppRouteKind } from '#shared/app-route-profile';
import { modelError, withHandle } from '#shared/app-model';
import { loadModel, type TachiaiModel } from './core.js';
import { syncDirectory, writeSynced } from './durable-file.js';
import { validRouteId } from './policy.js';

// publicKey: a non-secret key to match against the provider's list (WireGuard),
// derived here so the private key stays in this process; otherwise null.
export interface RouteSummary { id: string; name: string; kind: AppRouteKind; endpoint: string; publicKey: string | null }
// Main-process only. The configuration and transport never leave the main
// process except as the sidecar's stdin line. transport is the model's
// transport values (reveal_route_transport), null where the model refuses to
// run the stored route.
export interface RouteProfile { kind: AppRouteKind; configuration: string; transport: string | null }
// Main-process only, like RouteProfile.
export interface SavedRoute { id: string; name: string; kind: AppRouteKind; configuration: string; transport: string | null }

// The OS-backed string encryption the store needs. Electron's safeStorage
// provides it; tests substitute their own.
export interface RouteEncryption {
  available(): Promise<boolean>;
  encrypt(plaintext: string): Promise<Buffer>;
  decrypt(ciphertext: Buffer): Promise<string>;
}

export type RouteResult<T> = { ok: true; value: T } | { ok: false; category: AppRouteFailure };

// The shared model's route inventory document (#991). The former schema-1
// file is migrated from once (core-data-model.md "Migration").
const FILE = 'route-inventory.bin', FORMER = 'route-profiles.bin';
const fail = (category: AppRouteFailure): never => { throw new AppRouteError(category); };
type Inventory = ReturnType<TachiaiModel['routeInventoryEmpty']>;
const using = async <H extends { free(): void }, T>(handle: H, work: (handle: H) => Promise<T> | T): Promise<T> => {
  try { return await work(handle); } finally { handle.free(); }
};

// The model's canonical storage text, checked to read back as itself.
function storageText(model: TachiaiModel, inventory: Inventory): string {
  let bytes: Uint8Array;
  try { bytes = model.routeInventoryToStorageBytes(inventory); } catch { return fail('LIMIT'); }
  let again: Uint8Array | undefined;
  try {
    again = withHandle(model.routeInventoryFromStorageBytes(bytes.slice()), read => model.routeInventoryToStorageBytes(read));
    if (!Buffer.from(again!).equals(Buffer.from(bytes))) fail('STORAGE');
    return Buffer.from(bytes).toString('utf8');
  } catch { return fail('STORAGE'); } finally { bytes.fill(0); again?.fill(0); }
}
const parse = (model: TachiaiModel, text: string): Inventory => {
  const bytes = Buffer.from(text, 'utf8');
  try { return model.routeInventoryFromStorageBytes(bytes); } finally { bytes.fill(0); }
};
// The saved routes this build can show, in saved order; a kind it does not
// run stays stored, as on Android.
const summaries = (model: TachiaiModel, inventory: Inventory): RouteSummary[] => model.routeInventorySummaries(inventory).flatMap((summary: ReturnType<TachiaiModel['routeInventorySummaries']>[number]): RouteSummary[] => {
  const kind = appKind(model, summary.kind);
  return kind && summary.endpoint !== null ? [{ id: summary.id, name: summary.name, kind, endpoint: summary.endpoint, publicKey: summary.publicKey }] : [];
});

// Saved route profiles, encrypted with OS-backed storage in the profile
// directory. Operations run one at a time. If OS encryption is unavailable
// the routes are unavailable; they are never stored weakly.
export class RouteStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly directory: string;
  // offers(kind) says whether this build runs that kind; a route it cannot run
  // is not saved. model() supplies the shared data model (core.ts), which
  // keeps the inventory document.
  constructor(directory: string, private readonly encryption: RouteEncryption, private readonly changed: () => void,
    private readonly offers: (kind: AppRouteKind) => boolean = () => true, private readonly model: () => TachiaiModel = loadModel) {
    this.directory = directory; this.file = join(directory, FILE);
  }
  private run<T>(work: () => Promise<T>): Promise<RouteResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }),
      error => ({ ok: false as const, category: error instanceof AppRouteError ? error.category : 'STORAGE' as AppRouteFailure }));
    this.queue = next;
    return next;
  }
  private async decrypt(raw: Buffer, limit: number): Promise<string> {
    if (raw.byteLength > limit * 4 + 1024) fail('STORAGE');
    const plaintext = await this.encryption.decrypt(raw);
    if (Buffer.byteLength(plaintext, 'utf8') > limit) fail('STORAGE');
    return plaintext;
  }
  private async load(name: string): Promise<Buffer | undefined> {
    try { return await readFile(join(this.directory, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; return fail('STORAGE'); }
  }
  // Encrypts the text to a new file, verifies that it reads back, then
  // replaces the document with it.
  private async save(text: string): Promise<void> {
    if (!await this.encryption.available()) fail('STORAGE');
    const partial = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeSynced(partial, await this.encryption.encrypt(text));
      if (await this.decrypt(await readFile(partial), this.model().documentByteLimits().routeInventory) !== text) fail('STORAGE');
      await rename(partial, this.file);
    } catch {
      await rm(partial, { force: true }).catch(() => {});
      fail('STORAGE');
    }
  }
  // The stored inventory; the caller frees it. A former file is migrated
  // first: the document is written and verified before the former file is
  // deleted. A former file the model cannot migrate stays untouched and the
  // routes are unavailable.
  private async read(model: TachiaiModel): Promise<Inventory> {
    if (!await this.encryption.available()) fail('STORAGE');
    const raw = await this.load(FILE);
    if (raw) {
      // A former file left by an interrupted migration is already in the document.
      await syncDirectory(this.directory).then(() => rm(join(this.directory, FORMER), { force: true })).catch(() => {});
      try { return parse(model, await this.decrypt(raw, model.documentByteLimits().routeInventory)); } catch { return fail('STORAGE'); }
    }
    const former = await this.load(FORMER);
    if (!former) return model.routeInventoryEmpty();
    let inventory: Inventory;
    try {
      const plaintext = Buffer.from(await this.decrypt(former, model.modelLimits().routeImportLimit), 'utf8');
      try { inventory = model.migrateFromWebRouteInventory(plaintext); } finally { plaintext.fill(0); }
    } catch { return fail('STORAGE'); }
    try {
      await this.save(storageText(model, inventory));
      await syncDirectory(this.directory);
      await rm(join(this.directory, FORMER), { force: true });
    } catch { inventory.free(); return fail('STORAGE'); }
    return inventory;
  }
  private async write(model: TachiaiModel, updated: Inventory): Promise<RouteSummary[]> {
    await this.save(storageText(model, updated));
    try { this.changed(); } catch {}
    return summaries(model, updated);
  }
  // Runs `work` on the stored inventory and frees it.
  private withInventory<T>(work: (model: TachiaiModel, inventory: Inventory) => Promise<T> | T): Promise<RouteResult<T>> {
    return this.run(async () => { const model = this.model(); return using(await this.read(model), inventory => work(model, inventory)); });
  }
  // Whether `value` is a route name the store can save (the model's rule).
  validName(value: unknown): value is string { return validAppRouteName(this.model(), value); }
  list(): Promise<RouteResult<RouteSummary[]>> {
    return this.withInventory(summaries);
  }
  add(name: string, text: string): Promise<RouteResult<RouteSummary[]>> {
    return this.withInventory((model, previous) => {
      if (!validAppRouteName(model, name)) fail('NAME');
      // Admitted again here, for the kinds this build runs.
      const route = admitAppRoute(model, text, APP_ROUTE_KINDS.filter(kind => this.offers(kind)));
      const updated = withHandle(route, handle => {
        try { return model.routeInventoryAdd(previous, randomUUID(), name, handle); }
        catch (error) {
          const refused = modelError<{ error?: { path: string; reason: { kind: string } } }>(error, 'RecordError')?.error;
          return fail(refused?.reason.kind === 'tooMany' ? 'LIMIT' : refused?.path === 'name' ? 'NAME' : 'VALUE');
        }
      });
      return using(updated, next => this.write(model, next));
    });
  }
  remove(id: string): Promise<RouteResult<RouteSummary[]>> {
    return this.withInventory((model, previous) => {
      if (!validRouteId(id)) fail('MISSING');
      let updated: Inventory;
      try { updated = model.routeInventoryRemove(previous, id); } catch { return fail('MISSING'); }
      return using(updated, next => this.write(model, next));
    });
  }
  // The restored canonical route and the values its sidecar runs with, as
  // Android hands its engine (#1499).
  private static route(model: TachiaiModel, inventory: Inventory, id: string): RouteProfile {
    let route: ReturnType<TachiaiModel['routeInventoryRoute']>;
    try { route = model.routeInventoryRoute(inventory, id); } catch { return fail('MISSING'); }
    return withHandle(route, handle => { const found = appRouteFromParsed(model, handle);
      let transport: string | null;
      try { transport = model.revealRouteTransport(handle); } catch { transport = null; }
      return { kind: found.kind, configuration: privateAppRouteConfiguration(found), transport }; });
  }
  // For the route engine in this process only: every saved route with its
  // private configuration, in saved order.
  inventory(): Promise<RouteResult<SavedRoute[]>> {
    return this.withInventory((model, inventory) => summaries(model, inventory).map(({ id, name }) => ({ id, name, ...RouteStore.route(model, inventory, id) })));
  }
  // For the route sessions in this process only.
  profile(id: string): Promise<RouteResult<RouteProfile>> {
    return this.withInventory((model, inventory) => {
      if (!validRouteId(id)) fail('MISSING');
      return RouteStore.route(model, inventory, id);
    });
  }
}
