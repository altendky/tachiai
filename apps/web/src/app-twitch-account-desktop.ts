import type { TwitchAppAccountStorage } from './twitch-app-account-store';
import { accountRecord, validateTwitchAppGrant, validateTwitchAppStored, validTwitchAppInstance, type TwitchAppGrant,
  type TwitchAppStoredAccount } from './twitch-app-grant';

// The desktop app's Twitch account bridge (apps/desktop/src/preload.cts).
// Saved grants live in the desktop main process, encrypted with OS storage, as
// Android keeps them in Keystore-protected storage. Only storage moves: the
// page still makes every Twitch request. The browser app, without this
// bridge, keeps them in IndexedDB (twitch-app-account-store.ts).
interface DesktopTwitchAccountBridge {
  read(instanceId: string): Promise<unknown>;
  replace(instanceId: string, expectedRevision: string | null, grant: TwitchAppGrant | null): Promise<unknown>;
  clear(instanceId: string): Promise<unknown>;
  migrate(instanceId: string, record: TwitchAppStoredAccount): Promise<unknown>;
  subscribe(listener: (instanceId: string) => void): () => void;
}

const storageError = () => Error('Twitch account storage unavailable');
const answer = (value: unknown): unknown => {
  if (!accountRecord(value, ['ok', 'value']) || value.ok !== true) throw storageError();
  return value.value;
};
async function call(work: () => Promise<unknown>): Promise<unknown> {
  try { return answer(await work()); } catch { throw storageError(); }
}

// The browser store's database (twitch-app-account-store.ts). The desktop app
// used it before its grants moved to main; its records move once.
const LEGACY_DATABASE = 'tachiai-twitch-accounts';
const LEGACY_STORE = 'accounts';
const request = <T>(target: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  target.onsuccess = () => resolve(target.result); target.onerror = () => reject(storageError());
});
const done = (tx: IDBTransaction): Promise<void> => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(storageError());
});
// The former database, or undefined when there is none. Never creates it.
async function openLegacy(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined') return undefined;
  if (typeof indexedDB.databases === 'function' && !(await indexedDB.databases()).some(entry => entry.name === LEGACY_DATABASE)) return undefined;
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(LEGACY_DATABASE);
    let absent = false;
    open.onupgradeneeded = () => { absent = true; open.transaction?.abort(); };
    open.onsuccess = () => { open.result.onversionchange = () => open.result.close(); resolve(open.result); };
    open.onerror = event => { if (absent) { event.preventDefault(); resolve(undefined); } else reject(storageError()); };
    open.onblocked = () => reject(storageError());
  });
}
async function legacyRecords(db: IDBDatabase): Promise<[IDBValidKey, unknown][]> {
  if (!db.objectStoreNames.contains(LEGACY_STORE)) return [];
  const tx = db.transaction(LEGACY_STORE), store = tx.objectStore(LEGACY_STORE);
  const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll()), done(tx)]);
  return keys.map((key, index) => [key, values[index]]);
}
async function deleteLegacy(db: IDBDatabase, key: IDBValidKey): Promise<void> {
  const tx = db.transaction(LEGACY_STORE, 'readwrite'); tx.objectStore(LEGACY_STORE).delete(key); await done(tx);
}
const readable = (key: IDBValidKey, value: unknown): TwitchAppStoredAccount | undefined => {
  try { return validTwitchAppInstance(key) ? validateTwitchAppStored(value, key) : undefined; } catch { return undefined; }
};

// Moves every former record to main, then deletes it here: each is deleted
// only after main has saved and read back its encrypted copy, or already has
// a record of its own for that instance, which wins. A record that cannot be
// read as a grant is deleted without moving; it could never be used. Once all
// are gone the database is deleted. Any failure keeps what remains for the
// next attempt, so a crash or unavailable OS storage never loses a grant.
async function migrateLegacy(bridge: DesktopTwitchAccountBridge): Promise<boolean> {
  const db = await openLegacy();
  if (!db) return true;
  let complete = true;
  try {
    for (const [key, value] of await legacyRecords(db)) {
      const record = readable(key, value);
      if (record) {
        const outcome = await call(() => bridge.migrate(record.instanceId, record)).catch(() => undefined);
        if (outcome !== 'saved' && outcome !== 'kept') { complete = false; continue; }
      }
      await deleteLegacy(db, key);
    }
  } finally { db.close(); }
  if (complete) await new Promise<void>(resolve => {
    const removal = indexedDB.deleteDatabase(LEGACY_DATABASE); removal.onsuccess = removal.onerror = removal.onblocked = () => resolve();
  });
  return complete;
}
let migration: Promise<boolean> | undefined;
let migrated = false;
// Waits for an attempt, starting another if the last one did not finish.
// Operations then go to main whatever its outcome: main's record is the
// authority, and an unavailable store answers there.
function migrate(bridge: DesktopTwitchAccountBridge): Promise<void> {
  if (migrated) return Promise.resolve();
  migration ??= migrateLegacy(bridge).catch(() => false).then(complete => {
    migrated = complete; migration = undefined; return complete;
  });
  return migration.then(() => {});
}
// Forget also removes the instance's former record while one remains here,
// so a later migration cannot bring a forgotten grant back.
async function forgetLegacy(instanceId: string): Promise<{ existed: boolean; record?: TwitchAppStoredAccount }> {
  if (migrated) return { existed: false };
  const db = await openLegacy();
  if (!db) return { existed: false };
  try {
    if (!db.objectStoreNames.contains(LEGACY_STORE)) return { existed: false };
    const tx = db.transaction(LEGACY_STORE, 'readwrite'), store = tx.objectStore(LEGACY_STORE);
    const value = await request(store.get(instanceId));
    if (value !== undefined) store.delete(instanceId);
    await done(tx);
    return value === undefined ? { existed: false } : { existed: true, record: readable(instanceId, value) };
  } finally { db.close(); }
}

// Main serializes the records and compares revisions, as the browser store's
// IndexedDB transactions do. Changes reach this page's other stores (as a
// BroadcastChannel reaches other stores of a page) and, through main, other
// app windows; each listener then rechecks the durable revision.
export class DesktopTwitchAccountStore implements TwitchAppAccountStorage {
  private static readonly subscribed = new Set<DesktopTwitchAccountStore>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private unsubscribe?: () => void;
  constructor(private readonly bridge: DesktopTwitchAccountBridge) { void migrate(bridge); }
  private deliver(instanceId: string) { for (const changed of this.listeners.get(instanceId) ?? []) { try { changed(); } catch {} } }
  private notify(instanceId: string) {
    this.deliver(instanceId);
    for (const peer of DesktopTwitchAccountStore.subscribed) if (peer !== this) setTimeout(() => peer.deliver(instanceId), 0);
  }
  subscribe(instanceId: string, changed: () => void): () => void {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    const entries = this.listeners.get(instanceId) ?? new Set(); entries.add(changed); this.listeners.set(instanceId, entries);
    if (!this.unsubscribe) {
      try { this.unsubscribe = this.bridge.subscribe(id => { if (validTwitchAppInstance(id)) this.deliver(id); }); }
      catch { /* A foreground recheck still verifies the durable revision. */ }
      DesktopTwitchAccountStore.subscribed.add(this);
    }
    return () => {
      entries.delete(changed); if (!entries.size && this.listeners.get(instanceId) === entries) this.listeners.delete(instanceId);
      if (!this.listeners.size) { this.unsubscribe?.(); this.unsubscribe = undefined; DesktopTwitchAccountStore.subscribed.delete(this); }
    };
  }
  async read(instanceId: string): Promise<TwitchAppStoredAccount | undefined> {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    await migrate(this.bridge);
    const value = await call(() => this.bridge.read(instanceId));
    return value === null ? undefined : validateTwitchAppStored(value, instanceId);
  }
  async replace(instanceId: string, expectedRevision: string | null, grant: TwitchAppGrant | null): Promise<TwitchAppStoredAccount | undefined> {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    const checked = grant === null ? null : validateTwitchAppGrant(grant);
    await migrate(this.bridge);
    const value = await call(() => this.bridge.replace(instanceId, expectedRevision, checked));
    if (value === null) return undefined;
    const committed = validateTwitchAppStored(value, instanceId);
    this.notify(instanceId); return committed;
  }
  async clear(instanceId: string): Promise<{ previous?: TwitchAppStoredAccount; unknown: boolean }> {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    await migrate(this.bridge);
    const value = await call(() => this.bridge.clear(instanceId));
    if (!accountRecord(value, ['previous', 'unknown']) || typeof value.unknown !== 'boolean') throw storageError();
    let previous = value.previous === null ? undefined : validateTwitchAppStored(value.previous, instanceId), unknown = value.unknown;
    try {
      const legacy = await forgetLegacy(instanceId);
      // A grant main never received is still revoked when it can be read.
      if (legacy.existed && !previous) { previous = legacy.record; unknown ||= !legacy.record; }
    } finally { this.notify(instanceId); }
    return { ...(previous ? { previous } : {}), unknown };
  }
}

let accounts: DesktopTwitchAccountStore | undefined;
export function desktopTwitchAccounts(): DesktopTwitchAccountStore | undefined {
  if (accounts) return accounts;
  const bridge = (globalThis as { tachiaiDesktop?: { twitchAccount?: DesktopTwitchAccountBridge } }).tachiaiDesktop?.twitchAccount;
  if (!bridge || ['read', 'replace', 'clear', 'migrate', 'subscribe'].some(name => typeof bridge[name as keyof DesktopTwitchAccountBridge] !== 'function')) return undefined;
  return accounts = new DesktopTwitchAccountStore(bridge);
}
