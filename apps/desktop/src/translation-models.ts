import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  TranslationModelChoice, TranslationModelFile, TranslationModelLifecycle, TranslationModelLifecycleOperation,
  TranslationModelLifecycleOutcome, TranslationModelSet,
} from '../../../build/core/node/tachiai_core_web.js';
import type { TachiaiCore } from './core.js';
import type { TextEngine } from './text-engine.js';

// The shared translator's models on desktop (#950; the iPhone's
// BergamotEngine): Firefox's models, chosen, fetched, checked and named by
// the core's rules (`translation_model_*`), translated by the text engine
// process. The core's lifecycle (`translation_model_lifecycle_*`) decides
// when the models list is fetched, when a pair's set is downloaded or tried
// again and which sets stay loaded; this does the requests, the files and the
// engine calls. Models are fetched only while a translation switch is on,
// only from the addresses the core names, without following redirects, over
// the system network and never a provider's route. Desktop takes Firefox
// desktop's larger models (not `low_memory`), as Firefox desktop does. Text,
// translations and addresses are never logged.

// One GET's answer: its status and body.
export interface ModelResponse { status: number; body: AsyncIterable<Uint8Array> }
// GETs a URL the core named, following no redirect; rejects on a network error.
export type ModelFetch = (url: string, signal: AbortSignal) => Promise<ModelResponse>;

type Core = Pick<TachiaiCore, 'translationModelLimits' | 'translationModelLifecycleNew' | 'translationModelLifecycleApply' |
  'translationModelRecordsAccepted' | 'translationModelChoice' | 'translationModelLanguage' | 'translationModelTargetSupported' |
  'translationModelInstalled' | 'translationModelInstalledText' | 'translationModelFetchAllowed' | 'translationModelFetchedAccepted' |
  'translationModelDownloadNew' | 'translationModelDownloadPush' | 'translationModelEngineFiles' | 'translationModelStale'>;

// Bounds on the waits; a stalled download fails and is retried later by the
// lifecycle's rule.
const RECORDS_TIMEOUT_MS = 60_000;
const FILE_TIMEOUT_MS = 30 * 60_000;

class Failure extends Error {}
const fail = (): never => { throw new Failure('unavailable'); };

export class TranslationModels {
  private readonly limits;
  private readonly lifecycle: TranslationModelLifecycle;
  private records?: string;
  private recordsRead = false;
  private fetching?: Promise<void>;
  // Each set's installation under way, by directory.
  private readonly installing = new Map<string, Promise<void>>();
  // Every model load and translation in turn: the engine serves one at a time.
  private queue: Promise<unknown> = Promise.resolve();

  // `root` is the local cache folder holding `translation-models/`.
  constructor(private readonly core: Core, private readonly root: string, private readonly fetch: ModelFetch,
    private readonly engine: Pick<TextEngine, 'load' | 'translate' | 'unload'>, private readonly clock: () => number = Date.now) {
    this.limits = core.translationModelLimits();
    this.lifecycle = core.translationModelLifecycleNew();
  }

  // Whether some language translates into `target` (the models' tag);
  // undefined while that is not known.
  async supportsTarget(target: string, enabled: boolean): Promise<boolean | undefined> {
    const records = await this.recordsList(enabled);
    if (records === undefined) return undefined;
    try { return this.core.translationModelTargetSupported(records, target, false); } catch { return undefined; }
  }

  // Whether `source` (a plain language subtag) translates into `target`;
  // undefined while that is not known.
  async supportsPair(source: string, target: string, enabled: boolean): Promise<boolean | undefined> {
    const records = await this.recordsList(enabled);
    if (records === undefined) return undefined;
    try { return this.choice(records, source, target).kind !== 'unsupported'; } catch { return undefined; }
  }

  // Makes sure the pair's sets are on the device; rejects when they cannot be.
  async prepare(source: string, target: string, enabled: boolean): Promise<void> {
    for (const set of await this.sets(source, target, enabled)) await this.install(set, source, target, enabled);
  }

  async translate(text: string, source: string, target: string): Promise<string> {
    let shown = text;
    for (const set of await this.sets(source, target, false)) {
      const input = shown;
      shown = await this.serial(async () => {
        await this.load(set);
        const [translated] = await this.engine.translate(set.directory, [input]);
        return translated ?? fail();
      });
    }
    return shown;
  }

  // The engine ended (idle, crashed or stopped): its models are gone.
  engineEnded(): void { this.step({ kind: 'engineEnded' }); }

  // ---- The models list

  // The list as stored, fetched again when the lifecycle says so (once a
  // week while a switch is on).
  private async recordsList(enabled: boolean): Promise<string | undefined> {
    if (!this.recordsRead) {
      this.recordsRead = true;
      let fetchedAtMs: number | null = null;
      try {
        const file = this.file(this.limits.recordsPath), [body, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
        this.records = body; fetchedAtMs = Math.trunc(info.mtimeMs);
      } catch { /* None stored. */ }
      this.step({ kind: 'recordsStored', fetchedAtMs });
    }
    const outcome = this.step({ kind: 'records', enabled, nowMs: this.clock() });
    if (outcome.kind === 'records') {
      if (outcome.step === 'wait') await this.fetching;
      else if (outcome.step === 'fetch') {
        this.fetching = this.fetchRecords();
        await this.fetching; this.fetching = undefined;
      }
    }
    return this.records;
  }

  // Fetches the list, keeps it only when the core accepts it, then tells the
  // lifecycle.
  private async fetchRecords(): Promise<void> {
    try {
      const body = await this.download(this.limits.recordsUrl, this.limits.recordsMaxBytes, RECORDS_TIMEOUT_MS);
      const accepted = this.core.translationModelRecordsAccepted(body) ?? fail();
      await mkdir(this.file(this.limits.directory), { recursive: true });
      await atomicWrite(this.file(this.limits.recordsPath), body);
      this.records = accepted;
      this.step({ kind: 'recordsDone', fetched: true, nowMs: this.clock() });
    } catch {
      this.step({ kind: 'recordsDone', fetched: false, nowMs: this.clock() });
    }
  }

  private choice(records: string, source: string, target: string): TranslationModelChoice {
    return this.core.translationModelChoice(records, this.core.translationModelLanguage(source), target, false);
  }

  private async sets(source: string, target: string, enabled: boolean): Promise<TranslationModelSet[]> {
    const records = await this.recordsList(enabled) ?? fail();
    const choice = this.choice(records, source, target);
    return choice.kind === 'sets' ? choice.sets : fail();
  }

  // ---- The files

  // Downloads and checks a set's files unless its marker says they are in
  // place, when the lifecycle allows, then removes the pair's other versions.
  private async install(set: TranslationModelSet, source: string, target: string, enabled: boolean): Promise<void> {
    const outcome = this.step({ kind: 'install', source, target, directory: set.directory, installed: await this.installed(set),
      enabled, nowMs: this.clock() });
    if (outcome.kind !== 'install') return fail();
    const next = outcome.step;
    if (next === 'ready') return;
    if (next === 'notDue') fail();
    if (next === 'wait') { await (this.installing.get(set.directory) ?? fail()); return; }
    const work = this.downloadSet(set);
    this.installing.set(set.directory, work);
    let ready = false;
    try { await work; ready = true; } finally {
      this.installing.delete(set.directory);
      this.step({ kind: 'installDone', directory: set.directory, installed: ready, nowMs: this.clock() });
    }
    await this.removeStale(set);
  }

  private async installed(set: TranslationModelSet): Promise<boolean> {
    let marker: string | null = null;
    try { marker = await readFile(join(this.file(set.directory), 'installed'), 'utf8'); } catch { /* Not installed. */ }
    return this.core.translationModelInstalled(set, marker);
  }

  private async downloadSet(set: TranslationModelSet): Promise<void> {
    const folder = this.file(set.directory);
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    try {
      for (const file of set.files) await this.downloadFile(file);
      await atomicWrite(join(folder, 'installed'), new TextEncoder().encode(this.core.translationModelInstalledText(set)));
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  // Fetches one file compressed to a temporary file, then decompresses it
  // through the core, which checks both forms' sizes and SHA-256.
  private async downloadFile(file: TranslationModelFile): Promise<void> {
    if (!this.core.translationModelFetchAllowed(file)) fail();
    const target = this.file(file.path), fetched = target + '.zst', partial = target + '.part';
    try {
      const size = await this.downloadTo(file.url, fetched, file.size);
      if (!this.core.translationModelFetchedAccepted(file, size)) fail();
      const checking = this.core.translationModelDownloadNew(file), output = createWriteStream(partial);
      try {
        for await (const chunk of createReadStream(fetched, { highWaterMark: 1 << 20 })) {
          await write(output, this.core.translationModelDownloadPush(checking, chunk as Uint8Array, false));
        }
        await write(output, this.core.translationModelDownloadPush(checking, new Uint8Array(), true));
        await close(output);
      } catch (error) { output.destroy(); throw error; } finally { checking.free(); }
      await rename(partial, target);
    } finally {
      await rm(fetched, { force: true }).catch(() => {});
      await rm(partial, { force: true }).catch(() => {});
    }
  }

  // Removes the pair's other versions, and entries whose names no set has.
  private async removeStale(set: TranslationModelSet): Promise<void> {
    const base = this.file(this.limits.directory), found: string[] = [];
    for (const pair of await readdir(base, { withFileTypes: true }).catch(() => [])) {
      if (!pair.isDirectory()) continue;
      for (const version of await readdir(join(base, pair.name)).catch(() => [] as string[]))
        found.push(`${this.limits.directory}/${pair.name}/${version}`);
    }
    for (const stale of this.core.translationModelStale([set], found)) {
      await this.unload(this.step({ kind: 'removed', directory: stale }));
      await rm(this.file(stale), { recursive: true, force: true }).catch(() => {});
    }
  }

  // ---- Loaded models

  private async load(set: TranslationModelSet): Promise<void> {
    const outcome = this.step({ kind: 'load', directory: set.directory });
    if (outcome.kind === 'load' && outcome.step === 'loaded') return;
    const files = this.core.translationModelEngineFiles(set);
    if (!files || !(await this.installed(set))) return fail();
    await this.engine.load(set.directory, { model: this.file(files.model), shortlist: this.file(files.shortlist),
      sourceVocabulary: this.file(files.sourceVocabulary), targetVocabulary: this.file(files.targetVocabulary) });
    await this.unload(this.step({ kind: 'loaded', directory: set.directory }));
  }

  // Unloads the sets the lifecycle names.
  private async unload(outcome: TranslationModelLifecycleOutcome): Promise<void> {
    if (outcome.kind !== 'unload') return;
    for (const directory of outcome.directories) await this.engine.unload(directory).catch(() => {});
  }

  // Applies one operation to the lifecycle.
  private step(operation: TranslationModelLifecycleOperation): TranslationModelLifecycleOutcome {
    return this.core.translationModelLifecycleApply(this.lifecycle, [operation])[0]!;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  // ---- Network and storage

  // A whole answer of at most `limit` bytes.
  private async download(url: string, limit: number, timeoutMs: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    await this.get(url, timeoutMs, chunk => {
      total += chunk.length; if (total > limit) fail();
      chunks.push(chunk);
    });
    return Buffer.concat(chunks, total);
  }

  // Writes an answer to `path`, at most `limit` bytes; resolves its size.
  private async downloadTo(url: string, path: string, limit: number): Promise<number> {
    const output = createWriteStream(path);
    let total = 0;
    try {
      await this.get(url, FILE_TIMEOUT_MS, async chunk => {
        total += chunk.length; if (total > limit) fail();
        await write(output, chunk);
      });
      await close(output);
    } catch (error) { output.destroy(); throw error; }
    return total;
  }

  private async get(url: string, timeoutMs: number, each: (chunk: Uint8Array) => void | Promise<void>): Promise<void> {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetch(url, controller.signal);
      if (response.status !== 200) fail();
      for await (const chunk of response.body) { if (controller.signal.aborted) fail(); await each(chunk); }
      if (controller.signal.aborted) fail();
    } catch (error) {
      controller.abort();
      throw error instanceof Failure ? error : new Failure('unavailable');
    } finally { clearTimeout(timer); }
  }

  // A path the core named, relative to the root, with `/` separators.
  private file(relative: string): string { return join(this.root, ...relative.split('/')); }
}

export function write(output: NodeJS.WritableStream, bytes: Uint8Array): Promise<void> {
  if (!bytes.length) return Promise.resolve();
  return new Promise((resolve, reject) => output.write(bytes, error => error ? reject(error) : resolve()));
}

export function close(output: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve, reject) => { output.on('error', reject); output.end(() => resolve()); });
}

export async function atomicWrite(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = path + '.part';
  try { await writeFile(temporary, bytes); await rename(temporary, path); } finally { await rm(temporary, { force: true }).catch(() => {}); }
}
