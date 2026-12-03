import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AbemaAccountError, accountId, accountToken, validAbemaInstanceId, type AbemaAccountGrant } from './abema-account-policy.js';
import type { RouteEncryption } from './route-store.js';

// One saved ABEMA account per provider instance. The bearer never leaves the
// main process. Each accepted replacement takes the next generation.
export interface StoredAbemaAccount extends AbemaAccountGrant { acceptedAtMs: number; generation: number }

const DIRECTORY = 'abema-accounts';
const PLAINTEXT_LIMIT = 8192;
const KEYS = 'acceptedAtMs,bearer,expiresAtMs,generation,instanceId,schema,userId';
const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function decode(instanceId: string, plaintext: string): StoredAbemaAccount {
  const value = JSON.parse(plaintext) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== KEYS || value.schema !== 1 ||
    value.instanceId !== instanceId || !accountId(value.userId) || !accountToken(value.bearer) || !time(value.expiresAtMs) ||
    !time(value.acceptedAtMs) || !time(value.generation)) throw Error('Invalid');
  return { userId: value.userId, bearer: value.bearer, expiresAtMs: value.expiresAtMs, acceptedAtMs: value.acceptedAtMs, generation: value.generation };
}

// Encrypted with the same OS-backed encryption and checks as saved routes
// (route-store.ts): if it is unavailable or weak, accounts are unavailable,
// never stored weakly. Operations run one at a time; writes replace the file
// atomically.
export class AbemaAccountStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly directory: string;
  constructor(userData: string, private readonly encryption: RouteEncryption) {
    this.directory = join(userData, DIRECTORY);
  }
  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work).catch(error => {
      throw error instanceof AbemaAccountError ? error : new AbemaAccountError('STORAGE_FAILED');
    });
    this.queue = next.catch(() => {});
    return next;
  }
  private file(instanceId: string): string {
    if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
    return join(this.directory, `${instanceId}.bin`);
  }
  private async readNow(instanceId: string): Promise<StoredAbemaAccount | null> {
    const file = this.file(instanceId);
    if (!await this.encryption.available()) throw new AbemaAccountError('STORAGE_FAILED');
    let raw: Buffer;
    try { raw = await readFile(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new AbemaAccountError('STORAGE_FAILED'); }
    try {
      if (raw.byteLength > PLAINTEXT_LIMIT * 4) throw Error('Size');
      const plaintext = await this.encryption.decrypt(raw);
      if (Buffer.byteLength(plaintext, 'utf8') > PLAINTEXT_LIMIT) throw Error('Size');
      return decode(instanceId, plaintext);
    } catch { throw new AbemaAccountError('STORAGE_FAILED'); }
  }
  read(instanceId: string): Promise<StoredAbemaAccount | null> { return this.run(() => this.readNow(instanceId)); }
  // The instances with a saved account file, for the renewal timer at startup.
  list(): Promise<string[]> {
    return this.run(async () => {
      try { return (await readdir(this.directory)).map(name => /^(.+)\.bin$/.exec(name)?.[1]).filter(validAbemaInstanceId).sort(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw new AbemaAccountError('STORAGE_FAILED'); }
    });
  }
  // Saves a verified grant in place of any earlier one.
  // canCommit runs just before the file is replaced; false saves nothing.
  replace(instanceId: string, grant: AbemaAccountGrant, acceptedAtMs: number, canCommit: () => boolean = () => true): Promise<StoredAbemaAccount> {
    return this.run(async () => {
      const file = this.file(instanceId);
      if (!accountId(grant.userId) || !accountToken(grant.bearer) || !time(grant.expiresAtMs) || !time(acceptedAtMs))
        throw new AbemaAccountError('REFUSED');
      const previous = await this.readNow(instanceId);
      const stored: StoredAbemaAccount = { userId: grant.userId, bearer: grant.bearer, expiresAtMs: grant.expiresAtMs, acceptedAtMs,
        generation: (previous?.generation ?? 0) + 1 };
      const plaintext = JSON.stringify({ schema: 1, instanceId, ...stored });
      if (!time(stored.generation) || Buffer.byteLength(plaintext, 'utf8') > PLAINTEXT_LIMIT) throw new AbemaAccountError('STORAGE_FAILED');
      if (!await this.encryption.available()) throw new AbemaAccountError('STORAGE_FAILED');
      const partial = `${file}.${randomUUID()}.tmp`;
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await writeFile(partial, await this.encryption.encrypt(plaintext), { mode: 0o600, flag: 'wx' });
        if (!canCommit()) throw new AbemaAccountError('CANCELLED');
        await rename(partial, file);
      } catch (error) {
        await rm(partial, { force: true }).catch(() => {});
        throw error instanceof AbemaAccountError ? error : new AbemaAccountError('STORAGE_FAILED');
      }
      return stored;
    });
  }
  // Deletes the saved grant only; the sign-in browser's login is kept.
  forget(instanceId: string): Promise<void> {
    return this.run(async () => {
      try { await rm(this.file(instanceId), { force: true }); }
      catch (error) { if (error instanceof AbemaAccountError) throw error; throw new AbemaAccountError('STORAGE_FAILED'); }
    });
  }
}
