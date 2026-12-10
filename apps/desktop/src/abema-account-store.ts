import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { withHandle } from '#shared/app-model';
import {
  AbemaAccountError, accountId, accountToken, validAbemaInstanceId, type AbemaAccountGrant, type AbemaAccountValueCore,
} from './abema-account-policy.js';
import { loadCore, loadModel, type TachiaiModel } from './core.js';
import { syncDirectory, writeSynced } from './durable-file.js';
import type { RouteEncryption } from './route-store.js';

// One saved ABEMA account per provider instance. The bearer never leaves the
// main process. Each accepted replacement takes the next generation.
export interface StoredAbemaAccount extends AbemaAccountGrant { acceptedAtMs: number; generation: number }

// The shared model's ABEMA grant record (#991), one file per instance; the
// former schema-1 file is migrated from once (core-data-model.md "Migration").
const DIRECTORY = 'model-abema-grants', FORMER = 'abema-accounts';
// The former file's bound; the document's is the model's (document_byte_limits).
const FORMER_LIMIT = 8192;
type Grant = ReturnType<TachiaiModel['abemaGrantEmpty']>;
// A replacement's temporary file, `<id>.bin.<uuid>.tmp`; one left by an
// interrupted write may hold an encrypted bearer.
const temporary = (name: string) => /^.+\.bin\..*tmp$/.test(name);
const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const failed = (): never => { throw new AbemaAccountError('STORAGE_FAILED'); };
const sameAccount = (a: StoredAbemaAccount, b: StoredAbemaAccount) => a.userId === b.userId && a.bearer === b.bearer &&
  a.expiresAtMs === b.expiresAtMs && a.acceptedAtMs === b.acceptedAtMs && a.generation === b.generation;
const refused = (): never => { throw new AbemaAccountError('REFUSED'); };
// The model's plaintext as text; its bytes are zero-filled.
function text(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } finally { bytes.fill(0); }
}
// Runs the model's `read` on the plaintext; the copy is zero-filled after.
function parsed<T>(plaintext: string, read: (bytes: Uint8Array) => T): T {
  const bytes = Buffer.from(plaintext, 'utf8');
  try { return read(bytes); } finally { bytes.fill(0); }
}

// The account a connected record holds, or null for the record with none.
function account(model: TachiaiModel, grant: Grant): StoredAbemaAccount | null {
  const info = model.abemaGrantInfo(grant);
  if (!info.connected) return null;
  const userId = model.revealAbemaUserId(grant), bearer = model.revealAbemaBearer(grant);
  if (userId === null || bearer === null || !time(info.expiresAtMs) || !time(info.acceptedAtMs) || !time(info.generation)) return failed();
  return { userId, bearer, expiresAtMs: info.expiresAtMs, acceptedAtMs: info.acceptedAtMs, generation: info.generation };
}

// Encrypted with the same OS-backed encryption and checks as saved routes
// (route-store.ts): if it is unavailable or weak, accounts are unavailable,
// never stored weakly. Operations run one at a time; writes replace the file
// atomically.
export class AbemaAccountStore {
  private queue: Promise<unknown> = Promise.resolve();
  // Each instance's latest replacement and the encrypted file it replaced
  // (null: none), until the instance's next write, rollback or Forget.
  private readonly replaced = new Map<string, { record: StoredAbemaAccount; prior: Buffer | null }>();
  private readonly directory: string;
  private readonly formerDirectory: string;
  constructor(userData: string, private readonly encryption: RouteEncryption, private readonly model: () => TachiaiModel = loadModel,
    private readonly core: () => AbemaAccountValueCore = loadCore) {
    this.directory = join(userData, DIRECTORY); this.formerDirectory = join(userData, FORMER);
  }
  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work).catch(error => {
      throw error instanceof AbemaAccountError ? error : new AbemaAccountError('STORAGE_FAILED');
    });
    this.queue = next.catch(() => {});
    return next;
  }
  private async names(directory: string): Promise<string[]> {
    try { return await readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; return failed(); }
  }
  // Deletes the temporary files an interrupted write left, those of
  // `instanceId` or, without it, every one. Runs in the queue, so no write is
  // in progress.
  private async sweep(instanceId?: string): Promise<void> {
    for (const directory of [this.directory, this.formerDirectory])
      for (const name of await this.names(directory))
        if (temporary(name) && (instanceId === undefined || name.startsWith(`${instanceId}.bin.`))) await rm(join(directory, name), { force: true });
  }
  private files(instanceId: string): { file: string; former: string } {
    if (!validAbemaInstanceId(instanceId)) refused();
    return { file: join(this.directory, `${instanceId}.bin`), former: join(this.formerDirectory, `${instanceId}.bin`) };
  }
  private async load(file: string, limit: number): Promise<string | undefined> {
    let raw: Buffer;
    try { raw = await readFile(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; return failed(); }
    if (raw.byteLength > limit * 4 + 1024) failed();
    const plaintext = await this.encryption.decrypt(raw);
    if (Buffer.byteLength(plaintext, 'utf8') > limit) failed();
    return plaintext;
  }
  // Encrypts the record to a new file, verifies that it reads back as
  // itself, then replaces the instance's file with it. canCommit runs just
  // before the replacement; false saves nothing.
  private async write(model: TachiaiModel, file: string, grant: Grant, canCommit: () => boolean = () => true): Promise<void> {
    let plaintext: string;
    try { plaintext = text(model.abemaGrantToStorageBytes(grant)); } catch { return failed(); }
    if (Buffer.byteLength(plaintext, 'utf8') > model.documentByteLimits().abemaGrant) failed();
    if (!await this.encryption.available()) failed();
    const partial = `${file}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeSynced(partial, await this.encryption.encrypt(plaintext));
      if (await this.encryption.decrypt(await readFile(partial)) !== plaintext) failed();
      if (!canCommit()) throw new AbemaAccountError('CANCELLED');
      await rename(partial, file);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      throw error instanceof AbemaAccountError ? error : new AbemaAccountError('STORAGE_FAILED');
    }
  }
  // The instance's record, or null when it has none. A former file is
  // migrated first: the record is written and verified before the former
  // file is deleted. A former file the model cannot migrate stays untouched
  // and the account is unavailable. A record the model refuses is a storage
  // failure and is kept, unless a former file beside it shows an interrupted
  // migration, which then runs again and replaces the record only once the
  // former file is accepted. The record and its rename are flushed to disk
  // before a former file is deleted. The caller frees the record.
  private async readNow(model: TachiaiModel, instanceId: string): Promise<Grant | null> {
    const { file, former } = this.files(instanceId);
    if (!await this.encryption.available()) failed();
    const current = await this.load(file, model.documentByteLimits().abemaGrant);
    if (current !== undefined) {
      let grant: Grant | undefined;
      try { grant = parsed(current, bytes => model.abemaGrantFromStorageBytes(bytes, instanceId)); } catch {}
      if (grant) {
        // A former file left by an interrupted migration is already in the record.
        try { await syncDirectory(this.directory); await rm(former, { force: true }); } catch { grant.free(); return failed(); }
        return grant;
      }
      if (await this.load(former, FORMER_LIMIT) === undefined) return failed();
    }
    const formerText = await this.load(former, FORMER_LIMIT);
    if (formerText === undefined) return null;
    let grant: Grant;
    try { grant = parsed(formerText, bytes => model.migrateFromDesktopAbemaGrant(bytes, instanceId)); } catch { return failed(); }
    try {
      await this.write(model, file, grant);
      await syncDirectory(this.directory);
      await rm(former, { force: true });
    } catch (error) { grant.free(); throw error; }
    return grant;
  }
  read(instanceId: string): Promise<StoredAbemaAccount | null> {
    return this.run(async () => {
      const model = this.model(), grant = await this.readNow(model, instanceId);
      return grant === null ? null : withHandle(grant, handle => account(model, handle));
    });
  }
  // The instances with a saved account, for the renewal timer at startup:
  // those with a file in either place, less those whose record has no
  // account. One that cannot be read is listed, so its failure is reported.
  // Temporary files left by an interrupted write are deleted first.
  list(): Promise<string[]> {
    return this.run(async () => {
      await this.sweep();
      const ids = [...new Set([...await this.names(this.directory), ...await this.names(this.formerDirectory)]
        .map(name => /^(.+)\.bin$/.exec(name)?.[1]).filter(validAbemaInstanceId))].sort();
      const model = this.model(), saved: string[] = [];
      for (const id of ids) {
        let connected = true;
        try {
          const grant = await this.readNow(model, id);
          connected = grant !== null && withHandle(grant, handle => model.abemaGrantInfo(handle).connected);
        } catch {}
        if (connected) saved.push(id);
      }
      return saved;
    });
  }
  // Saves a verified grant in place of any earlier one, as Android's
  // AbemaAccountGrantStore: the model accepts the bearer again (its expiry
  // claim and subject), refuses a clock set back before the earlier
  // acceptance and numbers the next generation, and must agree with the
  // grant as decoded. canCommit runs just before the file is replaced; false
  // saves nothing.
  replace(instanceId: string, grant: AbemaAccountGrant, acceptedAtMs: number, canCommit: () => boolean = () => true): Promise<StoredAbemaAccount> {
    return this.run(async () => {
      const { file } = this.files(instanceId);
      const core = this.core();
      if (!accountId(core, grant.userId) || !accountToken(core, grant.bearer) || !time(grant.expiresAtMs) || !time(acceptedAtMs) ||
        grant.expiresAtMs <= acceptedAtMs) refused();
      this.replaced.delete(instanceId);
      const model = this.model(), saved = await this.readNow(model, instanceId);
      let priorFile: Buffer | null = null;
      try { priorFile = await readFile(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { saved?.free(); return failed(); } }
      // The model refuses the other service's reserved ID (drift 12).
      let previous: Grant;
      try { previous = saved ?? model.abemaGrantEmpty(instanceId); } catch { return refused(); }
      let next: Grant, generation: number;
      try {
        generation = (model.abemaGrantInfo(previous).generation ?? 0) + 1;
        next = model.abemaGrantReplace(previous, grant.userId, grant.bearer, acceptedAtMs);
      } catch { return refused(); }
      finally { previous.free(); }
      try {
        const stored = account(model, next);
        if (!stored || stored.userId !== grant.userId || stored.bearer !== grant.bearer || stored.expiresAtMs !== grant.expiresAtMs ||
          stored.acceptedAtMs !== acceptedAtMs || stored.generation !== generation) return refused();
        await this.write(model, file, next, canCommit);
        this.replaced.set(instanceId, { record: stored, prior: priorFile });
        return stored;
      } finally { next.free(); }
    });
  }
  // A replacement its verification did not accept is rolled back, as
  // Android's store rolls back a published replacement: while the file
  // still holds `replaced`, the file it replaced is put back as it was (or
  // removed, if there was none). The record restored, or null.
  rollback(instanceId: string, replaced: StoredAbemaAccount): Promise<StoredAbemaAccount | null> {
    return this.run(async () => {
      const kept = this.replaced.get(instanceId);
      if (!kept || !sameAccount(kept.record, replaced)) return failed();
      this.replaced.delete(instanceId);
      const { file } = this.files(instanceId);
      const model = this.model(), current = await this.readNow(model, instanceId);
      const holding = current === null ? null : withHandle(current, handle => account(model, handle));
      if (!holding || !sameAccount(holding, replaced)) return failed();
      if (kept.prior === null) {
        await rm(file, { force: true });
        await syncDirectory(this.directory);
        return null;
      }
      const partial = `${file}.${randomUUID()}.tmp`;
      try {
        await writeSynced(partial, kept.prior);
        await rename(partial, file);
        await syncDirectory(this.directory);
      } catch {
        await rm(partial, { force: true }).catch(() => {});
        return failed();
      }
      const restored = await this.readNow(model, instanceId);
      return restored === null ? null : withHandle(restored, handle => account(model, handle));
    });
  }
  // Deletes the saved grant only; the sign-in browser's login is kept. The
  // former file goes first, so an interrupted Forget never brings an older
  // grant back; then any temporary file an interrupted write left for it.
  // None of this needs the OS encryption.
  forget(instanceId: string): Promise<void> {
    return this.run(async () => {
      const { file, former } = this.files(instanceId);
      this.replaced.delete(instanceId);
      await rm(former, { force: true });
      await rm(file, { force: true });
      await this.sweep(instanceId);
    });
  }
}
