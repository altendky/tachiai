import { parseReplayPositionItems, parseReplayPositions, type ReplayPositionStore, type StoredReplayPosition } from './replay-position-record';
import { canonicalUuid, type TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';

interface Envelope { schema: 1; revision: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }
interface KeyEntry { schema: 1; id: string; key: CryptoKey }
type Positions = ReturnType<TachiaiModel['replayPositionsFromJson']>;
// What a write expects to find: the document's and the former record's
// revisions (null when absent, '' when unusable) and the key's id (null when
// absent, '' when unusable).
interface Snapshot { positions: Positions; revision: string | null; former: string | null; keyId: string | null; key?: KeyEntry }
const EMPTY = (): Positions => ({ entries: [], schemaMinor: 0, extra: [] });
// The shared model's replay-position document (#991), under its own key and
// label; the former schema-1 record is migrated from once.
const RECORD = 'model-positions', FORMER = 'positions';
const LABEL = 'tachiai-replay-positions-model-v1', FORMER_LABEL = 'tachiai-replay-positions-v1';
// The model's largest replay-position document; the former record had the same bound.
const LIMIT = 32 * 1024;

const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length &&
  Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key)) &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
const unavailable = (): never => { throw new Error('Replay positions unavailable.'); };
const encode = (value: string) => new TextEncoder().encode(value);
const aad = (label: string, revision: string) => encode(label + ':' + location.origin + ':' + revision);

function keyEntry(model: TachiaiModel, value: unknown): KeyEntry {
  if (!exact(value, ['schema', 'id', 'key']) || value.schema !== 1 || !canonicalUuid(model, value.id) || !(value.key instanceof CryptoKey) ||
    value.key.type !== 'secret' || value.key.extractable || value.key.algorithm.name !== 'AES-GCM' ||
    (value.key.algorithm as AesKeyAlgorithm).length !== 256 || [...value.key.usages].sort().join(',') !== 'decrypt,encrypt') unavailable();
  return value as unknown as KeyEntry;
}
function envelope(model: TachiaiModel, value: unknown): Envelope {
  if (!exact(value, ['schema', 'revision', 'iv', 'ciphertext']) || value.schema !== 1 || !canonicalUuid(model, value.revision) ||
    !(value.iv instanceof ArrayBuffer) || value.iv.byteLength !== 12 || !(value.ciphertext instanceof ArrayBuffer) ||
    value.ciphertext.byteLength < 16 || value.ciphertext.byteLength > LIMIT + 16) unavailable();
  return value as unknown as Envelope;
}
const revisionOf = (model: TachiaiModel, value: unknown): string | null => { if (value === undefined) return null; try { return envelope(model, value).revision; } catch { return ''; } };
const keyIdOf = (model: TachiaiModel, value: unknown): string | null => { if (value === undefined) return null; try { return keyEntry(model, value).id; } catch { return ''; } };

// The browser app's remembered replay positions (#655 part 2), as Android's
// ReplayPositionStore and the desktop app's: one record of at most 200 items,
// most recently saved first, keyed by the opaque item hash, with no titles,
// accounts, routes or authorization. As pair offsets are, it is encrypted with
// AES-GCM and an origin-local nonextractable IndexedDB key. This is origin
// storage, not an OS keystore: trusted code in this origin can still use that
// key. Operations run one at a time and a write replaces the record only if no
// other tab changed it meanwhile. These are conveniences, not settings: an
// unreadable or invalid record (or key) reads as empty and the next save
// replaces it rather than blocking playback. A failed write still rejects and
// never invents a successful save.
export class BrowserReplayPositions implements ReplayPositionStore {
  private database?: Promise<IDBDatabase>;
  private queue: Promise<unknown> = Promise.resolve();

  private open(): Promise<IDBDatabase> {
    this.database ??= new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-replay-positions', 1); let settled = false;
      open.onupgradeneeded = () => { open.result.createObjectStore('records'); open.result.createObjectStore('keys'); };
      open.onerror = open.onblocked = () => { if (!settled) { settled = true; reject(new Error('Replay positions unavailable.')); } };
      open.onsuccess = () => {
        const db = open.result;
        if (settled) { db.close(); return; }
        settled = true;
        if ([...db.objectStoreNames].sort().join(',') !== 'keys,records') { db.close(); reject(new Error('Replay positions unavailable.')); return; }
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
  private async raw(): Promise<{ record: unknown; former: unknown; key: unknown }> {
    try {
      const db = await this.open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readonly'), records = tx.objectStore('records');
        const record = records.get(RECORD), former = records.get(FORMER), key = tx.objectStore('keys').get('origin-key');
        tx.onabort = tx.onerror = () => reject(new Error('Replay positions unavailable.'));
        tx.oncomplete = () => resolve({ record: record.result, former: former.result, key: key.result });
      });
    } catch { return unavailable(); }
  }
  private static async decrypt(key: KeyEntry, record: Envelope, label: string): Promise<string> {
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv,
      additionalData: aad(label, record.revision), tagLength: 128 }, key.key, record.ciphertext);
    if (plaintext.byteLength > LIMIT) unavailable();
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  }
  // The saved positions, or none when the record or its key is unusable.
  // Rejects only when the database itself cannot be read. A former record is
  // migrated once (core-data-model.md "Migration"); one the model cannot
  // migrate reads as empty, as before, and the next save replaces it.
  private async snapshot(model: TachiaiModel): Promise<Snapshot> {
    const value = await this.raw();
    const revision = revisionOf(model, value.record), former = revisionOf(model, value.former), keyId = keyIdOf(model, value.key);
    const key = keyId ? value.key as KeyEntry : undefined, empty: Snapshot = { positions: EMPTY(), revision, former, keyId, key };
    if (!key) return empty;
    if (revision) {
      try { return { ...empty, positions: model.replayPositionsFromJson(await BrowserReplayPositions.decrypt(key, value.record as Envelope, LABEL)) }; }
      catch { return empty; }
    }
    if (revision !== null || !former) return empty;
    let positions: Positions;
    try { positions = model.migrateFromWebReplayPositions(await BrowserReplayPositions.decrypt(key, value.former as Envelope, FORMER_LABEL)); }
    catch { return empty; }
    try { return { ...empty, positions, revision: await this.write(model, empty, positions), former: null }; }
    catch { return { ...empty, positions }; }
  }
  // Writes the document, with a fresh key when the saved one is absent or
  // unusable, and deletes the former record, in one transaction that first
  // checks nothing changed since the snapshot. Returns the new revision.
  private async write(model: TachiaiModel, previous: Snapshot, positions: Positions): Promise<string> {
    let text: string;
    try {
      text = model.replayPositionsToJson(positions);
      // Checked to read back as itself.
      if (model.replayPositionsToJson(model.replayPositionsFromJson(text)) !== text) unavailable();
    } catch { return unavailable(); }
    const plaintext = encode(text);
    if (plaintext.byteLength > LIMIT) unavailable();
    let owner: KeyEntry, fresh: boolean, ciphertext: ArrayBuffer;
    const revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
    try {
      fresh = !previous.key;
      owner = previous.key ?? { schema: 1, id: crypto.randomUUID(),
        key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
      ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(LABEL, revision), tagLength: 128 }, owner.key, plaintext);
    } catch { return unavailable(); }
    try {
      const db = await this.open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readwrite'), records = tx.objectStore('records'), keys = tx.objectStore('keys');
        const actual = records.get(RECORD), actualFormer = records.get(FORMER), actualKey = keys.get('origin-key');
        const ready = () => { if ([actual, actualFormer, actualKey].some(request => request.readyState !== 'done')) return;
          try {
            if (revisionOf(model, actual.result) !== previous.revision || revisionOf(model, actualFormer.result) !== previous.former ||
              keyIdOf(model, actualKey.result) !== previous.keyId) { tx.abort(); return; }
            if (fresh) keys.put(owner, 'origin-key');
            records.put({ schema: 1, revision, iv: iv.buffer, ciphertext }, RECORD);
            if (previous.former !== null) records.delete(FORMER);
          } catch { tx.abort(); }
        };
        actual.onsuccess = actualFormer.onsuccess = actualKey.onsuccess = ready;
        tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(new Error('Replay positions unavailable.'));
      });
    } catch { unavailable(); }
    return revision;
  }

  read(items: readonly string[]): Promise<Map<string, number>> {
    return this.run(async () => {
      const model = await loadAppModel(), wanted = new Set(parseReplayPositionItems(model, items, true));
      let entries: Positions['entries'];
      try { entries = (await this.snapshot(model)).positions.entries; } catch { entries = []; }
      return new Map(entries.filter(entry => wanted.has(entry.key)).map(entry => [entry.key, entry.positionMs]));
    });
  }

  record(positions: readonly StoredReplayPosition[]): Promise<void> {
    return this.run(async () => {
      const model = await loadAppModel(), updates = parseReplayPositions(model, positions);
      if (!updates.length) return;
      const previous = await this.snapshot(model);
      await this.write(model, previous, model.replayPositionsRecord(previous.positions,
        updates.map(update => ({ key: update.item, positionMs: update.positionMs }))));
    });
  }

  forget(items: readonly string[]): Promise<void> {
    return this.run(async () => {
      const model = await loadAppModel(), keys = parseReplayPositionItems(model, items), previous = await this.snapshot(model);
      if (!previous.positions.entries.some(entry => keys.includes(entry.key))) return;
      await this.write(model, previous, model.replayPositionsForget(previous.positions, keys));
    });
  }
}
