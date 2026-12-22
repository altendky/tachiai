import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  FrameTextModelFile, FrameTextModelLifecycle, FrameTextModelLifecycleOperation, FrameTextModelLifecycleOutcome, FrameTextModelSet,
} from '../../../build/core/node/tachiai_core_web.js';
import type { TachiaiCore } from './core.js';
import type { TextEngine, TextEngineFrame, TextEngineLine } from './text-engine.js';
import { atomicWrite, close, write, type ModelResponse } from './translation-models.js';

// The text recognizer on desktop (#950; the iPhone's FrameTextOcr): the core's
// PaddleOCR in the text engine process, with its models chosen, fetched,
// checked and named by the core's rules (`frame_text_model_*`). The core's
// lifecycle (`frame_text_model_lifecycle_*`) decides when the models are
// downloaded or tried again; this does the requests, the files and the
// engine calls. Models are fetched only when recognition is wanted, only
// from the addresses the core names, following only the one redirect to
// ModelScope's download CDN the core allows (its address carries a
// time-limited key and is never logged or kept), over the system network
// and never a provider's route. Pictures and the text read from them pass in
// memory only: nothing here logs, stores or sends them.

// GETs a URL the core named, following a redirect only where `redirect`
// accepts its target; rejects on a network error or a refused redirect.
export type RecognitionModelFetch = (url: string, signal: AbortSignal, redirect: (to: string) => boolean) => Promise<ModelResponse>;

type Core = Pick<TachiaiCore, 'frameTextModelLimits' | 'frameTextModelSet' | 'frameTextModelFetchAllowed' | 'frameTextModelRedirectAllowed' |
  'frameTextModelInstalledText' | 'frameTextModelInstalled' | 'frameTextModelStale' | 'frameTextModelEngineFiles' | 'frameTextModelDownloadNew' |
  'frameTextModelDownloadPush' | 'frameTextModelLifecycleNew' | 'frameTextModelLifecycleApply'>;

// Two threads read a frame fastest on the phone (#1751, the iPhone's
// FrameTextOcr); only Japanese characters are read, as there.
const THREADS = 2;
const JAPANESE_ONLY = true;
// A stalled download fails and is retried later by the lifecycle's rule.
const FILE_TIMEOUT_MS = 30 * 60_000;

class Failure extends Error {}
const fail = (): never => { throw new Failure('unavailable'); };

export class TextRecognition {
  private readonly set: FrameTextModelSet;
  private readonly lifecycle: FrameTextModelLifecycle;
  private installing?: Promise<void>;
  private loaded = false;
  // Every load and recognition in turn: the engine serves one at a time.
  private queue: Promise<unknown> = Promise.resolve();

  // `root` is the local cache folder holding `text-recognition-models/`.
  constructor(private readonly core: Core, private readonly root: string, private readonly fetch: RecognitionModelFetch,
    private readonly engine: Pick<TextEngine, 'loadRecognizer' | 'recognize' | 'unloadRecognizer'>, private readonly clock: () => number = Date.now) {
    this.set = core.frameTextModelSet();
    this.lifecycle = core.frameTextModelLifecycleNew();
  }

  // The lines of text in `frame`, its models installed first while
  // `enabled` (a Translate switch or checkbox is on); rejects when they
  // cannot be, or the engine fails, with no detail.
  async recognize(frame: TextEngineFrame, enabled: boolean): Promise<TextEngineLine[]> {
    await this.install(enabled);
    return this.serial(async () => {
      if (!this.loaded) {
        const files = this.core.frameTextModelEngineFiles(this.set) ?? fail();
        if (!await this.installed()) fail();
        await this.engine.loadRecognizer({ detection: this.file(files.detection), recognition: this.file(files.recognition) }, THREADS, JAPANESE_ONLY);
        this.loaded = true;
      }
      return this.engine.recognize(frame);
    });
  }

  // Lets go of the recognizer's models; the next recognition loads them again.
  unload(): Promise<void> {
    return this.serial(async () => {
      if (!this.loaded) return;
      this.loaded = false;
      await this.engine.unloadRecognizer().catch(() => {});
    });
  }

  // The engine ended (idle, crashed or stopped): its recognizer is gone.
  engineEnded(): void { this.loaded = false; }

  // ---- The files

  // Downloads and checks the set's files unless its marker says they are in
  // place, when the lifecycle allows, then removes other sets.
  private async install(enabled: boolean): Promise<void> {
    const outcome = this.step({ kind: 'install', installed: await this.installed(), enabled, nowMs: this.clock() });
    if (outcome.kind !== 'install') return fail();
    const next = outcome.step;
    if (next === 'ready') return;
    if (next === 'notDue') fail();
    if (next === 'wait') { await (this.installing ?? fail()); return; }
    const work = this.downloadSet();
    this.installing = work;
    let ready = false;
    try { await work; ready = true; } finally {
      this.installing = undefined;
      this.step({ kind: 'installDone', ready, nowMs: this.clock() });
    }
    await this.removeStale();
  }

  private async installed(): Promise<boolean> {
    let marker: string | null = null;
    try { marker = await readFile(join(this.file(this.set.directory), 'installed'), 'utf8'); } catch { /* Not installed. */ }
    return this.core.frameTextModelInstalled(this.set, marker);
  }

  private async downloadSet(): Promise<void> {
    const folder = this.file(this.set.directory);
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    try {
      for (const file of this.set.files) await this.downloadFile(file);
      await atomicWrite(join(folder, 'installed'), new TextEncoder().encode(this.core.frameTextModelInstalledText(this.set)));
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  // Fetches one file to a temporary name through the core's check of its
  // size and SHA-256, then moves it into place.
  private async downloadFile(file: FrameTextModelFile): Promise<void> {
    if (!this.core.frameTextModelFetchAllowed(file)) fail();
    const target = this.file(file.path), partial = target + '.part';
    const checking = this.core.frameTextModelDownloadNew(file), output = createWriteStream(partial);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), FILE_TIMEOUT_MS);
    try {
      const response = await this.fetch(file.url, controller.signal,
        to => this.core.frameTextModelRedirectAllowed(this.set, file.url, to));
      if (response.status !== 200) fail();
      for await (const chunk of response.body) {
        if (controller.signal.aborted) fail();
        this.core.frameTextModelDownloadPush(checking, chunk, false);
        await write(output, chunk);
      }
      if (controller.signal.aborted) fail();
      this.core.frameTextModelDownloadPush(checking, new Uint8Array(), true);
      await close(output);
      await rename(partial, target);
    } catch {
      controller.abort();
      output.destroy();
      throw new Failure('unavailable');
    } finally {
      clearTimeout(timer);
      checking.free();
      await rm(partial, { force: true }).catch(() => {});
    }
  }

  // Removes every entry under `text-recognition-models/` but the set's own.
  private async removeStale(): Promise<void> {
    const base = this.file(this.core.frameTextModelLimits().directory);
    const found = (await readdir(base).catch(() => [] as string[])).map(name => `${this.core.frameTextModelLimits().directory}/${name}`);
    for (const stale of this.core.frameTextModelStale(this.set, found)) await rm(this.file(stale), { recursive: true, force: true }).catch(() => {});
  }

  // Applies one operation to the lifecycle.
  private step(operation: FrameTextModelLifecycleOperation): FrameTextModelLifecycleOutcome {
    return this.core.frameTextModelLifecycleApply(this.lifecycle, [operation])[0]!;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  // A path the core named, relative to the root, with `/` separators.
  private file(relative: string): string { return join(this.root, ...relative.split('/')); }
}
