import type { TachiaiModel } from './app-model';
import { loadAppModel, loadedAppModel } from './app-model-loader';
import { checkedTwitchAppDocument, clearedTwitchAppDocument, forgottenTwitchAppDocument, formerTwitchAppForget, migratedTwitchAppDocument,
  TwitchAppRecordUnreadable, validTwitchAppInstance, validTwitchAppRevision, validTwitchAppStoredDocument, type TwitchAppStoredDocument } from './twitch-app-grant';

// The record and its checks live in twitch-app-grant.ts, which the desktop
// main process shares; they are re-exported here for existing importers.
export { accountRecord, validTwitchAppInstance, type TwitchAppStoredDocument } from './twitch-app-grant';
const storageError = () => Error('Twitch account storage unavailable');

// Every store holds the shared model's Twitch grant document (#991) with its
// own write revision. A record the model cannot read fails reads and writes
// with TwitchAppRecordUnreadable. `clear` writes the model's cleared record
// over anything, even such a record, keeping a readable one's access token
// for its revocation, and returns what it replaced.
export interface TwitchAppAccountStorage {
  read(instanceId: string): Promise<TwitchAppStoredDocument | undefined>;
  replace(instanceId: string, expectedRevision: string | null, document: string): Promise<TwitchAppStoredDocument | undefined>;
  clear(instanceId: string): Promise<{ previous?: TwitchAppStoredDocument; unknown: boolean }>;
  subscribe(instanceId: string, changed: () => void): () => void;
}

// The model's record is kept under its own key beside the former record's
// (the instance id), in the same database, so tabs still running the former
// code keep working on theirs.
const key = (instanceId: string) => 'model-' + instanceId;

// IndexedDB compare-and-set prevents a late connect/check from replacing a
// forgotten or newer account, including another tab using this same instance.
// Browser origin storage is not an OS-protected keystore; the desktop app keeps
// these records in its main process instead (app-twitch-account-desktop.ts).
export class TwitchAppAccountStore implements TwitchAppAccountStorage {
  private readonly database: Promise<IDBDatabase>;
  private channel?: BroadcastChannel;
  private readonly listeners = new Map<string, Set<() => void>>();
  constructor(private readonly model: () => Promise<TachiaiModel> = loadAppModel) {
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
      this.channel.onmessage = event => { if (validTwitchAppInstance(loadedAppModel(), event.data)) this.notify(event.data, false); };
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
    if (!validTwitchAppInstance(loadedAppModel(), instanceId)) throw storageError();
    const entries = this.listeners.get(instanceId) ?? new Set(); entries.add(changed); this.listeners.set(instanceId, entries);
    this.listen();
    return () => {
      entries.delete(changed); if (!entries.size && this.listeners.get(instanceId) === entries) this.listeners.delete(instanceId);
      if (!this.listeners.size) { this.channel?.close(); this.channel = undefined; }
    };
  }
  private async loaded(): Promise<TachiaiModel> {
    try { return await this.model(); } catch { throw storageError(); }
  }
  // One readwrite transaction over both keys. The former record is migrated
  // once (core-data-model.md "Migration"): the model's record is written and
  // read back, then the former record is deleted. A former record the model
  // refuses stays untouched and the read fails (#991 Q9). A former record
  // found beside the model's was written later by a tab running the former
  // code: its Forget (no grant) clears the grant; anything else it wrote is
  // deleted. `change` may then replace the current record.
  private async transact<T>(instanceId: string,
    change: (current: TwitchAppStoredDocument | undefined, put: (document: string) => TwitchAppStoredDocument) => T): Promise<{ value: T; wrote: boolean }> {
    const model = await this.loaded();
    if (!validTwitchAppInstance(model, instanceId)) throw storageError();
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite'), store = tx.objectStore('accounts');
      const stored = store.get(key(instanceId)), former = store.get(instanceId);
      let value: T, wrote = false, unreadable = false;
      const put = (document: string): TwitchAppStoredDocument => {
        const committed = { revision: crypto.randomUUID(), document: checkedTwitchAppDocument(model, document, instanceId) };
        store.put(committed, key(instanceId)); wrote = true; return structuredClone(committed);
      };
      former.onsuccess = () => {
        try {
          let current: TwitchAppStoredDocument | undefined;
          if (stored.result !== undefined) {
            unreadable = true;
            if (!validTwitchAppStoredDocument(model, stored.result)) throw storageError();
            current = { revision: stored.result.revision, document: checkedTwitchAppDocument(model, stored.result.document, instanceId) };
            unreadable = false;
            if (former.result !== undefined) {
              if (formerTwitchAppForget(model, former.result, instanceId)) current = put(clearedTwitchAppDocument(model, instanceId));
              store.delete(instanceId); wrote = true;
            }
          } else if (former.result !== undefined) {
            unreadable = true;
            const migrated = migratedTwitchAppDocument(model, former.result, instanceId);
            unreadable = false;
            const written = current = put(migrated), copy = store.get(key(instanceId));
            copy.onsuccess = () => {
              if (!validTwitchAppStoredDocument(model, copy.result) || copy.result.revision !== written.revision || copy.result.document !== written.document)
                tx.abort();
            };
            store.delete(instanceId);
          }
          value = change(current, put);
        } catch { tx.abort(); }
      };
      tx.oncomplete = () => resolve({ value, wrote }); tx.onabort = tx.onerror = () => reject(unreadable ? new TwitchAppRecordUnreadable() : storageError());
    });
  }
  async read(instanceId: string): Promise<TwitchAppStoredDocument | undefined> {
    const { value, wrote } = await this.transact(instanceId, current => current);
    if (wrote) this.notify(instanceId);
    return value;
  }
  async replace(instanceId: string, expectedRevision: string | null, document: string): Promise<TwitchAppStoredDocument | undefined> {
    if (expectedRevision !== null && !validTwitchAppRevision(await this.loaded(), expectedRevision)) throw storageError();
    const { value, wrote } = await this.transact(instanceId, (current, put) =>
      (current?.revision ?? null) === expectedRevision ? put(document) : undefined);
    if (wrote) this.notify(instanceId);
    return value;
  }
  // Explicit Forget may erase a record it cannot read; ordinary reads never
  // do. A former record not yet migrated is replaced too, and returned when
  // the model reads it, so its token is still revoked.
  async clear(instanceId: string): Promise<{ previous?: TwitchAppStoredDocument; unknown: boolean }> {
    const model = await this.loaded();
    if (!validTwitchAppInstance(model, instanceId)) throw storageError();
    const db = await this.database;
    const result = await new Promise<{ previous?: TwitchAppStoredDocument; unknown: boolean }>((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite'), store = tx.objectStore('accounts');
      const stored = store.get(key(instanceId)), former = store.get(instanceId);
      let previous: TwitchAppStoredDocument | undefined, unknown = false;
      former.onsuccess = () => {
        try {
          if (stored.result !== undefined) {
            try {
              if (!validTwitchAppStoredDocument(model, stored.result)) throw storageError();
              previous = { revision: stored.result.revision, document: checkedTwitchAppDocument(model, stored.result.document, instanceId) };
            } catch { unknown = true; }
          }
          if (former.result !== undefined && !formerTwitchAppForget(model, former.result, instanceId)) {
            if (stored.result !== undefined) unknown = true;
            else {
              try { previous = { revision: crypto.randomUUID(), document: migratedTwitchAppDocument(model, former.result, instanceId) }; }
              catch { unknown = true; }
            }
          }
          store.put({ revision: crypto.randomUUID(), document: forgottenTwitchAppDocument(model, instanceId, previous?.document) }, key(instanceId));
          if (former.result !== undefined) store.delete(instanceId);
        } catch { tx.abort(); }
      };
      tx.oncomplete = () => resolve({ ...(previous ? { previous } : {}), unknown }); tx.onabort = tx.onerror = () => reject(storageError());
    });
    this.notify(instanceId); return result;
  }
}
