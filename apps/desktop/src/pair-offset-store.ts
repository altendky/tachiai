import { randomUUID } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parsePairOffsetPreference, validPairOffsetKey, validPairOffsetLegacyKey, type PairOffsetLegacyKey, type PairOffsetPreference,
  type PairOffsetStoreFailure } from '#shared/pair-offset-record';
import { modelError } from '#shared/app-model';
import { loadModel, type TachiaiModel } from './core.js';
import { syncDirectory, writeSynced } from './durable-file.js';
import type { RouteEncryption } from './route-store.js';

export type PairOffsetResult<T> = { ok: true; value: T } | { ok: false; category: PairOffsetStoreFailure };

// The shared model's pair-offset document (#991); the former schema-1 file
// is migrated from once (core-data-model.md "Migration").
const FILE = 'model-pair-offsets.bin', FORMER = 'pair-offsets.bin';
// The former file's bound; the document's is the model's (document_byte_limits).
const FORMER_LIMIT = 65536;
type Offsets = ReturnType<TachiaiModel['pairOffsetsFromJson']>;
const EMPTY = (): Offsets => ({ records: [], schemaMinor: 0, extra: [] });
// Records are keyed in canonical orientation; the page orients them.
const canonical = (key: string) => ({ digest: key, reversed: false });
class PairOffsetStoreError extends Error {
  constructor(readonly category: PairOffsetStoreFailure) { super(category); }
}
const fail = (category: PairOffsetStoreFailure): never => { throw new PairOffsetStoreError(category); };

// Remembered pair offsets (#897), as Android's PairOffsetStore: the shared
// model's document of at most 64 pairs, encrypted with the same OS-backed
// encryption and checks as saved routes. Operations run one at a time and
// writes replace the file atomically. A rejected read or write never resets
// the record, invents a successful save, or evicts another pair; a full
// record refuses a new pair.
export class PairOffsetStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly former: string;
  constructor(directory: string, private readonly encryption: RouteEncryption, private readonly model: () => TachiaiModel = loadModel) {
    this.file = join(directory, FILE); this.former = join(directory, FORMER);
  }
  private run<T>(work: () => Promise<T>): Promise<PairOffsetResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }),
      error => ({ ok: false as const, category: error instanceof PairOffsetStoreError ? error.category : 'STORAGE' as const }));
    this.queue = next;
    return next;
  }
  private async load(file: string, limit: number): Promise<string | undefined> {
    let raw: Buffer;
    try { raw = await readFile(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; return fail('STORAGE'); }
    if (raw.byteLength > limit * 4 + 1024) fail('INVALID_RECORD');
    let plaintext: string;
    try { plaintext = await this.encryption.decrypt(raw); } catch { return fail('STORAGE'); }
    if (Buffer.byteLength(plaintext, 'utf8') > limit) fail('INVALID_RECORD');
    return plaintext;
  }
  // Encrypts the model's document to a new file, verifies that it reads back
  // as itself, then replaces the document with it.
  private async write(model: TachiaiModel, offsets: Offsets): Promise<void> {
    let text: string;
    try {
      text = model.pairOffsetsToJson(offsets);
      if (model.pairOffsetsToJson(model.pairOffsetsFromJson(text)) !== text) fail('INVALID_RECORD');
    } catch { return fail('INVALID_RECORD'); }
    if (!await this.encryption.available()) fail('STORAGE');
    const partial = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeSynced(partial, await this.encryption.encrypt(text));
      if (await this.encryption.decrypt(await readFile(partial)) !== text) fail('STORAGE');
      await rename(partial, this.file);
    } catch {
      await rm(partial, { force: true }).catch(() => {});
      fail('STORAGE');
    }
  }
  // A former file is migrated first: the document is written and verified
  // before the former file is deleted. A former file the model cannot
  // migrate stays untouched and the offsets are unavailable.
  private async readNow(model: TachiaiModel): Promise<Offsets> {
    if (!await this.encryption.available()) fail('STORAGE');
    const text = await this.load(this.file, model.documentByteLimits().pairOffsets);
    if (text !== undefined) {
      // A former file left by an interrupted migration is already in the document.
      await syncDirectory(dirname(this.file)).then(() => rm(this.former, { force: true })).catch(() => {});
      try { return model.pairOffsetsFromJson(text); } catch { return fail('INVALID_RECORD'); }
    }
    const former = await this.load(this.former, FORMER_LIMIT);
    if (former === undefined) return EMPTY();
    let offsets: Offsets;
    try { offsets = model.migrateFromWebPairOffsets(former); } catch { return fail('INVALID_RECORD'); }
    await this.write(model, offsets);
    try { await syncDirectory(dirname(this.file)); await rm(this.former, { force: true }); } catch { fail('STORAGE'); }
    return offsets;
  }
  // One pair's saved preference, or null when it has none. A record saved
  // only under the pair's former key (drift 18) is moved to `key` first.
  read(key: string, legacy?: PairOffsetLegacyKey): Promise<PairOffsetResult<PairOffsetPreference | null>> {
    return this.run(async () => {
      const model = this.model();
      if (!validPairOffsetKey(model, key) || (legacy !== undefined && !validPairOffsetLegacyKey(model, legacy))) fail('STORAGE');
      const offsets = await this.readNow(model);
      let value = model.pairOffsetsLookup(offsets, canonical(key));
      if (value === null && legacy !== undefined) {
        let adopted: Offsets;
        try { adopted = model.pairOffsetsAdoptLegacyKey(offsets, canonical(key), { digest: legacy.key, reversed: legacy.reversed }); }
        catch { return fail('INVALID_RECORD'); }
        value = model.pairOffsetsLookup(adopted, canonical(key));
        if (value !== null) await this.write(model, adopted);
      }
      return value === null ? null : parsePairOffsetPreference(model, value.correspondence ? value : { offsetMs: value.offsetMs, enabled: value.enabled });
    });
  }
  save(key: string, preference: PairOffsetPreference): Promise<PairOffsetResult<null>> {
    return this.run(async () => {
      const model = this.model();
      if (!validPairOffsetKey(model, key)) fail('STORAGE');
      const value = parsePairOffsetPreference(model, preference), previous = await this.readNow(model);
      let updated: Offsets;
      try { updated = model.pairOffsetsPut(previous, canonical(key), { ...value, correspondence: value.correspondence ?? null }); }
      catch (error) {
        const refused = modelError<{ error?: { reason: { kind: string } } }>(error, 'RecordError')?.error;
        return fail(refused?.reason.kind === 'tooMany' ? 'CAPACITY' : 'INVALID_RECORD');
      }
      await this.write(model, updated);
      return null;
    });
  }
}
