import { autoPreferences, copyRequest, validRequest, type QualityKind, type QualityRequest } from './quality';
import type { QualityDefaults, QualityStore } from './quality-store';

export const appSourceId = (source: { instanceId: string; id: string }) => `${source.instanceId}:${source.id}`;
const identity = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
const refused = () => Error('Stream quality preferences unavailable.');

// Public numeric preferences only, bound to both provider instance and item.
// Removed items cannot transfer their preferences to a newly created item.
export class AppQualityStore implements QualityStore {
  private readonly database: Promise<IDBDatabase>;
  private readonly channel?: BroadcastChannel;
  private readonly allowed: Set<string>;
  constructor(ids: readonly string[]) {
    if (ids.some(id => !identity(id))) throw refused();
    this.allowed = new Set(ids);
    try { this.channel = new BroadcastChannel('tachiai-app-quality-v1'); } catch {}
    this.database = new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-app-quality', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('defaults');
      open.onerror = open.onblocked = () => reject(refused());
      open.onsuccess = () => {
        const db = open.result;
        if (db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains('defaults')) { db.close(); reject(refused()); return; }
        db.onversionchange = () => db.close(); resolve(db);
      };
    });
    void this.database.catch(() => {});
  }
  private async transaction(update?: { id: string; kind: QualityKind; request: QualityRequest }): Promise<QualityDefaults> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('defaults', update ? 'readwrite' : 'readonly'), store = tx.objectStore('defaults'); let result: QualityDefaults;
      tx.onabort = tx.onerror = () => reject(refused()); tx.oncomplete = () => resolve(result);
      const read = store.get('record');
      read.onsuccess = () => {
        try {
          const value = read.result;
          result = {};
          if (value !== undefined) {
            if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'defaults,schema' || value.schema !== 1 ||
                !value.defaults || typeof value.defaults !== 'object' || Array.isArray(value.defaults) || JSON.stringify(value).length > 262144 || Object.keys(value.defaults).length > 512) throw refused();
            for (const [id, raw] of Object.entries(value.defaults)) {
              const preferences = raw as Record<string, unknown>;
              if (!identity(id) || !preferences || typeof preferences !== 'object' || Array.isArray(preferences) || Object.keys(preferences).sort().join(',') !== 'audio,video' ||
                  !validRequest(preferences.video, 'video') || !validRequest(preferences.audio, 'audio')) throw refused();
              result[id] = { video: copyRequest(preferences.video), audio: copyRequest(preferences.audio) };
            }
          }
          if (update) {
            // Prune records for removed public items only as part of an explicit save.
            for (const id of Object.keys(result)) if (!this.allowed.has(id)) delete result[id];
            result[update.id] = { ...(result[update.id] ?? autoPreferences()), [update.kind]: copyRequest(update.request) };
            if (!result[update.id].video && !result[update.id].audio) delete result[update.id];
            store.put({ schema: 1, defaults: result }, 'record');
          }
        } catch { tx.abort(); }
      };
    });
  }
  read() { return this.transaction(); }
  async save(id: string, kind: QualityKind, request: QualityRequest) {
    if (!this.allowed.has(id) || !['video', 'audio'].includes(kind) || !validRequest(request, kind)) throw refused();
    const result = await this.transaction({ id, kind, request }); try { this.channel?.postMessage('committed'); } catch {} return result;
  }
  subscribe(changed: () => void): () => void {
    const listener = (event: MessageEvent) => { if (event.data === 'committed') changed(); };
    this.channel?.addEventListener('message', listener); window.addEventListener('focus', changed);
    return () => { this.channel?.removeEventListener('message', listener); window.removeEventListener('focus', changed); };
  }
  async close() { this.channel?.close(); (await this.database).close(); }
}
