import type { Side } from './pair';
import { diagnostic } from './diagnostics';
import type { ScrubSheetGeometry, ScrubTileBounds } from '../../../build/core/web/tachiai_core_web.js';

// Scrub previews (#673), as Android's ScrubPreviewLoader: while a scrub
// target is chosen, the target feed's tile at that position. The layout of
// the sheets, which tile and sheets a position needs and the loading limits
// are the shared core's (#1383).
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type ScrubPreviewCore = Pick<Core, 'scrubPreviewLimits' | 'scrubSheetGeometryValid' | 'scrubTileAt' | 'scrubTileBounds' |
  'scrubSheetsToFetch'>;

// A feed's sheets: the core's layout and each sheet's address, or undefined.
export interface ScrubSheets {
  readonly geometry: ScrubSheetGeometry;
  sheetUrl(index: number): string | undefined;
}

// A feed's scrub previews, supplied by its provider adapter (Android's
// ScrubPreviewSource). Both functions may use the network; `key` names the
// item for caching and is never logged.
export interface ScrubPreviewSource {
  readonly key: string;
  // The item's sheets, or undefined when it has none.
  resolve(signal: AbortSignal): Promise<ScrubSheets | undefined>;
  // One sheet's encoded image, or undefined. Only addresses from resolve are passed.
  fetch(url: string, signal: AbortSignal): Promise<Uint8Array | undefined>;
}

// The target's tile: a decoded sheet and the tile's pixels in it.
export interface ScrubPreviewImage { readonly sheet: ImageBitmap; readonly bounds: ScrubTileBounds }

// The viewer's scrub previews.
export interface ViewerScrubPreviews {
  // Delivers the target tile, or undefined when there is none (yet). A later
  // delivery follows when its sheet arrives while this is still the target.
  request(side: Side, positionMs: number, durationMs: number, deliver: (image: ScrubPreviewImage | undefined) => void): void;
  // The scrub ended: fetch nothing more for it.
  stop(): void;
  // The viewer ended: forget everything.
  clear(): void;
}

interface Resolved { source: ScrubPreviewSource; sheets: ScrubSheets }
interface Request { source: ScrubPreviewSource; positionMs: number; durationMs: number;
  deliver: (image: ScrubPreviewImage | undefined) => void; generation: number }

// Fetches sheets only while scrubbing: the target's sheet first, then its
// neighbours. The core's number of workers lets a new target start while a
// sheet for an older one finishes; queued work for an older target is
// dropped. Decoded sheets stay in a small memory cache of the core's size;
// nothing is written to disk and no address is logged. A failure only means
// no preview; a new scrub may try again.
export class ScrubPreviewLoader implements ViewerScrubPreviews {
  private readonly limits;
  private readonly resolved = new Map<string, Resolved>();
  private readonly resolving = new Map<string, Promise<Resolved | undefined>>();
  private readonly unavailable = new Set<string>();
  private readonly failedSheets = new Set<string>();
  private readonly loading = new Set<string>();
  // Decoded sheets by address, least recently used first.
  private readonly sheets = new Map<string, ImageBitmap>();
  private cachedBytes = 0;
  private readonly queue: Request[] = [];
  private running = 0;
  private generation = 0;
  // The current scrub target, kept until the scrub ends.
  private latest?: Request;
  private life = new AbortController();

  constructor(private readonly core: ScrubPreviewCore, private readonly sources: (side: Side) => ScrubPreviewSource | undefined) {
    this.limits = core.scrubPreviewLimits();
  }

  request(side: Side, positionMs: number, durationMs: number, deliver: (image: ScrubPreviewImage | undefined) => void): void {
    let source: ScrubPreviewSource | undefined;
    try { source = this.sources(side); } catch { source = undefined; }
    const current = ++this.generation;
    if (!source || this.unavailable.has(source.key)) { this.latest = undefined; deliver(undefined); return; }
    const known = this.resolved.get(source.key);
    const request: Request = { source: known?.source ?? source, positionMs: Math.round(positionMs), durationMs: Math.round(durationMs),
      deliver, generation: current };
    this.latest = request;
    const image = known && this.tileImage(known, request);
    deliver(image);
    if (!known || !image) this.execute(request);
  }

  stop(): void {
    this.generation++;
    this.latest = undefined;
    this.queue.length = 0;
    this.unavailable.clear(); this.failedSheets.clear();
  }

  clear(): void {
    this.stop();
    this.life.abort(); this.life = new AbortController();
    this.resolved.clear(); this.resolving.clear(); this.loading.clear();
    for (const sheet of this.sheets.values()) sheet.close();
    this.sheets.clear(); this.cachedBytes = 0;
  }

  private current(request: Request) { return request.generation === this.generation; }

  // The core's number of workers serve requests in order.
  private execute(request: Request) {
    this.queue.push(request);
    this.pump();
  }
  private pump() {
    while (this.running < this.limits.workers && this.queue.length) {
      const next = this.queue.shift()!;
      this.running++;
      void this.serve(next).catch(() => {}).finally(() => { this.running--; this.pump(); });
    }
  }

  private async serve(request: Request) {
    if (!this.current(request)) return;
    const life = this.life;
    const entry = await this.resolve(request);
    if (!entry || life.signal.aborted || !this.core.scrubTileAt(entry.sheets.geometry, request.positionMs, request.durationMs)) return;
    for (const index of this.core.scrubSheetsToFetch(entry.sheets.geometry, request.positionMs, request.durationMs)) {
      if (!this.current(request) || life.signal.aborted) return;
      const url = this.sheetUrl(entry.sheets, index);
      if (url === undefined) continue;
      if (this.sheets.has(url)) { this.deliverLatest(); continue; }
      if (this.failedSheets.has(url) || this.loading.has(url)) continue;
      this.loading.add(url);
      try { if (await this.load(entry.source, url, life)) this.deliverLatest(); }
      finally { this.loading.delete(url); }
    }
  }

  private sheetUrl(sheets: ScrubSheets, index: number): string | undefined {
    if (index < 0) return undefined;
    try { return sheets.sheetUrl(index); } catch { return undefined; }
  }

  // One resolution per item at a time; its outcome stands until the scrub
  // ends (none) or the viewer does (sheets).
  private resolve(request: Request): Promise<Resolved | undefined> {
    const key = request.source.key, known = this.resolved.get(key);
    if (known) return Promise.resolve(known);
    if (this.unavailable.has(key)) return Promise.resolve(undefined);
    const pending = this.resolving.get(key);
    if (pending) return pending;
    const life = this.life, started = performance.now();
    const work = (async (): Promise<Resolved | undefined> => {
      let found: ScrubSheets | undefined;
      try {
        found = await request.source.resolve(life.signal);
        if (found && !this.core.scrubSheetGeometryValid(found.geometry)) found = undefined;
      } catch { found = undefined; }
      diagnostic('scrubPreview', [['resolve', found ? 'READY' : 'NONE'], ['ms', Math.round(performance.now() - started)]]);
      if (life.signal.aborted) return undefined;
      if (!found) { this.unavailable.add(key); return undefined; }
      const entry = { source: request.source, sheets: found };
      this.resolved.set(key, entry);
      return entry;
    })();
    this.resolving.set(key, work);
    void work.finally(() => { if (this.resolving.get(key) === work) this.resolving.delete(key); });
    return work;
  }

  // Shows the current target's tile if its sheet is now loaded.
  private deliverLatest() {
    const request = this.latest;
    if (!request || !this.current(request)) return;
    const entry = this.resolved.get(request.source.key);
    const image = entry && this.tileImage(entry, request);
    if (image) request.deliver(image);
  }

  private tileImage(entry: Resolved, request: Request): ScrubPreviewImage | undefined {
    const geometry = entry.sheets.geometry, cell = this.core.scrubTileAt(geometry, request.positionMs, request.durationMs);
    if (!cell) return undefined;
    const url = this.sheetUrl(entry.sheets, cell.sheet), sheet = url === undefined ? undefined : this.sheets.get(url);
    if (url === undefined || !sheet) return undefined;
    // Recently used.
    this.sheets.delete(url); this.sheets.set(url, sheet);
    const bounds = this.core.scrubTileBounds(geometry, cell.column, cell.row, sheet.width, sheet.height);
    return bounds ? { sheet, bounds } : undefined;
  }

  private async load(source: ScrubPreviewSource, url: string, life: AbortController): Promise<boolean> {
    const started = performance.now();
    let outcome = 'UNAVAILABLE', sheet: ImageBitmap | undefined;
    try {
      const bytes = await source.fetch(url, life.signal);
      if (bytes) { outcome = 'UNDECODABLE'; sheet = await this.decode(bytes); }
    } catch { outcome = 'FAILED'; sheet = undefined; }
    // Fixed outcomes only: never the sheet's address.
    diagnostic('scrubPreview', [['sheet', sheet ? 'LOADED' : outcome], ['ms', Math.round(performance.now() - started)]]);
    if (life.signal.aborted) { sheet?.close(); return false; }
    if (!sheet) { this.failedSheets.add(url); return false; }
    this.put(url, sheet);
    return true;
  }

  // A sheet of at most the core's pixels each way; anything else is none.
  private async decode(bytes: Uint8Array): Promise<ImageBitmap | undefined> {
    let sheet: ImageBitmap;
    try { sheet = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>])); } catch { return undefined; }
    const largest = this.limits.maxSheetPixels;
    if (sheet.width < 1 || sheet.height < 1 || sheet.width > largest || sheet.height > largest) { sheet.close(); return undefined; }
    return sheet;
  }

  // A sheet counts as Android's 16-bit decode does, so the same sheets stay
  // cached (three of Twitch's larger ones); the browser keeps them at 32
  // bits, up to twice the core's size.
  private put(url: string, sheet: ImageBitmap) {
    const size = (value: ImageBitmap) => value.width * value.height * 2;
    const previous = this.sheets.get(url);
    if (previous) { this.sheets.delete(url); this.cachedBytes -= size(previous); previous.close(); }
    if (size(sheet) > this.limits.cacheBytes) { sheet.close(); return; }
    this.sheets.set(url, sheet); this.cachedBytes += size(sheet);
    for (const [oldest, value] of this.sheets) {
      if (this.cachedBytes <= this.limits.cacheBytes) break;
      this.sheets.delete(oldest); this.cachedBytes -= size(value); value.close();
    }
  }
}
