import { admitAppRoute, appKind, appRouteFromParsed, failAppRoute, privateAppRouteConfiguration, validAppRouteName,
  type AppRouteImport, type AppRouteKind } from './app-route-profile';
import { canonicalUuid, modelError, withHandle, type TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';

// publicKey: a non-secret key to match against the provider's list (WireGuard), or null.
export interface AppRouteSummary { id: string; name: string; kind: AppRouteKind; endpoint: string; publicKey: string | null }
type Inventory = ReturnType<TachiaiModel['routeInventoryEmpty']>;
interface Envelope { schema: 1; revision: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }
interface KeyEntry { schema: 1; id: string; key: CryptoKey }
// `revision` names the stored inventory record (null while there is none).
interface Snapshot { inventory: Inventory; revision: string | null; key?: KeyEntry }
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length &&
  Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key)) &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
function storageError(): never { return failAppRoute('STORAGE'); }
const encode = (value: string) => new TextEncoder().encode(value);
// The shared model's route inventory document (#991), under its own key and
// label; the former schema-1 record is migrated from once.
const RECORD = 'model-inventory', FORMER = 'inventory';
const LABEL = 'tachiai-route-inventory-v1', FORMER_LABEL = 'tachiai-route-profiles-v1';
// The model's largest inventory document (eight 8 KiB profiles, escaped).
const DOCUMENT_LIMIT = 256 * 1024, FORMER_LIMIT = 8192;
const aad = (label: string, revision: string) => encode(label + ':' + location.origin + ':' + revision);
// Runs asynchronous `work` with an opaque handle and frees it afterwards.
async function using<H extends { free(): void }, T>(handle: H, work: (handle: H) => Promise<T>): Promise<T> {
  try { return await work(handle); } finally { handle.free(); }
}

function keyEntry(model: TachiaiModel, value: unknown): KeyEntry {
  if (!exact(value, ['schema', 'id', 'key']) || value.schema !== 1 || !canonicalUuid(model, value.id) || !(value.key instanceof CryptoKey) ||
    value.key.type !== 'secret' || value.key.extractable || value.key.algorithm.name !== 'AES-GCM' ||
    (value.key.algorithm as AesKeyAlgorithm).length !== 256 || [...value.key.usages].sort().join(',') !== 'decrypt,encrypt') storageError();
  return value as unknown as KeyEntry;
}
function envelope(model: TachiaiModel, value: unknown, limit: number): Envelope {
  if (!exact(value, ['schema', 'revision', 'iv', 'ciphertext']) || value.schema !== 1 || !canonicalUuid(model, value.revision) ||
    !(value.iv instanceof ArrayBuffer) || value.iv.byteLength !== 12 || !(value.ciphertext instanceof ArrayBuffer) ||
    value.ciphertext.byteLength < 16 || value.ciphertext.byteLength > limit + 16) storageError();
  return value as unknown as Envelope;
}
async function decrypt(key: KeyEntry, record: Envelope, label: string, limit: number): Promise<Uint8Array> {
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv,
    additionalData: aad(label, record.revision), tagLength: 128 }, key.key, record.ciphertext));
  if (plaintext.byteLength > limit) { plaintext.fill(0); storageError(); }
  return plaintext;
}
// Encrypts `plaintext` as a new revision and zero-fills it.
async function seal(key: KeyEntry, plaintext: Uint8Array<ArrayBuffer>): Promise<Envelope> {
  const revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(LABEL, revision), tagLength: 128 }, key.key, plaintext);
    return { schema: 1, revision, iv: iv.buffer, ciphertext };
  } catch { storageError(); } finally { plaintext.fill(0); }
}
// The model's canonical storage plaintext, checked to read back as itself.
function storageBytes(model: TachiaiModel, inventory: Inventory): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = model.routeInventoryToStorageBytes(inventory) as Uint8Array<ArrayBuffer>; } catch { failAppRoute('LIMIT'); }
  let again: Uint8Array | undefined;
  try {
    again = withHandle(model.routeInventoryFromStorageBytes(bytes.slice()), read => model.routeInventoryToStorageBytes(read));
    if (again.length !== bytes.length || again.some((byte, position) => byte !== bytes[position])) storageError();
  } catch { bytes.fill(0); storageError(); } finally { again?.fill(0); }
  return bytes;
}
// The profiles this version can show, in saved order; a kind it does not
// run stays stored, as on Android.
function summaries(model: TachiaiModel, inventory: Inventory): AppRouteSummary[] {
  return model.routeInventorySummaries(inventory).flatMap(summary => {
    const kind = appKind(model, summary.kind);
    return kind && summary.endpoint !== null ? [{ id: summary.id, name: summary.name, kind, endpoint: summary.endpoint, publicKey: summary.publicKey }] : [];
  });
}
type Raw = { record?: Envelope; former?: Envelope; key?: KeyEntry };

// This is origin-local browser storage, not an OS-protected keystore. A
// nonextractable key separates ciphertext from ordinary database inspection;
// trusted code executing in this same origin can still use that key.
export class AppRouteStore {
  private readonly database: Promise<IDBDatabase>;
  private readonly listeners = new Set<() => void>();
  private readonly channel?: BroadcastChannel;
  private closed = false;
  private closing?: Promise<void>;
  private readonly focused = () => this.notify(false);
  constructor() {
    this.database = new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-route-profiles', 1); let settled = false;
      open.onupgradeneeded = () => { open.result.createObjectStore('profiles'); open.result.createObjectStore('keys'); };
      open.onerror = open.onblocked = () => { if (!settled) { settled = true; reject(new Error('Saved routes unavailable.')); } };
      open.onsuccess = () => {
        const db = open.result;
        if (settled) { db.close(); return; }
        settled = true;
        if ([...db.objectStoreNames].sort().join(',') !== 'keys,profiles') { db.close(); reject(new Error('Saved routes unavailable.')); return; }
        db.onversionchange = () => db.close(); resolve(db);
      };
    });
    void this.database.catch(() => {});
    try {
      this.channel = new BroadcastChannel('tachiai-route-profiles-v1');
      this.channel.onmessage = event => { if (event.origin === location.origin && event.data === 'changed') this.notify(false); };
    } catch { /* Explicit reads and focus still verify the durable record. */ }
    window.addEventListener('focus', this.focused);
  }
  private notify(broadcast: boolean) {
    if (this.closed) return;
    for (const listener of this.listeners) { try { listener(); } catch {} }
    if (broadcast) { try { this.channel?.postMessage('changed'); } catch {} }
  }
  subscribe(changed: () => void): () => void {
    if (this.closed) storageError(); this.listeners.add(changed); return () => { this.listeners.delete(changed); };
  }
  private async raw(): Promise<Raw> {
    if (this.closed) storageError();
    try {
      const model = await loadAppModel(), db = await this.database;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['profiles', 'keys'], 'readonly'), profiles = tx.objectStore('profiles');
        const record = profiles.get(RECORD), former = profiles.get(FORMER), key = tx.objectStore('keys').get('origin-key');
        tx.onabort = tx.onerror = () => reject(new Error('Saved routes unavailable.'));
        tx.oncomplete = () => { try {
          const saved = record.result === undefined ? undefined : envelope(model, record.result, DOCUMENT_LIMIT);
          const old = saved || former.result === undefined ? undefined : envelope(model, former.result, FORMER_LIMIT);
          const owner = key.result === undefined ? undefined : keyEntry(model, key.result);
          if ((saved || old) && !owner) storageError(); resolve({ record: saved, former: old, key: owner });
        } catch { reject(new Error('Saved routes unavailable.')); } };
      });
    } catch { storageError(); }
  }
  // The stored inventory; the caller frees it. A former record is migrated
  // first (core-data-model.md "Migration"): the document is checked to read
  // back as itself, then written in the transaction that deletes the former
  // record. A former record the model cannot migrate stays untouched and the
  // routes are unreadable.
  private async read(model: TachiaiModel, retry = true): Promise<Snapshot> {
    const value = await this.raw();
    if (value.record) {
      let plaintext: Uint8Array | undefined;
      try {
        plaintext = await decrypt(value.key!, value.record, LABEL, DOCUMENT_LIMIT);
        return { inventory: model.routeInventoryFromStorageBytes(plaintext), revision: value.record.revision, key: value.key };
      } catch { storageError(); } finally { plaintext?.fill(0); }
    }
    if (!value.former) return { inventory: model.routeInventoryEmpty(), revision: null, key: value.key };
    let inventory: Inventory;
    {
      let plaintext: Uint8Array | undefined;
      try {
        plaintext = await decrypt(value.key!, value.former, FORMER_LABEL, FORMER_LIMIT);
        inventory = model.migrateFromWebRouteInventory(plaintext);
      } catch { storageError(); } finally { plaintext?.fill(0); }
    }
    let moved = false, sealed: Envelope | undefined;
    try {
      sealed = await seal(value.key!, storageBytes(model, inventory));
      const db = await this.database;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['profiles', 'keys'], 'readwrite'), profiles = tx.objectStore('profiles');
        const record = profiles.get(RECORD), former = profiles.get(FORMER), key = tx.objectStore('keys').get('origin-key'); let wrote = false;
        const ready = () => { if ([record, former, key].some(request => request.readyState !== 'done')) return;
          try {
            // Another tab migrated, or the former record changed: read again.
            if (record.result !== undefined || former.result === undefined ||
              envelope(model, former.result, FORMER_LIMIT).revision !== value.former!.revision || keyEntry(model, key.result).id !== value.key!.id) { tx.abort(); return; }
            profiles.put(sealed, RECORD); profiles.delete(FORMER); wrote = true;
          } catch { tx.abort(); }
        };
        record.onsuccess = former.onsuccess = key.onsuccess = ready;
        // Moved only once the transaction has committed.
        tx.oncomplete = () => { moved = wrote; resolve(); }; tx.onabort = tx.onerror = () => reject(new Error('Saved routes unavailable.'));
      });
    } catch (error) { if (!sealed) { inventory.free(); throw error; } }
    if (!moved) { inventory.free(); if (!retry) storageError(); return this.read(model, false); }
    return { inventory, revision: sealed!.revision, key: value.key };
  }
  private async ensureKey(): Promise<KeyEntry> {
    try {
      const model = await loadAppModel();
      const fresh: KeyEntry = { schema: 1, id: crypto.randomUUID(),
        key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
      if (this.closed) storageError(); const db = await this.database;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['keys', 'profiles'], 'readwrite'), keys = tx.objectStore('keys'), profiles = tx.objectStore('profiles');
        const existing = keys.get('origin-key'), record = profiles.get(RECORD), former = profiles.get(FORMER); let chosen: KeyEntry;
        const ready = () => { if ([existing, record, former].some(request => request.readyState !== 'done')) return;
          try {
            if (existing.result !== undefined) chosen = keyEntry(model, existing.result);
            else { if (record.result !== undefined || former.result !== undefined) storageError(); chosen = fresh; keys.put(fresh, 'origin-key'); }
          } catch { tx.abort(); }
        };
        existing.onsuccess = record.onsuccess = former.onsuccess = ready;
        tx.oncomplete = () => resolve(chosen); tx.onabort = tx.onerror = () => reject(new Error('Saved routes unavailable.'));
      });
    } catch { storageError(); }
  }
  private async write(model: TachiaiModel, previous: Snapshot, updated: Inventory): Promise<AppRouteSummary[]> {
    const bytes = storageBytes(model, updated);
    let key: KeyEntry;
    try { key = previous.key ?? await this.ensureKey(); } catch (error) { bytes.fill(0); throw error; }
    const sealed = await seal(key, bytes);
    let conflict = false;
    try {
      if (this.closed) storageError(); const db = await this.database;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['profiles', 'keys'], 'readwrite'), profiles = tx.objectStore('profiles');
        const actual = profiles.get(RECORD), actualKey = tx.objectStore('keys').get('origin-key');
        const ready = () => { if (actual.readyState !== 'done' || actualKey.readyState !== 'done') return;
          try {
            const actualRevision = actual.result === undefined ? null : envelope(model, actual.result, DOCUMENT_LIMIT).revision;
            if (actualRevision !== previous.revision || keyEntry(model, actualKey.result).id !== key.id) { conflict = true; tx.abort(); return; }
            profiles.put(sealed, RECORD);
          } catch { tx.abort(); }
        };
        actual.onsuccess = actualKey.onsuccess = ready;
        tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(new Error('Saved routes unavailable.'));
      });
    } catch { if (conflict) failAppRoute('CONFLICT'); storageError(); }
    this.notify(true); return summaries(model, updated);
  }
  // Runs `work` on the stored inventory and frees it.
  private async withInventory<T>(work: (model: TachiaiModel, snapshot: Snapshot) => Promise<T> | T): Promise<T> {
    const model = await loadAppModel(), snapshot = await this.read(model);
    return using(snapshot.inventory, async () => work(model, snapshot));
  }
  // The model checks the stored record's ids, so it loads before the read.
  async summaries(): Promise<AppRouteSummary[]> {
    const value = await this.raw(); if (!value.record && !value.former) return [];
    return this.withInventory((model, snapshot) => summaries(model, snapshot.inventory));
  }
  async selected(id: string): Promise<AppRouteImport> {
    if (!canonicalUuid(await loadAppModel(), id)) failAppRoute('MISSING');
    return this.withInventory((model, snapshot) => {
      let route: ReturnType<TachiaiModel['routeInventoryRoute']>;
      try { route = model.routeInventoryRoute(snapshot.inventory, id); } catch { failAppRoute('MISSING'); }
      return withHandle(route, handle => appRouteFromParsed(model, handle));
    });
  }
  async add(name: string, imported: AppRouteImport): Promise<AppRouteSummary[]> {
    return this.withInventory((model, previous) => {
      if (!validAppRouteName(model, name)) failAppRoute('NAME');
      const updated = withHandle(admitAppRoute(model, privateAppRouteConfiguration(imported)), route => {
        const info = model.parsedRouteInfo(route);
        if (appKind(model, info.kind) !== imported.kind || info.endpoint !== imported.endpoint) failAppRoute('VALUE');
        try { return model.routeInventoryAdd(previous.inventory, crypto.randomUUID(), name, route); }
        catch (error) {
          const refused = modelError<{ error?: { path: string; reason: { kind: string } } }>(error, 'RecordError')?.error;
          return failAppRoute(refused?.reason.kind === 'tooMany' ? 'LIMIT' : refused?.path === 'name' ? 'NAME' : 'VALUE');
        }
      });
      return using(updated, next => this.write(model, previous, next));
    });
  }
  async remove(id: string): Promise<AppRouteSummary[]> {
    if (!canonicalUuid(await loadAppModel(), id)) failAppRoute('MISSING');
    return this.withInventory((model, previous) => {
      let updated: Inventory;
      try { updated = model.routeInventoryRemove(previous.inventory, id); } catch { failAppRoute('MISSING'); }
      return using(updated, next => this.write(model, previous, next));
    });
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true; this.listeners.clear(); window.removeEventListener('focus', this.focused); this.channel?.close();
      this.closing = this.database.then(db => db.close());
    }
    return this.closing;
  }
}
