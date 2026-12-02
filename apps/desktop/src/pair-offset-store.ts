import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MAX_PAIR_OFFSET_RECORDS, PAIR_OFFSET_PLAINTEXT_LIMIT, parsePairOffsetPreference, parsePairOffsetRecords, serializePairOffsetRecords,
  validPairOffsetKey, type PairOffsetPreference, type PairOffsetStoreFailure,
} from '#shared/pair-offset-record';
import type { RouteEncryption } from './route-store.js';

export type PairOffsetResult<T> = { ok: true; value: T } | { ok: false; category: PairOffsetStoreFailure };

const FILE = 'pair-offsets.bin';
class PairOffsetStoreError extends Error {
  constructor(readonly category: PairOffsetStoreFailure) { super(category); }
}
const fail = (category: PairOffsetStoreFailure): never => { throw new PairOffsetStoreError(category); };

// Remembered pair offsets (#897), as Android's PairOffsetStore: one record of
// at most 64 pairs, encrypted with the same OS-backed encryption and checks as
// saved routes. Operations run one at a time and writes replace the file
// atomically. A rejected read or write never resets the record, invents a
// successful save, or evicts another pair; a full record refuses a new pair.
export class PairOffsetStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  constructor(directory: string, private readonly encryption: RouteEncryption) {
    this.file = join(directory, FILE);
  }
  private run<T>(work: () => Promise<T>): Promise<PairOffsetResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }),
      error => ({ ok: false as const, category: error instanceof PairOffsetStoreError ? error.category : 'STORAGE' as const }));
    this.queue = next;
    return next;
  }
  private async readNow(): Promise<Map<string, PairOffsetPreference>> {
    if (!await this.encryption.available()) fail('STORAGE');
    let raw: Buffer;
    try { raw = await readFile(this.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map(); return fail('STORAGE'); }
    let plaintext: string;
    try { plaintext = await this.encryption.decrypt(raw); } catch { return fail('STORAGE'); }
    try {
      if (Buffer.byteLength(plaintext, 'utf8') > PAIR_OFFSET_PLAINTEXT_LIMIT) fail('INVALID_RECORD');
      return parsePairOffsetRecords(JSON.parse(plaintext));
    } catch { return fail('INVALID_RECORD'); }
  }
  // One pair's saved preference, or null when it has none.
  read(key: string): Promise<PairOffsetResult<PairOffsetPreference | null>> {
    return this.run(async () => {
      if (!validPairOffsetKey(key)) fail('STORAGE');
      return (await this.readNow()).get(key) ?? null;
    });
  }
  save(key: string, preference: PairOffsetPreference): Promise<PairOffsetResult<null>> {
    return this.run(async () => {
      if (!validPairOffsetKey(key)) fail('STORAGE');
      const value = parsePairOffsetPreference(preference);
      const previous = await this.readNow();
      if (!previous.has(key) && previous.size >= MAX_PAIR_OFFSET_RECORDS) fail('CAPACITY');
      const updated = new Map(previous).set(key, value);
      const plaintext = serializePairOffsetRecords(updated);
      if (Buffer.byteLength(plaintext, 'utf8') > PAIR_OFFSET_PLAINTEXT_LIMIT) fail('CAPACITY');
      if (!await this.encryption.available()) fail('STORAGE');
      const partial = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(partial, await this.encryption.encrypt(plaintext), { mode: 0o600, flag: 'wx' });
        await rename(partial, this.file);
      } catch {
        await rm(partial, { force: true }).catch(() => {});
        fail('STORAGE');
      }
      return null;
    });
  }
}
