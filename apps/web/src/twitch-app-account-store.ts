import { validateTwitchAppGrant, validateTwitchAppStored, validTwitchAppInstance, type TwitchAppGrant, type TwitchAppStoredAccount } from './twitch-app-grant';

// The record and its checks live in twitch-app-grant.ts, which the desktop
// main process shares; they are re-exported here for existing importers.
export { accountRecord, TWITCH_APP_LIFETIME_LIMIT_MS, validateTwitchAppGrant, validateTwitchAppStored, validTwitchAppAccess, validTwitchAppInstance,
  validTwitchAppLogin, validTwitchAppRefresh, validTwitchAppUser, type TwitchAppGrant, type TwitchAppStoredAccount } from './twitch-app-grant';
const storageError = () => Error('Twitch account storage unavailable');

export interface TwitchAppAccountStorage {
  read(instanceId: string): Promise<TwitchAppStoredAccount | undefined>;
  replace(instanceId: string, expectedRevision: string | null, grant: TwitchAppGrant | null): Promise<TwitchAppStoredAccount | undefined>;
  clear(instanceId: string): Promise<{ previous?: TwitchAppStoredAccount; unknown: boolean }>;
  subscribe(instanceId: string, changed: () => void): () => void;
}

// IndexedDB compare-and-set prevents a late connect/check from replacing a
// forgotten or newer account, including another tab using this same instance.
// Browser origin storage is not an OS-protected keystore; the desktop app keeps
// these records in its main process instead (app-twitch-account-desktop.ts).
export class TwitchAppAccountStore implements TwitchAppAccountStorage {
  private readonly database: Promise<IDBDatabase>;
  private channel?: BroadcastChannel;
  private readonly listeners = new Map<string, Set<() => void>>();
  constructor() {
    this.database = new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-twitch-accounts', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('accounts');
      open.onerror = open.onblocked = () => reject(storageError());
      open.onsuccess = () => {
        const db = open.result;
        if (db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains('accounts')) { db.close(); reject(storageError()); return; }
        db.onversionchange = () => db.close(); resolve(db);
      };
    });
    void this.database.catch(() => {});
  }
  private listen() {
    if (this.channel) return;
    try {
      this.channel = new BroadcastChannel('tachiai-twitch-accounts-v1');
      this.channel.onmessage = event => { if (validTwitchAppInstance(event.data)) this.notify(event.data, false); };
    } catch { /* A foreground recheck still verifies the durable revision. */ }
  }
  private notify(instanceId: string, broadcast = true) {
    for (const changed of this.listeners.get(instanceId) ?? []) { try { changed(); } catch {} }
    if (broadcast) {
      let sender: BroadcastChannel | undefined;
      try { sender = this.channel ?? new BroadcastChannel('tachiai-twitch-accounts-v1'); sender.postMessage(instanceId); }
      catch { /* Durable revision checks do not depend on channel delivery. */ }
      finally { if (sender && sender !== this.channel) sender.close(); }
    }
  }
  subscribe(instanceId: string, changed: () => void): () => void {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    const entries = this.listeners.get(instanceId) ?? new Set(); entries.add(changed); this.listeners.set(instanceId, entries);
    this.listen();
    return () => {
      entries.delete(changed); if (!entries.size && this.listeners.get(instanceId) === entries) this.listeners.delete(instanceId);
      if (!this.listeners.size) { this.channel?.close(); this.channel = undefined; }
    };
  }
  async read(instanceId: string): Promise<TwitchAppStoredAccount | undefined> {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('accounts'), request = tx.objectStore('accounts').get(instanceId);
      let result: TwitchAppStoredAccount | undefined;
      request.onsuccess = () => { try { result = request.result === undefined ? undefined : validateTwitchAppStored(request.result, instanceId); } catch { tx.abort(); } };
      tx.oncomplete = () => resolve(result); tx.onabort = tx.onerror = () => reject(storageError());
    });
  }
  async replace(instanceId: string, expectedRevision: string | null, grant: TwitchAppGrant | null): Promise<TwitchAppStoredAccount | undefined> {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    const checked = grant === null ? null : validateTwitchAppGrant(grant), db = await this.database;
    const result = await new Promise<TwitchAppStoredAccount | undefined>((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite'), store = tx.objectStore('accounts'), read = store.get(instanceId);
      let committed: TwitchAppStoredAccount | undefined;
      read.onsuccess = () => {
        try {
          const previous = read.result === undefined ? undefined : validateTwitchAppStored(read.result, instanceId);
          if ((previous?.revision ?? null) !== expectedRevision) return;
          committed = { schema: 1, instanceId, revision: crypto.randomUUID(), grant: checked };
          store.put(committed, instanceId);
        } catch { tx.abort(); }
      };
      tx.oncomplete = () => resolve(committed); tx.onabort = tx.onerror = () => reject(storageError());
    });
    if (result) this.notify(instanceId); return result ? structuredClone(result) : undefined;
  }
  async clear(instanceId: string): Promise<{ previous?: TwitchAppStoredAccount; unknown: boolean }> {
    if (!validTwitchAppInstance(instanceId)) throw storageError();
    const db = await this.database;
    const result = await new Promise<{ previous?: TwitchAppStoredAccount; unknown: boolean }>((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite'), store = tx.objectStore('accounts'), read = store.get(instanceId);
      let previous: TwitchAppStoredAccount | undefined, unknown = false;
      read.onsuccess = () => {
        if (read.result !== undefined) { try { previous = validateTwitchAppStored(read.result, instanceId); } catch { unknown = true; } }
        // Explicit Forget may erase a corrupt record; ordinary reads never do.
        store.put({ schema: 1, instanceId, revision: crypto.randomUUID(), grant: null }, instanceId);
      };
      tx.oncomplete = () => resolve({ previous, unknown }); tx.onabort = tx.onerror = () => reject(storageError());
    });
    this.notify(instanceId); return result;
  }
}
