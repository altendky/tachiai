import { randomUUID } from 'node:crypto';
import { access, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  parseReplayPositionItems, parseReplayPositions, type ReplayPositionStoreFailure, type StoredReplayPosition,
} from '#shared/replay-position-record';
import { loadModel, type TachiaiModel } from './core.js';
import { syncDirectory, writeSynced } from './durable-file.js';
import type { RouteEncryption } from './route-store.js';

export type ReplayPositionResult<T> = { ok: true; value: T } | { ok: false; category: ReplayPositionStoreFailure };

// The shared model's replay-position document (#991); the former schema-1
// file is migrated from once (core-data-model.md "Migration").
const FILE = 'model-replay-positions.bin', FORMER = 'replay-positions.bin';
// The former file's bound; the document's is the model's (document_byte_limits).
const FORMER_LIMIT = 32 * 1024;
type Positions = ReturnType<TachiaiModel['replayPositionsFromJson']>;
type Entry = { key: string; positionMs: number };
const EMPTY = (): Positions => ({ entries: [], schemaMinor: 0, extra: [] });
class ReplayPositionStoreError extends Error {
  constructor(readonly category: ReplayPositionStoreFailure) { super(category); }
}
const fail = (category: ReplayPositionStoreFailure): never => { throw new ReplayPositionStoreError(category); };

// Remembered replay positions (#655 part 2), as Android's ReplayPositionStore:
// the shared model's document of at most 200 items, most recently saved first,
// encrypted with the same OS-backed encryption as saved routes. Operations run
// one at a time and writes replace the file atomically. These are
// conveniences, not settings: a missing, unreadable or invalid record reads as
// empty and the next save replaces it rather than blocking playback. A failed
// write still fails and never invents a successful save.
export class ReplayPositionStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly former: string;
  constructor(directory: string, private readonly encryption: RouteEncryption, private readonly model: () => TachiaiModel = loadModel) {
    this.file = join(directory, FILE); this.former = join(directory, FORMER);
  }
  private run<T>(work: () => Promise<T>): Promise<ReplayPositionResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }),
      error => ({ ok: false as const, category: error instanceof ReplayPositionStoreError ? error.category : 'STORAGE' as const }));
    this.queue = next;
    return next;
  }
  private async load(file: string, limit: number): Promise<string | undefined> {
    let raw: Buffer;
    try { raw = await readFile(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    const plaintext = await this.encryption.decrypt(raw);
    if (Buffer.byteLength(plaintext, 'utf8') > limit) throw Error('Too large');
    return plaintext;
  }
  // A former file is migrated once: the document is written and verified
  // before the former file is deleted. One the model cannot migrate reads as
  // empty, as before, and the next save replaces it.
  private async readNow(model: TachiaiModel): Promise<Positions> {
    try {
      if (!await this.encryption.available()) return EMPTY();
      const text = await this.load(this.file, model.documentByteLimits().replayPositions);
      if (text !== undefined) return model.replayPositionsFromJson(text);
    } catch { return EMPTY(); }
    let positions: Positions;
    try {
      const former = await this.load(this.former, FORMER_LIMIT);
      if (former === undefined) return EMPTY();
      positions = model.migrateFromWebReplayPositions(former);
    } catch { return EMPTY(); }
    try { await this.write(model, positions); } catch {}
    return positions;
  }
  // Encrypts the document to a new file and replaces the document with it.
  // While a former file remains, the new file is first checked to decrypt
  // as the document, and the former file is deleted afterwards.
  private async write(model: TachiaiModel, positions: Positions): Promise<void> {
    let text: string;
    try {
      text = model.replayPositionsToJson(positions);
      if (model.replayPositionsToJson(model.replayPositionsFromJson(text)) !== text) fail('STORAGE');
    } catch { return fail('STORAGE'); }
    if (Buffer.byteLength(text, 'utf8') > model.documentByteLimits().replayPositions) fail('STORAGE');
    if (!await this.encryption.available()) fail('STORAGE');
    const partial = `${this.file}.${randomUUID()}.tmp`;
    try {
      const former = await access(this.former).then(() => true, () => false);
      await writeSynced(partial, await this.encryption.encrypt(text));
      if (former && await this.encryption.decrypt(await readFile(partial)) !== text) fail('STORAGE');
      await rename(partial, this.file);
      if (former) { await syncDirectory(dirname(this.file)); await rm(this.former, { force: true }); }
    } catch {
      await rm(partial, { force: true }).catch(() => {});
      fail('STORAGE');
    }
  }
  // Only these items' saved positions, most recently saved first.
  read(items: readonly string[]): Promise<ReplayPositionResult<StoredReplayPosition[]>> {
    return this.run(async () => {
      const model = this.model(), wanted = new Set(parseReplayPositionItems(model, items, true));
      return (await this.readNow(model)).entries.filter((entry: Entry) => wanted.has(entry.key))
        .map((entry: Entry) => ({ item: entry.key, positionMs: entry.positionMs }));
    });
  }
  // The given items become the most recent; the least recent beyond 200 are dropped.
  record(positions: readonly StoredReplayPosition[]): Promise<ReplayPositionResult<null>> {
    return this.run(async () => {
      const model = this.model(), updates = parseReplayPositions(model, positions);
      if (!updates.length) return null;
      await this.write(model, model.replayPositionsRecord(await this.readNow(model),
        updates.map(update => ({ key: update.item, positionMs: update.positionMs }))));
      return null;
    });
  }
  forget(items: readonly string[]): Promise<ReplayPositionResult<null>> {
    return this.run(async () => {
      const model = this.model(), keys = parseReplayPositionItems(model, items), previous = await this.readNow(model);
      if (!previous.entries.some((entry: Entry) => keys.includes(entry.key))) return null;
      await this.write(model, model.replayPositionsForget(previous, keys));
      return null;
    });
  }
}
