import { APP_ROUTE_KINDS, APP_ROUTE_LIMIT, AppRouteImport, failAppRoute, parseAppRoute, privateAppRouteConfiguration, restoreAppRoute,
  validAppRouteName, type AppRouteKind } from './app-route-profile';
import type { TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';

// publicKey: a non-secret key to match against the provider's list (WireGuard), or null.
export interface AppRouteSummary { id: string; name: string; kind: AppRouteKind; endpoint: string; publicKey: string | null }
interface Entry { id: string; name: string; kind: AppRouteKind; configuration: string }
interface Envelope { schema: 1; revision: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }
interface KeyEntry { schema: 1; id: string; key: CryptoKey }
interface Snapshot { entries: Entry[]; revision: string | null; key?: KeyEntry }
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length &&
  Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key)) &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
function storageError(): never { return failAppRoute('STORAGE'); }
const encode = (value: string) => new TextEncoder().encode(value);
const aad = (revision: string) => encode('tachiai-route-profiles-v1:' + location.origin + ':' + revision);

function keyEntry(value: unknown): KeyEntry {
  if (!exact(value, ['schema', 'id', 'key']) || value.schema !== 1 || !uuid(value.id) || !(value.key instanceof CryptoKey) ||
    value.key.type !== 'secret' || value.key.extractable || value.key.algorithm.name !== 'AES-GCM' ||
    (value.key.algorithm as AesKeyAlgorithm).length !== 256 || [...value.key.usages].sort().join(',') !== 'decrypt,encrypt') storageError();
  return value as unknown as KeyEntry;
}
function envelope(value: unknown): Envelope {
  if (!exact(value, ['schema', 'revision', 'iv', 'ciphertext']) || value.schema !== 1 || !uuid(value.revision) ||
    !(value.iv instanceof ArrayBuffer) || value.iv.byteLength !== 12 || !(value.ciphertext instanceof ArrayBuffer) ||
    value.ciphertext.byteLength < 16 || value.ciphertext.byteLength > APP_ROUTE_LIMIT + 16) storageError();
  return value as unknown as Envelope;
}
// A stored profile must restore as its kind (parse rules only, as Android);
// it is kept as stored, not required to equal the parser's canonical output.
function entries(model: TachiaiModel, value: unknown): Entry[] {
  if (!exact(value, ['schema', 'entries']) || value.schema !== 1 || !Array.isArray(value.entries) || value.entries.length > 8) storageError();
  const found = value.entries.map(raw => {
    if (!exact(raw, ['id', 'name', 'kind', 'configuration']) || !uuid(raw.id) || !validAppRouteName(raw.name) ||
      !(APP_ROUTE_KINDS as readonly unknown[]).includes(raw.kind) || typeof raw.configuration !== 'string') storageError();
    restoreAppRoute(model, raw.kind as AppRouteKind, raw.configuration);
    return { id: raw.id, name: raw.name, kind: raw.kind as AppRouteKind, configuration: raw.configuration };
  });
  if (new Set(found.map(entry => entry.id)).size !== found.length) storageError();
  return found;
}
// The model loads only when there is a saved route to read.
async function summaries(value: Entry[]): Promise<AppRouteSummary[]> {
  if (!value.length) return [];
  const model = await loadAppModel();
  return value.map(entry => {
    const profile = restoreAppRoute(model, entry.kind, entry.configuration);
    return { id: entry.id, name: entry.name, kind: entry.kind, endpoint: profile.endpoint, publicKey: profile.publicKey };
  });
}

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
  private async raw(): Promise<{ record?: Envelope; key?: KeyEntry }> {
    if (this.closed) storageError();
    try {
      const db = await this.database;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['profiles', 'keys'], 'readonly'), record = tx.objectStore('profiles').get('inventory'), key = tx.objectStore('keys').get('origin-key');
        tx.onabort = tx.onerror = () => reject(new Error('Saved routes unavailable.'));
        tx.oncomplete = () => { try {
          const saved = record.result === undefined ? undefined : envelope(record.result);
          const owner = key.result === undefined ? undefined : keyEntry(key.result);
          if (saved && !owner) storageError(); resolve({ record: saved, key: owner });
        } catch { reject(new Error('Saved routes unavailable.')); } };
      });
    } catch { storageError(); }
  }
  private async read(): Promise<Snapshot> {
    const value = await this.raw(); if (!value.record) return { entries: [], revision: null, key: value.key };
    try {
      const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: value.record.iv,
        additionalData: aad(value.record.revision), tagLength: 128 }, value.key!.key, value.record.ciphertext);
      if (plaintext.byteLength > APP_ROUTE_LIMIT) storageError();
      const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
      return { entries: entries(await loadAppModel(), json), revision: value.record.revision, key: value.key };
    } catch { storageError(); }
  }
  private async ensureKey(): Promise<KeyEntry> {
    try {
      const fresh: KeyEntry = { schema: 1, id: crypto.randomUUID(),
        key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
      if (this.closed) storageError(); const db = await this.database;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['keys', 'profiles'], 'readwrite'), keys = tx.objectStore('keys');
        const existing = keys.get('origin-key'), record = tx.objectStore('profiles').get('inventory'); let chosen: KeyEntry;
        const ready = () => { if (existing.readyState !== 'done' || record.readyState !== 'done') return;
          try {
            if (existing.result !== undefined) chosen = keyEntry(existing.result);
            else { if (record.result !== undefined) storageError(); chosen = fresh; keys.put(fresh, 'origin-key'); }
          } catch { tx.abort(); }
        };
        existing.onsuccess = record.onsuccess = ready;
        tx.oncomplete = () => resolve(chosen); tx.onabort = tx.onerror = () => reject(new Error('Saved routes unavailable.'));
      });
    } catch { storageError(); }
  }
  private async write(previous: Snapshot, updated: Entry[]): Promise<AppRouteSummary[]> {
    const plaintext = encode(JSON.stringify({ schema: 1, entries: updated }));
    if (updated.length > 8 || plaintext.byteLength > APP_ROUTE_LIMIT) failAppRoute('LIMIT');
    const key = previous.key ?? await this.ensureKey(), revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
    let ciphertext: ArrayBuffer;
    try { ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(revision), tagLength: 128 }, key.key, plaintext); }
    catch { storageError(); }
    let conflict = false;
    try {
      if (this.closed) storageError(); const db = await this.database;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['profiles', 'keys'], 'readwrite'), profiles = tx.objectStore('profiles');
        const actual = profiles.get('inventory'), actualKey = tx.objectStore('keys').get('origin-key');
        const ready = () => { if (actual.readyState !== 'done' || actualKey.readyState !== 'done') return;
          try {
            const actualRevision = actual.result === undefined ? null : envelope(actual.result).revision;
            if (actualRevision !== previous.revision || keyEntry(actualKey.result).id !== key.id) { conflict = true; tx.abort(); return; }
            profiles.put({ schema: 1, revision, iv: iv.buffer, ciphertext }, 'inventory');
          } catch { tx.abort(); }
        };
        actual.onsuccess = actualKey.onsuccess = ready;
        tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(new Error('Saved routes unavailable.'));
      });
    } catch { if (conflict) failAppRoute('CONFLICT'); storageError(); }
    this.notify(true); return summaries(updated);
  }
  async summaries(): Promise<AppRouteSummary[]> { return summaries((await this.read()).entries); }
  async selected(id: string): Promise<AppRouteImport> {
    if (!uuid(id)) failAppRoute('MISSING'); const found = (await this.read()).entries.find(entry => entry.id === id);
    if (!found) failAppRoute('MISSING'); return restoreAppRoute(await loadAppModel(), found.kind, found.configuration);
  }
  async add(name: string, imported: AppRouteImport): Promise<AppRouteSummary[]> {
    if (!validAppRouteName(name)) failAppRoute('NAME');
    const profile = parseAppRoute(await loadAppModel(), privateAppRouteConfiguration(imported));
    if (profile.kind !== imported.kind || profile.endpoint !== imported.endpoint) failAppRoute('VALUE');
    const previous = await this.read(); if (previous.entries.length >= 8) failAppRoute('LIMIT');
    return this.write(previous, [...previous.entries, { id: crypto.randomUUID(), name, kind: profile.kind, configuration: privateAppRouteConfiguration(profile) }]);
  }
  async remove(id: string): Promise<AppRouteSummary[]> {
    if (!uuid(id)) failAppRoute('MISSING'); const previous = await this.read();
    if (!previous.entries.some(entry => entry.id === id)) failAppRoute('MISSING');
    return this.write(previous, previous.entries.filter(entry => entry.id !== id));
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true; this.listeners.clear(); window.removeEventListener('focus', this.focused); this.channel?.close();
      this.closing = this.database.then(db => db.close());
    }
    return this.closing;
  }
}
