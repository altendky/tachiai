import { randomUUID } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { TachiaiModel } from './core.js';
import { writeSynced } from './durable-file.js';

// The sign-in header's Translate checkbox (#1936), as this device last left
// it: the shared model's `tachiai-sign-in-settings` document (one boolean),
// kept in the profile and never synced or exported. Off the first time, and
// off when the document cannot be read, which a change then leaves in place.
// Writes run one at a time and replace the file atomically.
const FILE = 'model-sign-in-settings.json';

type Model = Pick<TachiaiModel, 'signInSettingsNew' | 'signInSettingsFromJson' | 'signInSettingsToJson' | 'signInSettingsSetTranslate' |
  'documentByteLimits'>;
type Settings = ReturnType<TachiaiModel['signInSettingsNew']>;

export class SignInSettingsStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  constructor(directory: string, private readonly model: () => Model) { this.file = join(directory, FILE); }

  // Whether the checkbox is checked.
  translate(): Promise<boolean> {
    return this.run(async () => (await this.read(this.model())).translate).catch(() => false);
  }

  // The user checked or cleared it.
  setTranslate(on: boolean): Promise<void> {
    return this.run(async () => {
      const model = this.model();
      const settings = model.signInSettingsSetTranslate(await this.read(model), on);
      const partial = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeSynced(partial, model.signInSettingsToJson(settings));
        await rename(partial, this.file);
      } finally { await rm(partial, { force: true }).catch(() => {}); }
    }).catch(() => {});
  }

  // The stored settings, or new ones when none are stored; rejects when
  // the stored document cannot be read.
  private async read(model: Model): Promise<Settings> {
    let raw: Buffer;
    try { raw = await readFile(this.file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return model.signInSettingsNew();
      throw error;
    }
    if (raw.byteLength > model.documentByteLimits().signInSettings) throw Error('INVALID_RECORD');
    return model.signInSettingsFromJson(raw);
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }
}
