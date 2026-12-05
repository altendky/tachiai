import { AppConfigStore } from './app-config';
import { validRequest, type QualityKind, type QualityRequest } from './quality';
import type { QualityDefaults, QualityStore } from './quality-store';

export const appSourceId = (source: { instanceId: string; id: string }) => `${source.instanceId}:${source.id}`;
const identity = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
const refused = () => Error('Stream quality preferences unavailable.');

// Public numeric preferences only, bound to both provider instance and item.
// They are part of each configured stream in the setup bundle (#991), as on
// Android, so a removed item's preferences go with it.
export class AppQualityStore implements QualityStore {
  private readonly setup = new AppConfigStore();
  private readonly allowed: Set<string>;
  constructor(ids: readonly string[]) {
    if (ids.some(id => !identity(id))) throw refused();
    this.allowed = new Set(ids);
  }
  read(): Promise<QualityDefaults> { return this.setup.quality().catch(() => { throw refused(); }); }
  async save(id: string, kind: QualityKind, request: QualityRequest) {
    if (!this.allowed.has(id) || !['video', 'audio'].includes(kind) || !validRequest(request, kind)) throw refused();
    const [instance, stream] = id.split(':');
    await this.setup.change(edit => edit.setQuality(instance, stream, kind, request)).catch(() => { throw refused(); });
    return this.read();
  }
  subscribe(changed: () => void): () => void { return this.setup.subscribe(changed); }
  async close() { this.setup.close(); }
}
