import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  REPLAY_POSITION_PLAINTEXT_LIMIT, forgetReplayPositions, parseReplayPositionItems, parseReplayPositionRecords, parseReplayPositions,
  recordReplayPositions, serializeReplayPositionRecords, type ReplayPositionStoreFailure, type StoredReplayPosition,
} from '#shared/replay-position-record';
import type { RouteEncryption } from './route-store.js';

export type ReplayPositionResult<T> = { ok: true; value: T } | { ok: false; category: ReplayPositionStoreFailure };

const FILE = 'replay-positions.bin';
class ReplayPositionStoreError extends Error {
  constructor(readonly category: ReplayPositionStoreFailure) { super(category); }
}
const fail = (category: ReplayPositionStoreFailure): never => { throw new ReplayPositionStoreError(category); };

// Remembered replay positions (#655 part 2), as Android's ReplayPositionStore:
// one record of at most 200 items, most recently saved first, encrypted with
// the same OS-backed encryption as saved routes. Operations run one at a time
// and writes replace the file atomically. These are conveniences, not
// settings: a missing, unreadable or invalid record reads as empty and the
// next save replaces it rather than blocking playback. A failed write still
// fails and never invents a successful save.
export class ReplayPositionStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  constructor(directory: string, private readonly encryption: RouteEncryption) {
    this.file = join(directory, FILE);
  }
  private run<T>(work: () => Promise<T>): Promise<ReplayPositionResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }),
      error => ({ ok: false as const, category: error instanceof ReplayPositionStoreError ? error.category : 'STORAGE' as const }));
    this.queue = next;
    return next;
  }
  private async readNow(): Promise<StoredReplayPosition[]> {
    try {
      if (!await this.encryption.available()) return [];
      const plaintext = await this.encryption.decrypt(await readFile(this.file));
      if (Buffer.byteLength(plaintext, 'utf8') > REPLAY_POSITION_PLAINTEXT_LIMIT) return [];
      return parseReplayPositionRecords(JSON.parse(plaintext));
    } catch { return []; }
  }
  private async write(positions: StoredReplayPosition[]): Promise<void> {
    const plaintext = serializeReplayPositionRecords(positions);
    if (Buffer.byteLength(plaintext, 'utf8') > REPLAY_POSITION_PLAINTEXT_LIMIT) fail('STORAGE');
    if (!await this.encryption.available()) fail('STORAGE');
    const partial = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(partial, await this.encryption.encrypt(plaintext), { mode: 0o600, flag: 'wx' });
      await rename(partial, this.file);
    } catch {
      await rm(partial, { force: true }).catch(() => {});
      fail('STORAGE');
    }
  }
  // Only these items' saved positions, most recently saved first.
  read(items: readonly string[]): Promise<ReplayPositionResult<StoredReplayPosition[]>> {
    return this.run(async () => {
      const wanted = new Set(parseReplayPositionItems(items, true));
      return (await this.readNow()).filter(position => wanted.has(position.item));
    });
  }
  // The given items become the most recent; the least recent beyond 200 are dropped.
  record(positions: readonly StoredReplayPosition[]): Promise<ReplayPositionResult<null>> {
    return this.run(async () => {
      if (!parseReplayPositions(positions).length) return null;
      const updated = recordReplayPositions(await this.readNow(), positions);
      if (updated) await this.write(updated);
      return null;
    });
  }
  forget(items: readonly string[]): Promise<ReplayPositionResult<null>> {
    return this.run(async () => {
      parseReplayPositionItems(items);
      const updated = forgetReplayPositions(await this.readNow(), items);
      if (updated) await this.write(updated);
      return null;
    });
  }
}
