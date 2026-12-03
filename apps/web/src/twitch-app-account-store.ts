import { TWITCH_PROOF_CLIENT, TWITCH_PROOF_SCOPE } from './twitch-proof';

export const TWITCH_APP_LIFETIME_LIMIT_MS = 2147483647 * 1000;
export const validTwitchAppInstance = (value: unknown): value is string => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) && value !== '00000000-0000-0000-0000-000000000001';
export const validTwitchAppAccess = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._~+/=-]{1,2048}$/.test(value);
export const validTwitchAppRefresh = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,2048}$/.test(value);
export const validTwitchAppUser = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const validTwitchAppLogin = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value);
export const accountRecord = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).every(key => typeof key === 'string') &&
  Reflect.ownKeys(value).sort().join(',') === [...keys].sort().join(',') &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const storageError = () => Error('Twitch account storage unavailable');

// Private provider record. Never include it in app configuration, UI summaries,
// diagnostics or URLs. Browser origin storage is not an OS-protected keystore.
export interface TwitchAppGrant {
  clientId: string;
  userId: string;
  login: string | null;
  scopes: string[];
  accessToken: string;
  refreshToken: string;
  retiringAccessToken: string | null;
  savedAtMs: number;
  validatedAtMs: number;
  // Only Twitch bounds a grant's lifetime; null when it states none (2026-12-02).
  providerExpiresAtMs: number | null;
  // Durable marker written before a single-use refresh request. A record left
  // with it (lost response, closed page, rejected refresh) needs reconnecting.
  refreshing?: true;
}
export interface TwitchAppStoredAccount { schema: 1; instanceId: string; revision: string; grant: TwitchAppGrant | null }
export interface TwitchAppAccountStorage {
  read(instanceId: string): Promise<TwitchAppStoredAccount | undefined>;
  replace(instanceId: string, expectedRevision: string | null, grant: TwitchAppGrant | null): Promise<TwitchAppStoredAccount | undefined>;
  clear(instanceId: string): Promise<{ previous?: TwitchAppStoredAccount; unknown: boolean }>;
  subscribe(instanceId: string, changed: () => void): () => void;
}
const grantKeys = ['clientId', 'userId', 'login', 'scopes', 'accessToken', 'refreshToken', 'retiringAccessToken', 'savedAtMs', 'validatedAtMs',
  'providerExpiresAtMs'];
// Records saved before 2026-12-02 also carry Tachiai's former seven-day local
// retention deadline. It no longer bounds access and is dropped when read.
const legacyGrantKeys = [...grantKeys, 'retentionUntilMs'];
const refreshingGrantKeys = [...grantKeys, 'refreshing'];
export function validateTwitchAppGrant(value: unknown): TwitchAppGrant {
  const legacy = accountRecord(value, legacyGrantKeys), refreshing = accountRecord(value, refreshingGrantKeys);
  if (!legacy && !refreshing && !accountRecord(value, grantKeys) || legacy && !integer(value.retentionUntilMs) || refreshing && value.refreshing !== true ||
    value.clientId !== TWITCH_PROOF_CLIENT || !validTwitchAppUser(value.userId) ||
    value.login !== null && !validTwitchAppLogin(value.login) || !validTwitchAppAccess(value.accessToken) || !validTwitchAppRefresh(value.refreshToken) ||
    value.retiringAccessToken !== null && (!validTwitchAppAccess(value.retiringAccessToken) || value.retiringAccessToken === value.accessToken) ||
    !Array.isArray(value.scopes) || Object.getPrototypeOf(value.scopes) !== Array.prototype || value.scopes.length !== 1 || value.scopes[0] !== TWITCH_PROOF_SCOPE || Reflect.ownKeys(value.scopes).length !== 2 ||
    Object.values(Object.getOwnPropertyDescriptors(value.scopes)).some(property => !('value' in property)) ||
    !integer(value.savedAtMs) || !integer(value.validatedAtMs) || value.validatedAtMs < value.savedAtMs ||
    value.providerExpiresAtMs !== null && (!integer(value.providerExpiresAtMs) || value.providerExpiresAtMs <= value.savedAtMs)) throw storageError();
  const grant = structuredClone(value) as Record<string, unknown>;
  delete grant.retentionUntilMs;
  return grant as unknown as TwitchAppGrant;
}
export function validateTwitchAppStored(value: unknown, instanceId: string): TwitchAppStoredAccount {
  if (!validTwitchAppInstance(instanceId) || !accountRecord(value, ['schema', 'instanceId', 'revision', 'grant']) || value.schema !== 1 ||
    value.instanceId !== instanceId || typeof value.revision !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.revision)) throw storageError();
  return { schema: 1, instanceId, revision: value.revision, grant: value.grant === null ? null : validateTwitchAppGrant(value.grant) };
}

// IndexedDB compare-and-set prevents a late connect/check from replacing a
// forgotten or newer account, including another tab using this same instance.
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
