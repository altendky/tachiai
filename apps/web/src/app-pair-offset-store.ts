import { parsePairOffsetPreference, validPairOffsetKey, validPairOffsetLegacyKey, type PairOffsetLegacyKey, type PairOffsetPreference } from './pair-offset-record';
import type { PairOffsetStore } from './pair-offset';
import { canonicalUuid, type TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';

type Offsets = ReturnType<TachiaiModel['pairOffsetsFromJson']>;
const EMPTY = (): Offsets => ({ records: [], schemaMinor: 0, extra: [] });
interface Envelope { schema: 1; revision: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }
interface KeyEntry { schema: 1; id: string; key: CryptoKey }
interface Snapshot { offsets: Offsets; revision: string | null; key?: KeyEntry }

const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length &&
  Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key)) &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
const unavailable = (): never => { throw new Error('Pair offsets unavailable.'); };
const encode = (value: string) => new TextEncoder().encode(value);
// The shared model's pair-offset document (#991), under its own key and
// label; the former schema-1 record is migrated from once.
const RECORD = 'model-pairs', FORMER = 'pairs';
const LABEL = 'tachiai-pair-offsets-model-v1', FORMER_LABEL = 'tachiai-pair-offsets-v1';
// The former record's bound; the document's is the model's (document_byte_limits).
const FORMER_LIMIT = 65536;
const documentLimit = (model: TachiaiModel) => model.documentByteLimits().pairOffsets;
const aad = (label: string, revision: string) => encode(label + ':' + location.origin + ':' + revision);
// Records are keyed in canonical orientation; the page orients them.
const canonical = (key: string) => ({ digest: key, reversed: false });

function keyEntry(model: TachiaiModel, value: unknown): KeyEntry {
  if (!exact(value, ['schema', 'id', 'key']) || value.schema !== 1 || !canonicalUuid(model, value.id) || !(value.key instanceof CryptoKey) ||
    value.key.type !== 'secret' || value.key.extractable || value.key.algorithm.name !== 'AES-GCM' ||
    (value.key.algorithm as AesKeyAlgorithm).length !== 256 || [...value.key.usages].sort().join(',') !== 'decrypt,encrypt') unavailable();
  return value as unknown as KeyEntry;
}
function envelope(model: TachiaiModel, value: unknown, limit: number): Envelope {
  if (!exact(value, ['schema', 'revision', 'iv', 'ciphertext']) || value.schema !== 1 || !canonicalUuid(model, value.revision) ||
    !(value.iv instanceof ArrayBuffer) || value.iv.byteLength !== 12 || !(value.ciphertext instanceof ArrayBuffer) ||
    value.ciphertext.byteLength < 16 || value.ciphertext.byteLength > limit + 16) unavailable();
  return value as unknown as Envelope;
}
async function decrypt(key: KeyEntry, record: Envelope, label: string, limit: number): Promise<string> {
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv, additionalData: aad(label, record.revision), tagLength: 128 },
    key.key, record.ciphertext);
  if (plaintext.byteLength > limit) unavailable();
  return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
}
async function seal(key: KeyEntry, text: string): Promise<Envelope> {
  const revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(LABEL, revision), tagLength: 128 }, key.key, encode(text));
    return { schema: 1, revision, iv: iv.buffer, ciphertext };
  } catch { return unavailable(); }
}
// The model's canonical document, checked to read back as itself.
function documentText(model: TachiaiModel, offsets: Offsets): string {
  const text = model.pairOffsetsToJson(offsets);
  if (model.pairOffsetsToJson(model.pairOffsetsFromJson(text)) !== text) unavailable();
  return text;
}
const preference = (model: TachiaiModel, value: ReturnType<TachiaiModel['pairOffsetsLookup']>): PairOffsetPreference | null =>
  value === null ? null : parsePairOffsetPreference(model, value.correspondence ? value : { offsetMs: value.offsetMs, enabled: value.enabled });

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
  private async raw(): Promise<{ record?: Envelope; former?: Envelope; key?: KeyEntry }> {
    try {
      const model = await loadAppModel(), db = await this.open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readonly'), records = tx.objectStore('records');
        const record = records.get(RECORD), former = records.get(FORMER), key = tx.objectStore('keys').get('origin-key');
        tx.onabort = tx.onerror = () => reject(new Error('Pair offsets unavailable.'));
        tx.oncomplete = () => { try {
          const saved = record.result === undefined ? undefined : envelope(model, record.result, documentLimit(model));
          const old = saved || former.result === undefined ? undefined : envelope(model, former.result, FORMER_LIMIT);
          const owner = key.result === undefined ? undefined : keyEntry(model, key.result);
          if ((saved || old) && !owner) unavailable(); resolve({ record: saved, former: old, key: owner });
        } catch { reject(new Error('Pair offsets unavailable.')); } };
      });
    } catch { return unavailable(); }
  }
  // A former record is migrated first (core-data-model.md "Migration"): the
  // document is checked to read back as itself, then written in the
  // transaction that deletes the former record. A former record the model
  // cannot migrate stays untouched and the offsets are unavailable.
  private async snapshot(model: TachiaiModel, retry = true): Promise<Snapshot> {
    const value = await this.raw();
    if (value.record) {
      try {
        return { offsets: model.pairOffsetsFromJson(await decrypt(value.key!, value.record, LABEL, documentLimit(model))),
          revision: value.record.revision, key: value.key };
      } catch { return unavailable(); }
    }
    if (!value.former) return { offsets: EMPTY(), revision: null, key: value.key };
    let offsets: Offsets;
    try { offsets = model.migrateFromWebPairOffsets(await decrypt(value.key!, value.former, FORMER_LABEL, FORMER_LIMIT)); }
    catch { return unavailable(); }
    const sealed = await seal(value.key!, documentText(model, offsets));
    let moved = false;
    try {
      const db = await this.open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readwrite'), records = tx.objectStore('records');
        const record = records.get(RECORD), former = records.get(FORMER), key = tx.objectStore('keys').get('origin-key'); let wrote = false;
        const ready = () => { if ([record, former, key].some(request => request.readyState !== 'done')) return;
          try {
            // Another tab migrated, or the former record changed: read again.
            if (record.result !== undefined || former.result === undefined ||
              envelope(model, former.result, FORMER_LIMIT).revision !== value.former!.revision || keyEntry(model, key.result).id !== value.key!.id) { tx.abort(); return; }
            records.put(sealed, RECORD); records.delete(FORMER); wrote = true;
          } catch { tx.abort(); }
        };
        record.onsuccess = former.onsuccess = key.onsuccess = ready;
        // Moved only once the transaction has committed.
        tx.oncomplete = () => { moved = wrote; resolve(); }; tx.onabort = tx.onerror = () => reject(new Error('Pair offsets unavailable.'));
      });
    } catch { /* Read again below. */ }
    if (!moved) return retry ? this.snapshot(model, false) : unavailable();
    return { offsets, revision: sealed.revision, key: value.key };
  }
  private async ensureKey(): Promise<KeyEntry> {
    try {
      const model = await loadAppModel();
      const fresh: KeyEntry = { schema: 1, id: crypto.randomUUID(),
        key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
      const db = await this.open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['keys', 'records'], 'readwrite'), keys = tx.objectStore('keys');
        const records = tx.objectStore('records'), existing = keys.get('origin-key'), record = records.get(RECORD), former = records.get(FORMER); let chosen: KeyEntry;
        const ready = () => { if ([existing, record, former].some(request => request.readyState !== 'done')) return;
          try {
            if (existing.result !== undefined) chosen = keyEntry(model, existing.result);
            else { if (record.result !== undefined || former.result !== undefined) unavailable(); chosen = fresh; keys.put(fresh, 'origin-key'); }
          } catch { tx.abort(); }
        };
        existing.onsuccess = record.onsuccess = former.onsuccess = ready;
        tx.oncomplete = () => resolve(chosen); tx.onabort = tx.onerror = () => reject(new Error('Pair offsets unavailable.'));
      });
    } catch { return unavailable(); }
  }

  // Writes `updated` in place of the document `previous` was read from;
  // refused if another tab has written since.
  private async commit(model: TachiaiModel, previous: Snapshot, updated: Offsets): Promise<void> {
    const owner = previous.key ?? await this.ensureKey(), sealed = await seal(owner, documentText(model, updated));
    try {
      const db = await this.open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readwrite'), records = tx.objectStore('records');
        const actual = records.get(RECORD), actualKey = tx.objectStore('keys').get('origin-key');
        const ready = () => { if (actual.readyState !== 'done' || actualKey.readyState !== 'done') return;
          try {
            const actualRevision = actual.result === undefined ? null : envelope(model, actual.result, documentLimit(model)).revision;
            if (actualRevision !== previous.revision || keyEntry(model, actualKey.result).id !== owner.id) { tx.abort(); return; }
            records.put(sealed, RECORD);
          } catch { tx.abort(); }
        };
        actual.onsuccess = actualKey.onsuccess = ready;
        tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(new Error('Pair offsets unavailable.'));
      });
    } catch { unavailable(); }
  }

  // One pair's saved preference, or null when it has none. A record saved
  // only under the pair's former key (drift 18) is moved to `key` first.
  read(key: string, legacy?: PairOffsetLegacyKey): Promise<PairOffsetPreference | null> {
    return this.run(async () => {
      const model = await loadAppModel();
      if (!validPairOffsetKey(model, key) || (legacy !== undefined && !validPairOffsetLegacyKey(model, legacy))) unavailable();
      const snapshot = await this.snapshot(model);
      const found = model.pairOffsetsLookup(snapshot.offsets, canonical(key));
      if (found !== null || legacy === undefined) return preference(model, found);
      let adopted: Offsets;
      try { adopted = model.pairOffsetsAdoptLegacyKey(snapshot.offsets, canonical(key), { digest: legacy.key, reversed: legacy.reversed }); }
      catch { return unavailable(); }
      const moved = model.pairOffsetsLookup(adopted, canonical(key));
      if (moved !== null) await this.commit(model, snapshot, adopted);
      return preference(model, moved);
    });
  }

  // A new pair beyond 64 is refused, as on Android.
  save(key: string, preference: PairOffsetPreference): Promise<void> {
    return this.run(async () => {
      const model = await loadAppModel();
      if (!validPairOffsetKey(model, key)) unavailable();
      const value = parsePairOffsetPreference(model, preference), previous = await this.snapshot(model);
      let updated: Offsets;
      try { updated = model.pairOffsetsPut(previous.offsets, canonical(key), { ...value, correspondence: value.correspondence ?? null }); }
      catch { return unavailable(); }
      await this.commit(model, previous, updated);
    });
  }
}
