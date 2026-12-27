import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TachiaiModel } from '#shared/app-model';
import { checkedTwitchAppDocument, clearedTwitchAppDocument, formerTwitchAppForget, migratedTwitchAppDocument, twitchAppDocumentLimit,
  validTwitchAppInstance, validTwitchAppRevision, validTwitchAppStoredDocument, type TwitchAppStoredDocument } from '#shared/twitch-app-grant';
import type { RouteEncryption } from './route-store.js';

// INVALID_RECORD: a saved record the model cannot read, or a former file that
// cannot be decrypted or parsed, kept until Connect or Forget replaces it
// (#991 Q9). A former record the model refuses is deleted instead (#1858).
export type TwitchAccountResult<T> = { ok: true; value: T } | { ok: false; category: 'STORAGE' | 'INVALID_RECORD' };
export interface TwitchAccountCleared { previous: TwitchAppStoredDocument | null; unknown: boolean }

// The shared model's Twitch grant document (#991) of each instance, with its
// write revision, in its own file; the former file (the browser's former
// record, encrypted) is migrated from the directory beside it.
const DIRECTORY = 'model-twitch-grants', FORMER = 'twitch-accounts';
// The stored {revision, document} JSON, and the former file's bound.
export const twitchAccountPlaintextLimit = (model: TachiaiModel) => twitchAppDocumentLimit(model) + 1024;
const FORMER_LIMIT = 16384;
class Unreadable extends Error {}
class Refused extends Error {}

// The Twitch grant record of each provider instance, as the browser keeps it in
// IndexedDB (apps/web/src/twitch-app-account-store.ts): the same document,
// revision compare-and-set, migration and Forget record. Every document is
// checked by the shared model. Encrypted with the same OS-backed encryption
// and checks as saved routes (route-store.ts): if it is unavailable or weak,
// accounts are unavailable, never stored weakly, and Forget deletes the files
// as ABEMA's does. Operations run one at a time; writes replace the
// instance's file atomically. Nothing here logs a record.
export class TwitchAccountStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly directory: string;
  private readonly formerDirectory: string;
  constructor(userData: string, private readonly encryption: RouteEncryption, private readonly model: () => TachiaiModel) {
    this.directory = join(userData, DIRECTORY); this.formerDirectory = join(userData, FORMER);
  }
  private run<T>(work: () => Promise<T>): Promise<TwitchAccountResult<T>> {
    const next = this.queue.then(work).then(value => ({ ok: true as const, value }),
      error => ({ ok: false as const, category: error instanceof Unreadable ? 'INVALID_RECORD' as const : 'STORAGE' as const }));
    this.queue = next;
    return next;
  }
  private file(instanceId: string): string {
    if (!validTwitchAppInstance(this.model(), instanceId)) throw new Refused();
    return join(this.directory, `${instanceId}.bin`);
  }
  private formerFile(instanceId: string): string {
    if (!validTwitchAppInstance(this.model(), instanceId)) throw new Refused();
    return join(this.formerDirectory, `${instanceId}.bin`);
  }
  // A file's decrypted JSON, or undefined when there is none. Unreadable: the
  // file exists but cannot be decrypted or parsed.
  private async load(file: string, limit: number): Promise<unknown> {
    if (!await this.encryption.available()) throw Error('Unavailable');
    let raw: Buffer;
    try { raw = await readFile(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw Error('Unavailable'); }
    try {
      if (raw.byteLength > limit * 4) throw Error('Size');
      const plaintext = await this.encryption.decrypt(raw);
      if (Buffer.byteLength(plaintext, 'utf8') > limit) throw Error('Size');
      return JSON.parse(plaintext);
    } catch { throw new Unreadable(); }
  }
  private async loadStored(instanceId: string): Promise<TwitchAppStoredDocument | undefined> {
    const value = await this.load(this.file(instanceId), twitchAccountPlaintextLimit(this.model()));
    if (value === undefined) return undefined;
    try {
      if (!validTwitchAppStoredDocument(this.model(), value)) throw Error('Invalid');
      return { revision: value.revision, document: checkedTwitchAppDocument(this.model(), value.document, instanceId) };
    } catch { throw new Unreadable(); }
  }
  // The instance's record. A former file is migrated first: the model's
  // document is written and read back before the former file is deleted. A
  // former file the model refuses is deleted and the instance reads as not
  // connected (user decision, #1858; the browser app keeps such a record under
  // #991 Q9); nothing is revoked for it. One that cannot be read or decrypted
  // is a storage failure or unreadable, and stays. A former file beside the
  // document is left by an interrupted migration and deleted, or was written
  // by an earlier version run since: its Forget (no grant) clears the grant.
  private async readNow(instanceId: string): Promise<TwitchAppStoredDocument | null> {
    const former = this.formerFile(instanceId);
    const stored = await this.loadStored(instanceId);
    if (stored) {
      // An unreadable former file beside the document is deleted; a failed read is not.
      const value = await this.load(former, FORMER_LIMIT).catch(error => { if (error instanceof Unreadable) return undefined; throw error; });
      if (value !== undefined && formerTwitchAppForget(this.model(), value, instanceId)) {
        const cleared = await this.write(instanceId, clearedTwitchAppDocument(this.model(), instanceId));
        await rm(former, { force: true });
        return cleared;
      }
      await rm(former, { force: true }).catch(() => {});
      return stored;
    }
    const value = await this.load(former, FORMER_LIMIT);
    if (value === undefined) return null;
    let migrated: string;
    try { migrated = migratedTwitchAppDocument(this.model(), value, instanceId); }
    catch { await rm(former, { force: true }); return null; }
    const written = await this.write(instanceId, migrated);
    await this.verify(instanceId, written);
    await rm(former, { force: true });
    return written;
  }
  // A copy that does not read back is removed, so the next attempt starts again.
  private async verify(instanceId: string, written: TwitchAppStoredDocument): Promise<void> {
    const copy = await this.loadStored(instanceId).catch(() => undefined);
    if (copy?.revision !== written.revision || copy.document !== written.document) {
      await rm(this.file(instanceId), { force: true });
      throw Error('Verify');
    }
  }
  private async write(instanceId: string, document: string): Promise<TwitchAppStoredDocument> {
    const file = this.file(instanceId), stored = { revision: randomUUID(), document: checkedTwitchAppDocument(this.model(), document, instanceId) };
    const plaintext = JSON.stringify(stored);
    if (Buffer.byteLength(plaintext, 'utf8') > twitchAccountPlaintextLimit(this.model())) throw Error('Size');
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
    return stored;
  }
  read(instanceId: string): Promise<TwitchAccountResult<TwitchAppStoredDocument | null>> {
    return this.run(() => this.readNow(instanceId));
  }
  // Replaces the record only while its revision is still expectedRevision
  // (null: no record). A mismatch changes nothing and answers null. The
  // model must accept the document for this instance.
  replace(instanceId: string, expectedRevision: string | null, document: string): Promise<TwitchAccountResult<TwitchAppStoredDocument | null>> {
    return this.run(async () => {
      if (expectedRevision !== null && !validTwitchAppRevision(this.model(), expectedRevision)) throw new Refused();
      checkedTwitchAppDocument(this.model(), document, instanceId);
      const previous = await this.readNow(instanceId);
      if ((previous?.revision ?? null) !== expectedRevision) return null;
      return this.write(instanceId, document);
    });
  }
  // Forget: replaces any record, even an unreadable one, with the model's
  // cleared record under a new revision, and deletes the former file. A
  // former record not yet migrated is returned when the model reads it, so
  // its token is still revoked. Ordinary reads never erase an unreadable
  // record. Without usable OS encryption the files are deleted instead, as
  // ABEMA's Forget does; an existing record is then reported as unknown.
  clear(instanceId: string): Promise<TwitchAccountResult<TwitchAccountCleared>> {
    return this.run(async () => {
      const file = this.file(instanceId), former = this.formerFile(instanceId);
      if (!await this.encryption.available()) {
        const exists = (path: string) => stat(path).then(() => true, error => (error as NodeJS.ErrnoException).code !== 'ENOENT');
        const existed = await exists(file) || await exists(former);
        await rm(file, { force: true }); await rm(former, { force: true });
        return { previous: null, unknown: existed };
      }
      let previous: TwitchAppStoredDocument | null = null, unknown = false, stored = false;
      try { const value = await this.loadStored(instanceId); stored = value !== undefined; previous = value ?? null; }
      catch (error) { if (!(error instanceof Unreadable)) throw error; unknown = stored = true; }
      let formerValue: unknown;
      try { formerValue = await this.load(former, FORMER_LIMIT); }
      catch (error) { if (!(error instanceof Unreadable)) throw error; unknown = true; }
      if (formerValue !== undefined && !formerTwitchAppForget(this.model(), formerValue, instanceId) && !stored) {
        try { previous = { revision: randomUUID(), document: migratedTwitchAppDocument(this.model(), formerValue, instanceId) }; }
        catch { unknown = true; }
      }
      await this.write(instanceId, clearedTwitchAppDocument(this.model(), instanceId));
      await rm(former, { force: true });
      return { previous, unknown };
    });
  }
  // One record from the renderer's former IndexedDB store, migrated by the
  // model and saved only when this instance has no protected record yet.
  // 'kept' means a protected record already exists, which wins. A saved copy
  // is read back and compared before 'saved' is answered, so the caller may
  // delete its copy. A record the model refuses fails; the page checks each
  // record with the model first and deletes a refused one itself (#1858).
  migrate(instanceId: string, record: unknown): Promise<TwitchAccountResult<'saved' | 'kept'>> {
    return this.run(async () => {
      const document = migratedTwitchAppDocument(this.model(), record, instanceId);
      if (await this.readNow(instanceId) !== null) return 'kept' as const;
      await this.verify(instanceId, await this.write(instanceId, document));
      return 'saved' as const;
    });
  }
}
