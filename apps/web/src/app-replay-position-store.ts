import {
  REPLAY_POSITION_PLAINTEXT_LIMIT, forgetReplayPositions, parseReplayPositionItems, parseReplayPositionRecords, parseReplayPositions,
  recordReplayPositions, serializeReplayPositionRecords, type ReplayPositionStore, type StoredReplayPosition,
} from './replay-position-record';

interface Envelope { schema: 1; revision: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }
interface KeyEntry { schema: 1; id: string; key: CryptoKey }
// What a write expects to find: the record's revision (null when absent, ''
// when unusable) and the key's id (null when absent, '' when unusable).
interface Snapshot { positions: StoredReplayPosition[]; revision: string | null; keyId: string | null; key?: KeyEntry }

const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length &&
  Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key)) &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
const unavailable = (): never => { throw new Error('Replay positions unavailable.'); };
const encode = (value: string) => new TextEncoder().encode(value);
const aad = (revision: string) => encode('tachiai-replay-positions-v1:' + location.origin + ':' + revision);

function keyEntry(value: unknown): KeyEntry {
  if (!exact(value, ['schema', 'id', 'key']) || value.schema !== 1 || !uuid(value.id) || !(value.key instanceof CryptoKey) ||
    value.key.type !== 'secret' || value.key.extractable || value.key.algorithm.name !== 'AES-GCM' ||
    (value.key.algorithm as AesKeyAlgorithm).length !== 256 || [...value.key.usages].sort().join(',') !== 'decrypt,encrypt') unavailable();
  return value as unknown as KeyEntry;
}
function envelope(value: unknown): Envelope {
  if (!exact(value, ['schema', 'revision', 'iv', 'ciphertext']) || value.schema !== 1 || !uuid(value.revision) ||
    !(value.iv instanceof ArrayBuffer) || value.iv.byteLength !== 12 || !(value.ciphertext instanceof ArrayBuffer) ||
    value.ciphertext.byteLength < 16 || value.ciphertext.byteLength > REPLAY_POSITION_PLAINTEXT_LIMIT + 16) unavailable();
  return value as unknown as Envelope;
}
const revisionOf = (value: unknown): string | null => { if (value === undefined) return null; try { return envelope(value).revision; } catch { return ''; } };
const keyIdOf = (value: unknown): string | null => { if (value === undefined) return null; try { return keyEntry(value).id; } catch { return ''; } };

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
  private async raw(): Promise<{ record: unknown; key: unknown }> {
    try {
      const db = await this.open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readonly');
        const record = tx.objectStore('records').get('positions'), key = tx.objectStore('keys').get('origin-key');
        tx.onabort = tx.onerror = () => reject(new Error('Replay positions unavailable.'));
        tx.oncomplete = () => resolve({ record: record.result, key: key.result });
      });
    } catch { return unavailable(); }
  }
  // The saved positions, or none when the record or its key is unusable.
  // Rejects only when the database itself cannot be read.
  private async snapshot(): Promise<Snapshot> {
    const value = await this.raw();
    const revision = revisionOf(value.record), keyId = keyIdOf(value.key);
    const key = keyId ? value.key as KeyEntry : undefined, empty: Snapshot = { positions: [], revision, keyId, key };
    if (!revision || !key) return empty;
    try {
      const record = value.record as Envelope;
      const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv,
        additionalData: aad(record.revision), tagLength: 128 }, key.key, record.ciphertext);
      if (plaintext.byteLength > REPLAY_POSITION_PLAINTEXT_LIMIT) return empty;
      return { ...empty, positions: parseReplayPositionRecords(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext))) };
    } catch { return empty; }
  }
  // Writes the record, with a fresh key when the saved one is absent or
  // unusable, in one transaction that first checks nothing changed since the
  // snapshot.
  private async write(previous: Snapshot, positions: StoredReplayPosition[]): Promise<void> {
    const plaintext = encode(serializeReplayPositionRecords(positions));
    if (plaintext.byteLength > REPLAY_POSITION_PLAINTEXT_LIMIT) unavailable();
    let owner: KeyEntry, fresh: boolean, ciphertext: ArrayBuffer;
    const revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
    try {
      fresh = !previous.key;
      owner = previous.key ?? { schema: 1, id: crypto.randomUUID(),
        key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
      ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(revision), tagLength: 128 }, owner.key, plaintext);
    } catch { return unavailable(); }
    try {
      const db = await this.open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['records', 'keys'], 'readwrite'), records = tx.objectStore('records'), keys = tx.objectStore('keys');
        const actual = records.get('positions'), actualKey = keys.get('origin-key');
        const ready = () => { if (actual.readyState !== 'done' || actualKey.readyState !== 'done') return;
          try {
            if (revisionOf(actual.result) !== previous.revision || keyIdOf(actualKey.result) !== previous.keyId) { tx.abort(); return; }
            if (fresh) keys.put(owner, 'origin-key');
            records.put({ schema: 1, revision, iv: iv.buffer, ciphertext }, 'positions');
          } catch { tx.abort(); }
        };
        actual.onsuccess = actualKey.onsuccess = ready;
        tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(new Error('Replay positions unavailable.'));
      });
    } catch { unavailable(); }
  }

  read(items: readonly string[]): Promise<Map<string, number>> {
    return this.run(async () => {
      const wanted = new Set(parseReplayPositionItems(items, true));
      let positions: StoredReplayPosition[];
      try { positions = (await this.snapshot()).positions; } catch { positions = []; }
      return new Map(positions.filter(position => wanted.has(position.item)).map(position => [position.item, position.positionMs]));
    });
  }

  record(positions: readonly StoredReplayPosition[]): Promise<void> {
    return this.run(async () => {
      if (!parseReplayPositions(positions).length) return;
      const previous = await this.snapshot(), updated = recordReplayPositions(previous.positions, positions);
      if (updated) await this.write(previous, updated);
    });
  }

  forget(items: readonly string[]): Promise<void> {
    return this.run(async () => {
      parseReplayPositionItems(items);
      const previous = await this.snapshot(), updated = forgetReplayPositions(previous.positions, items);
      if (updated) await this.write(previous, updated);
    });
  }
}
