import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateTwitchAppGrant, validateTwitchAppStored, validTwitchAppInstance, validTwitchAppRevision, type TwitchAppGrant,
  type TwitchAppStoredAccount } from '#shared/twitch-app-grant';
import type { RouteEncryption } from './route-store.js';

export type TwitchAccountResult<T> = { ok: true; value: T } | { ok: false; category: 'STORAGE' };
export interface TwitchAccountCleared { previous: TwitchAppStoredAccount | null; unknown: boolean }

const DIRECTORY = 'twitch-accounts';
// A record holds at most four 2 KiB tokens and small fields.
export const TWITCH_ACCOUNT_PLAINTEXT_LIMIT = 16384;
class Unreadable extends Error {}
class Refused extends Error {}

// The Twitch grant record of each provider instance, as the browser keeps it in
// IndexedDB (apps/web/src/twitch-app-account-store.ts): the same schema,
// revision compare-and-set and Forget record. Encrypted with the same
// OS-backed encryption and checks as saved routes (route-store.ts): if it is
// unavailable or weak, accounts are unavailable, never stored weakly, and
// Forget deletes the file as ABEMA's does. Operations run one at a time;
// writes replace the instance's file atomically. Nothing here logs a record.
export class TwitchAccountStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly directory: string;
  constructor(userData: string, private readonly encryption: RouteEncryption) {
    this.directory = join(userData, DIRECTORY);
  }
  private run<T>(work: () => Promise<T>): Promise<TwitchAccountResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }), () => ({ ok: false as const, category: 'STORAGE' as const }));
    this.queue = next;
    return next;
  }
  private file(instanceId: string): string {
    if (!validTwitchAppInstance(instanceId)) throw new Refused();
    return join(this.directory, `${instanceId}.bin`);
  }
  // Unreadable: the file exists but cannot be decrypted or is not a valid record.
  private async readNow(instanceId: string): Promise<TwitchAppStoredAccount | null> {
    const file = this.file(instanceId);
    if (!await this.encryption.available()) throw Error('Unavailable');
    let raw: Buffer;
    try { raw = await readFile(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw Error('Unavailable'); }
    try {
      if (raw.byteLength > TWITCH_ACCOUNT_PLAINTEXT_LIMIT * 4) throw Error('Size');
      const plaintext = await this.encryption.decrypt(raw);
      if (Buffer.byteLength(plaintext, 'utf8') > TWITCH_ACCOUNT_PLAINTEXT_LIMIT) throw Error('Size');
      return validateTwitchAppStored(JSON.parse(plaintext), instanceId);
    } catch { throw new Unreadable(); }
  }
  private async write(instanceId: string, stored: TwitchAppStoredAccount): Promise<void> {
    const file = this.file(instanceId), plaintext = JSON.stringify(stored);
    if (Buffer.byteLength(plaintext, 'utf8') > TWITCH_ACCOUNT_PLAINTEXT_LIMIT) throw Error('Size');
    if (!await this.encryption.available()) throw Error('Unavailable');
    const partial = `${file}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeFile(partial, await this.encryption.encrypt(plaintext), { mode: 0o600, flag: 'wx' });
      await rename(partial, file);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      throw error;
    }
  }
  read(instanceId: string): Promise<TwitchAccountResult<TwitchAppStoredAccount | null>> {
    return this.run(() => this.readNow(instanceId));
  }
  // Replaces the record only while its revision is still expectedRevision
  // (null: no record). A mismatch changes nothing and answers null.
  replace(instanceId: string, expectedRevision: string | null, grant: TwitchAppGrant | null): Promise<TwitchAccountResult<TwitchAppStoredAccount | null>> {
    return this.run(async () => {
      if (expectedRevision !== null && !validTwitchAppRevision(expectedRevision)) throw new Refused();
      const checked = grant === null ? null : validateTwitchAppGrant(grant);
      const previous = await this.readNow(instanceId);
      if ((previous?.revision ?? null) !== expectedRevision) return null;
      const committed: TwitchAppStoredAccount = { schema: 1, instanceId, revision: randomUUID(), grant: checked };
      await this.write(instanceId, committed);
      return committed;
    });
  }
  // Forget: replaces any record, even an unreadable one, with an empty record
  // under a new revision. Ordinary reads never erase an unreadable record.
  // Without usable OS encryption the file is deleted instead, as ABEMA's
  // Forget does; an existing record is then reported as unknown.
  clear(instanceId: string): Promise<TwitchAccountResult<TwitchAccountCleared>> {
    return this.run(async () => {
      const file = this.file(instanceId);
      if (!await this.encryption.available()) {
        const existed = await stat(file).then(() => true, error => (error as NodeJS.ErrnoException).code !== 'ENOENT');
        await rm(file, { force: true });
        return { previous: null, unknown: existed };
      }
      let previous: TwitchAppStoredAccount | null = null, unknown = false;
      try { previous = await this.readNow(instanceId); }
      catch (error) { if (!(error instanceof Unreadable)) throw error; unknown = true; }
      await this.write(instanceId, { schema: 1, instanceId, revision: randomUUID(), grant: null });
      return { previous, unknown };
    });
  }
  // One record from the renderer's former IndexedDB store, saved only when
  // this instance has no protected record yet. 'kept' means a protected
  // record already exists, which wins. A saved copy is read back and
  // compared before 'saved' is answered, so the caller may delete its copy.
  migrate(instanceId: string, record: TwitchAppStoredAccount): Promise<TwitchAccountResult<'saved' | 'kept'>> {
    return this.run(async () => {
      const checked = validateTwitchAppStored(record, instanceId);
      if (await this.readNow(instanceId) !== null) return 'kept' as const;
      await this.write(instanceId, checked);
      // There was no record, so a copy that does not read back is removed and
      // the next attempt starts again.
      const copy = await this.readNow(instanceId).catch(() => undefined);
      if (!isDeepStrictEqual(copy, checked)) { await rm(this.file(instanceId), { force: true }); throw Error('Verify'); }
      return 'saved' as const;
    });
  }
}
