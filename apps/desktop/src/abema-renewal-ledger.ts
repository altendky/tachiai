import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AbemaGrantGeneration, AbemaRenewalAttempt, AbemaRenewalDisposition, AbemaRenewalPlan, AbemaRenewalPolicy,
} from '../../../build/core/node/tachiai_core_web.js';
import { validAbemaInstanceId } from './abema-account-policy.js';
import type { TachiaiCore } from './core.js';
import type { RouteEncryption } from './route-store.js';

// ABEMA's renewal plans (#969, #991), as Android's AbemaRenewalJobLedger:
// one plan per provider instance with a saved account, which the shared
// core's rules start, consume and settle. Public scheduling metadata only:
// generation numbers, times, attempt counts and dispositions, never a grant.
// It outlives the app, so an attempt is counted once even across restarts.

export type AbemaRenewalLedgerCore = Pick<TachiaiCore, 'abemaRenewalConsume' | 'abemaRenewalPolicy' | 'abemaRenewalReconcile' | 'abemaRenewalSettle'>;
export interface AbemaRenewalLedgerEntry { instanceId: string; plan: AbemaRenewalPlan }
export interface AbemaRenewalLedgerStorage {
  read(): Promise<AbemaRenewalLedgerEntry[]>;
  write(entries: AbemaRenewalLedgerEntry[]): Promise<void>;
}

const FILE = 'abema-renewal-jobs.bin';
// Android's ledger limit, and at most one plan per provider instance.
const PLAINTEXT_LIMIT = 16 * 1024;
export const MAXIMUM_RENEWAL_PLANS = 32;
const DISPOSITIONS: readonly AbemaRenewalDisposition[] = ['due', 'retry', 'running', 'completed', 'deferredInterrupted', 'deferredStop',
  'deferredInteraction', 'deferredStorage', 'deferredFailure', 'deferredCleanup', 'exhausted'];
const KEYS = 'acceptedWallMs,attempts,disposition,dueWallMs,earlyAttempts,expiresWallMs,generation,instanceId';
const count = (value: unknown, maximum: number): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// Android's AbemaRenewalJobEntry checks: a plan due no earlier than the
// first lead before expiry, at most the policy's attempts, and counts that
// fit its disposition.
export function validRenewalPlan(plan: AbemaRenewalPlan, policy: AbemaRenewalPolicy): boolean {
  const { generation, dueWallMs, attempts, earlyAttempts, disposition } = plan;
  return Number.isSafeInteger(generation.generation) && generation.generation > 0 && time(generation.acceptedWallMs) &&
    time(generation.expiresWallMs) && generation.expiresWallMs > generation.acceptedWallMs &&
    time(dueWallMs) && dueWallMs >= generation.expiresWallMs - policy.leadMs &&
    count(attempts, policy.expiredAttempts) && count(earlyAttempts, policy.earlyStepsMs.length) && DISPOSITIONS.includes(disposition) &&
    (disposition !== 'due' || attempts === 0 && earlyAttempts === 0) &&
    (disposition !== 'running' || attempts + earlyAttempts > 0) &&
    (disposition !== 'retry' || attempts < policy.expiredAttempts && attempts + earlyAttempts > 0);
}

function decode(value: unknown, policy: AbemaRenewalPolicy): AbemaRenewalLedgerEntry[] {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'entries,schema') throw Error('Invalid');
  const { schema, entries } = value as Record<string, unknown>;
  if (schema !== 1 || !Array.isArray(entries) || entries.length > MAXIMUM_RENEWAL_PLANS) throw Error('Invalid');
  const decoded = entries.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join(',') !== KEYS) throw Error('Invalid');
    const field = item as Record<string, unknown>;
    if (!validAbemaInstanceId(field.instanceId)) throw Error('Invalid');
    const plan = {
      generation: { generation: field.generation, acceptedWallMs: field.acceptedWallMs, expiresWallMs: field.expiresWallMs } as AbemaGrantGeneration,
      dueWallMs: field.dueWallMs, attempts: field.attempts, earlyAttempts: field.earlyAttempts, disposition: field.disposition,
    } as AbemaRenewalPlan;
    if (!validRenewalPlan(plan, policy)) throw Error('Invalid');
    return { instanceId: field.instanceId, plan };
  });
  if (new Set(decoded.map(entry => entry.instanceId)).size !== decoded.length) throw Error('Invalid');
  return decoded;
}
const encode = (entries: readonly AbemaRenewalLedgerEntry[]) => JSON.stringify({ schema: 1, entries: entries.map(({ instanceId, plan }) => ({
  instanceId, generation: plan.generation.generation, acceptedWallMs: plan.generation.acceptedWallMs, expiresWallMs: plan.generation.expiresWallMs,
  dueWallMs: plan.dueWallMs, attempts: plan.attempts, earlyAttempts: plan.earlyAttempts, disposition: plan.disposition,
})) });

// Encrypted with the same OS-backed encryption and checks as saved routes and
// accounts; if it is unavailable or weak, nothing is stored. Writes replace
// the file atomically. A missing file is an empty ledger.
export class AbemaRenewalLedgerStore implements AbemaRenewalLedgerStorage {
  private readonly file: string;
  constructor(directory: string, private readonly encryption: RouteEncryption, private readonly policy: AbemaRenewalPolicy) {
    this.file = join(directory, FILE);
  }
  async read(): Promise<AbemaRenewalLedgerEntry[]> {
    if (!await this.encryption.available()) throw Error('Unavailable');
    let raw: Buffer;
    try { raw = await readFile(this.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    if (raw.byteLength > PLAINTEXT_LIMIT * 4) throw Error('Size');
    const plaintext = await this.encryption.decrypt(raw);
    if (Buffer.byteLength(plaintext, 'utf8') > PLAINTEXT_LIMIT) throw Error('Size');
    return decode(JSON.parse(plaintext), this.policy);
  }
  async write(entries: AbemaRenewalLedgerEntry[]): Promise<void> {
    const plaintext = encode(entries);
    // What is written must read back.
    decode(JSON.parse(plaintext), this.policy);
    if (Buffer.byteLength(plaintext, 'utf8') > PLAINTEXT_LIMIT) throw Error('Size');
    if (!await this.encryption.available()) throw Error('Unavailable');
    const partial = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(partial, await this.encryption.encrypt(plaintext), { mode: 0o600, flag: 'wx' });
      await rename(partial, this.file);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      throw error;
    }
  }
}

const pending = (plan: AbemaRenewalPlan) => plan.disposition === 'due' || plan.disposition === 'retry';
export { pending as renewalPlanPending };

// The plans in memory and on disk. Operations run one at a time. The first
// marks a plan that was running when the app last stopped as interrupted.
// A failed read or write refuses the ledger for the rest of this run:
// resetting it could repeat an uncertain provider attempt.
export class AbemaRenewalLedger {
  private entries?: AbemaRenewalLedgerEntry[];
  private refused = false;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly storage: AbemaRenewalLedgerStorage, private readonly core: AbemaRenewalLedgerCore) {}

  private run<T>(work: (entries: AbemaRenewalLedgerEntry[]) => Promise<T> | T): Promise<T> {
    const next = this.queue.then(async () => {
      if (this.refused) throw Error('Refused');
      if (!this.entries) {
        try {
          const loaded = await this.storage.read();
          const recovered = loaded.map(entry => entry.plan.disposition === 'running'
            ? { ...entry, plan: { ...entry.plan, disposition: 'deferredInterrupted' as const } } : entry);
          if (recovered.some((entry, index) => entry !== loaded[index])) await this.storage.write(recovered);
          this.entries = recovered;
        } catch (error) { this.refused = true; throw error; }
      }
      return work(this.entries);
    });
    this.queue = next.catch(() => {});
    return next;
  }
  private async commit(entries: AbemaRenewalLedgerEntry[]) {
    try { await this.storage.write(entries); this.entries = entries; }
    catch (error) { this.refused = true; throw error; }
  }
  private replace(entries: AbemaRenewalLedgerEntry[], instanceId: string, plan: AbemaRenewalPlan | undefined) {
    return this.commit([...entries.filter(entry => entry.instanceId !== instanceId), ...plan ? [{ instanceId, plan }] : []]);
  }

  // The instance's plan, or undefined; only after an operation has loaded the ledger.
  plan(instanceId: string): AbemaRenewalPlan | undefined { return this.entries?.find(entry => entry.instanceId === instanceId)?.plan; }
  instances(): Promise<string[]> { return this.run(entries => entries.map(entry => entry.instanceId)); }

  // The instance's current grant generation, or null without a grant.
  reconcile(instanceId: string, generation: AbemaGrantGeneration | null): Promise<AbemaRenewalPlan | undefined> {
    return this.run(async entries => {
      const prior = entries.find(entry => entry.instanceId === instanceId)?.plan;
      const decision = this.core.abemaRenewalReconcile(prior ?? null, generation);
      if (decision.kind === 'kept') return prior;
      if (decision.kind === 'removed') { if (prior) await this.replace(entries, instanceId, undefined); return undefined; }
      if (!prior && entries.length >= MAXIMUM_RENEWAL_PLANS) throw Error('Full');
      await this.replace(entries, instanceId, decision.plan);
      return decision.plan;
    });
  }
  // Records one provider attempt before it starts; undefined when the plan admits none.
  consume(instanceId: string, generation: AbemaGrantGeneration, wallMs: number): Promise<AbemaRenewalAttempt | undefined> {
    return this.run(async entries => {
      const plan = entries.find(entry => entry.instanceId === instanceId)?.plan;
      const consumed = plan && this.core.abemaRenewalConsume(plan, generation, wallMs);
      if (!consumed) return undefined;
      await this.replace(entries, instanceId, consumed.plan);
      return consumed.attempt;
    });
  }
  settle(instanceId: string, attempt: AbemaRenewalAttempt, disposition: AbemaRenewalDisposition, wallMs: number,
    retrySafe: boolean): Promise<AbemaRenewalPlan | undefined> {
    return this.run(async entries => {
      const plan = entries.find(entry => entry.instanceId === instanceId)?.plan;
      const settled = plan && this.core.abemaRenewalSettle(plan, attempt, disposition, wallMs, retrySafe);
      if (!settled) return undefined;
      await this.replace(entries, instanceId, settled.plan);
      return settled.plan;
    });
  }
  // A waiting plan that can no longer run (for example, its attempt was refused).
  defer(instanceId: string, disposition: AbemaRenewalDisposition): Promise<void> {
    return this.run(async entries => {
      const plan = entries.find(entry => entry.instanceId === instanceId)?.plan;
      if (!plan || !pending(plan) && plan.disposition !== 'running') return;
      await this.replace(entries, instanceId, { ...plan, disposition });
    });
  }
}
