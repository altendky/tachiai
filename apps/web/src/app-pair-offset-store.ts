import {
  MAX_PAIR_OFFSET_RECORDS, PAIR_OFFSET_PLAINTEXT_LIMIT, parsePairOffsetPreference, parsePairOffsetRecords, serializePairOffsetRecords,
  validPairOffsetKey, type PairOffsetPreference,
} from './pair-offset-record';
import type { PairOffsetStore } from './pair-offset';

interface Envelope { schema: 1; revision: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }
interface KeyEntry { schema: 1; id: string; key: CryptoKey }
interface Snapshot { records: Map<string, PairOffsetPreference>; revision: string | null; key?: KeyEntry }

const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length &&
  Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key)) &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
const unavailable = (): never => { throw new Error('Pair offsets unavailable.'); };
const encode = (value: string) => new TextEncoder().encode(value);
const aad = (revision: string) => encode('tachiai-pair-offsets-v1:' + location.origin + ':' + revision);

function keyEntry(value: unknown): KeyEntry {
  if (!exact(value, ['schema', 'id', 'key']) || value.schema !== 1 || !uuid(value.id) || !(value.key instanceof CryptoKey) ||
    value.key.type !== 'secret' || value.key.extractable || value.key.algorithm.name !== 'AES-GCM' ||
    (value.key.algorithm as AesKeyAlgorithm).length !== 256 || [...value.key.usages].sort().join(',') !== 'decrypt,encrypt') unavailable();
  return value as unknown as KeyEntry;
}
function envelope(value: unknown): Envelope {
  if (!exact(value, ['schema', 'revision', 'iv', 'ciphertext']) || value.schema !== 1 || !uuid(value.revision) ||
    !(value.iv instanceof ArrayBuffer) || value.iv.byteLength !== 12 || !(value.ciphertext instanceof ArrayBuffer) ||
    value.ciphertext.byteLength < 16 || value.ciphertext.byteLength > PAIR_OFFSET_PLAINTEXT_LIMIT + 16) unavailable();
  return value as unknown as Envelope;
}

// The browser app's remembered pair offsets (#897), as Android's
// PairOffsetStore and the desktop app's: one record of at most 64 pairs, keyed
// by the opaque pair hash, with no titles, routes or authorization. As saved
// routes are, it is encrypted with AES-GCM and an origin-local nonextractable
// IndexedDB key. This is origin storage, not an OS keystore: trusted code in
// this origin can still use that key. Operations run one at a time and a write
// replaces the record only if no other tab changed it meanwhile. A rejected
// read or write never resets the record, invents a successful save, or evicts
// another pair; a full record refuses a new pair.
export class BrowserPairOffsets implements PairOffsetStore {
  private database?: Promise<IDBDatabase>;
  private queue: Promise<unknown> = Promise.resolve();

  private open(): Promise<IDBDatabase> {
    this.database ??= new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-pair-offsets', 1); let settled = false;
      open.onupgradeneeded = () => { open.result.createObjectStore('records'); open.result.createObjectStore('keys'); };
      open.onerror = open.onblocked = () => { if (!settled) { settled = true; reject(new Error('Pair offsets unavailable.')); } };
      open.onsuccess = () => {
        const db = open.result;
        if (settled) { db.close(); return; }
        settled = true;
        if ([...db.objectStoreNames].sort().join(',') !== 'keys,records') { db.close(); reject(new Error('Pair offsets unavailable.')); return; }
        db.onversionchange = () => db.close(); resolve(db);
      };
    });
    return this.database;
  }
  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }
  private async raw(): Promise<{ record?: Envelope; key?: KeyEntry }> {
    try {
      const db = await this.open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readonly'), record = tx.objectStore('records').get('pairs'), key = tx.objectStore('keys').get('origin-key');
        tx.onabort = tx.onerror = () => reject(new Error('Pair offsets unavailable.'));
        tx.oncomplete = () => { try {
          const saved = record.result === undefined ? undefined : envelope(record.result);
          const owner = key.result === undefined ? undefined : keyEntry(key.result);
          if (saved && !owner) unavailable(); resolve({ record: saved, key: owner });
        } catch { reject(new Error('Pair offsets unavailable.')); } };
      });
    } catch { return unavailable(); }
  }
  private async snapshot(): Promise<Snapshot> {
    const value = await this.raw();
    if (!value.record) return { records: new Map(), revision: null, key: value.key };
    try {
      const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: value.record.iv,
        additionalData: aad(value.record.revision), tagLength: 128 }, value.key!.key, value.record.ciphertext);
      if (plaintext.byteLength > PAIR_OFFSET_PLAINTEXT_LIMIT) unavailable();
      return { records: parsePairOffsetRecords(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext))),
        revision: value.record.revision, key: value.key };
    } catch { return unavailable(); }
  }
  private async ensureKey(): Promise<KeyEntry> {
    try {
      const fresh: KeyEntry = { schema: 1, id: crypto.randomUUID(),
        key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
      const db = await this.open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['keys', 'records'], 'readwrite'), keys = tx.objectStore('keys');
        const existing = keys.get('origin-key'), record = tx.objectStore('records').get('pairs'); let chosen: KeyEntry;
        const ready = () => { if (existing.readyState !== 'done' || record.readyState !== 'done') return;
          try {
            if (existing.result !== undefined) chosen = keyEntry(existing.result);
            else { if (record.result !== undefined) unavailable(); chosen = fresh; keys.put(fresh, 'origin-key'); }
          } catch { tx.abort(); }
        };
        existing.onsuccess = record.onsuccess = ready;
        tx.oncomplete = () => resolve(chosen); tx.onabort = tx.onerror = () => reject(new Error('Pair offsets unavailable.'));
      });
    } catch { return unavailable(); }
  }

  // One pair's saved preference, or null when it has none.
  read(key: string): Promise<PairOffsetPreference | null> {
    return this.run(async () => {
      if (!validPairOffsetKey(key)) unavailable();
      return (await this.snapshot()).records.get(key) ?? null;
    });
  }

  save(key: string, preference: PairOffsetPreference): Promise<void> {
    return this.run(async () => {
      if (!validPairOffsetKey(key)) unavailable();
      const value = parsePairOffsetPreference(preference);
      const previous = await this.snapshot();
      if (!previous.records.has(key) && previous.records.size >= MAX_PAIR_OFFSET_RECORDS) unavailable();
      const plaintext = encode(serializePairOffsetRecords(new Map(previous.records).set(key, value)));
      if (plaintext.byteLength > PAIR_OFFSET_PLAINTEXT_LIMIT) unavailable();
      const owner = previous.key ?? await this.ensureKey(), revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
      let ciphertext: ArrayBuffer;
      try { ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(revision), tagLength: 128 }, owner.key, plaintext); }
      catch { return unavailable(); }
      try {
        const db = await this.open();
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(['records', 'keys'], 'readwrite'), records = tx.objectStore('records');
          const actual = records.get('pairs'), actualKey = tx.objectStore('keys').get('origin-key');
          const ready = () => { if (actual.readyState !== 'done' || actualKey.readyState !== 'done') return;
            try {
              const actualRevision = actual.result === undefined ? null : envelope(actual.result).revision;
              if (actualRevision !== previous.revision || keyEntry(actualKey.result).id !== owner.id) { tx.abort(); return; }
              records.put({ schema: 1, revision, iv: iv.buffer, ciphertext }, 'pairs');
            } catch { tx.abort(); }
          };
          actual.onsuccess = actualKey.onsuccess = ready;
          tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(new Error('Pair offsets unavailable.'));
        });
      } catch { unavailable(); }
    });
  }
}
