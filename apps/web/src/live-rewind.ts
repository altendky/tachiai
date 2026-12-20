import type { LiveCacheIndex, LiveCacheOperation, LiveCacheOutcome, LiveCacheWork, LiveDeclaredSegment } from '../../../build/core/web/tachiai_core_web.js';

// #974: a live feed's in-memory rewind buffer on the web and desktop, as
// Android's NativeLiveSegmentCache (#568, #618). It keeps the media this
// feed's player fetched, plus segments of the rendition in use that would
// leave the provider's window before the player reaches them, so a held feed
// can sit further behind live than the provider allows.
//
// - Bodies are JavaScript byte arrays in this page's memory. They are never
//   written to storage, exported, shared or logged, and are dropped with the
//   player (security-and-privacy.md, "Live rewind buffer — 2026-11-21").
// - What is kept, recorded and dropped is the shared core's (LiveCacheIndex,
//   #1497), with Android's floor, growth and cap (live_rewind_span_ms and
//   live_cache_limits: the provider's window plus 2 minutes, growing to the
//   feed's distance behind live plus 30 s, up to a 6:00 delay or 256 MB).
//   This holds the bodies and the recording queue, and tells the index, by
//   an id per address, only what changed.
// - It is provider-general. A format-specific recorder (HlsLiveRecorder for
//   Twitch, DashLiveRecorder for ABEMA's live DASH) declares the segments.
//
// Addresses can carry tokens: they stay in memory and are never logged.

export type LiveRewindCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'liveCacheIndexNew' | 'liveCacheIndexApply' | 'liveCacheLimits' | 'liveRewindSpanMs' | 'dashLiveWindowExtensionMs'>;

// What the manifest or playlist declared an address to be, as Android's
// NativeLiveSegmentCache.Segment: the core's declaration without its id.
export type LiveSegment = Omit<LiveDeclaredSegment, 'id'>;

// Fetches a body for the cache through the feed's own admitted, bounded
// transport. Undefined when it was not completed.
export type LiveRecordingFetch = (uri: string, signal: AbortSignal) => Promise<Uint8Array | undefined>;

// Counts and sizes only, for closed diagnostics and tests; no addresses.
export interface LiveRewindDiagnostics {
  bytes: number; bodies: number; spanMs: number; behindLiveMs: number; recorded: number; recordSkipped: number;
  recordFetchFailed: number; recordNotStored: number; evictedByHorizon: number; evictedByBytes: number; inFlight: number;
}

const sameSegment = (a: LiveSegment, b: LiveSegment) => a.periodKey === b.periodKey && a.adaptationIndex === b.adaptationIndex &&
  a.track === b.track && a.representationId === b.representationId && a.bandwidth === b.bandwidth && a.startUs === b.startUs &&
  a.absoluteStartMs === b.absoluteStartMs && a.absoluteEndMs === b.absoluteEndMs && a.initialization === b.initialization &&
  a.sequence === b.sequence;

export class LiveSegmentCache {
  private readonly index: LiveCacheIndex;
  private readonly maxBytes: number;
  private readonly slots: number;
  // What each declared address is, under its id in the core's index.
  private readonly declared = new Map<string, { id: number; segment: LiveSegment }>();
  private readonly uris = new Map<number, string>();
  private nextId = 0;
  private readonly bodies = new Map<string, Uint8Array>();
  private storedBytes = 0;
  // Recordings asked for and not yet done, with their ids: an id outlives a
  // declaration that leaves while it is recorded, and returns if the address
  // is declared again.
  private readonly inFlight = new Map<string, number>();
  private readonly queue: [string, number][] = [];
  private running = 0;
  private readonly lifetime = new AbortController();
  private recorded = 0;
  private recordSkipped = 0;
  private recordFetchFailed = 0;
  private recordNotStored = 0;
  private evictedByHorizon = 0;
  private evictedByBytes = 0;
  // The provider's window as last published.
  private providerWindowMs = 0;
  // The feed's distance behind live, from its player.
  private behindLive = 0;
  private fetcher?: LiveRecordingFetch;
  private closed = false;

  constructor(private readonly core: LiveRewindCore, limits = core.liveCacheLimits()) {
    this.maxBytes = limits.maxBytes;
    this.slots = Math.max(1, limits.recordingThreads);
    this.index = core.liveCacheIndexNew(limits.maxBytes, limits.recordMarginMs);
  }

  get bytes(): number { return this.storedBytes; }

  diagnostics(): LiveRewindDiagnostics {
    return { bytes: this.storedBytes, bodies: this.bodies.size, spanMs: this.retentionSpanMs(), behindLiveMs: this.behindLive,
      recorded: this.recorded, recordSkipped: this.recordSkipped, recordFetchFailed: this.recordFetchFailed,
      recordNotStored: this.recordNotStored, evictedByHorizon: this.evictedByHorizon, evictedByBytes: this.evictedByBytes,
      inFlight: this.inFlight.size };
  }

  // The player supplies its own admitted, bounded media transport.
  attach(fetch: LiveRecordingFetch): void { this.fetcher = fetch; }

  // The player reports how far behind live it is; the next refresh resizes.
  setBehindLiveMs(value: number): void {
    if (Number.isSafeInteger(value)) this.behindLive = Math.max(0, value);
  }

  // How much history to keep behind the newest declared media.
  retentionSpanMs(): number { return this.core.liveRewindSpanMs(this.providerWindowMs, this.behindLive); }

  // How far a live DASH manifest's window of this size is widened (the
  // core's dash_live_window_extension_ms): the retention beyond it and slack.
  windowExtensionMs(windowMs: number): number { return this.core.dashLiveWindowExtensionMs(windowMs, this.behindLive); }

  // Start times (µs within the period) of cached segments of the rendition in
  // use for this adaptation set. A DASH manifest keeps only these past the
  // provider's window.
  cachedStartsUs(periodKey: string, adaptationIndex: number): number[] {
    if (this.closed) return [];
    const outcome = this.apply({ kind: 'cachedStarts', periodKey, adaptationIndex });
    return outcome.kind === 'starts' ? outcome.startsUs : [];
  }

  // Whether the cache holds all the declared media of a DASH period's
  // renditions in use (#722). A DASH manifest keeps a period the provider
  // dropped only while it does.
  periodRetainable(periodKey: string): boolean {
    if (this.closed) return false;
    const outcome = this.apply({ kind: 'periodRetainable', periodKey });
    return outcome.kind === 'retainable' && outcome.retainable;
  }

  // Called by the recorder with every address it declared this refresh. A
  // recorder that declares one rendition per refresh (HLS) names it, so other
  // renditions' declarations stay until they age out.
  publish(segments: ReadonlyMap<string, LiveSegment>, windowMs: number, rendition?: string): void {
    if (this.closed) return;
    this.providerWindowMs = Math.max(0, windowMs);
    const departed: number[] = [];
    for (const [uri, known] of this.declared) if (!segments.has(uri)) departed.push(known.id);
    const added: LiveDeclaredSegment[] = [];
    for (const [uri, segment] of segments) {
      const known = this.declared.get(uri);
      if (known && sameSegment(known.segment, segment)) continue;
      const id = known?.id ?? this.inFlight.get(uri) ?? this.nextId++;
      this.declared.set(uri, { id, segment: { ...segment } });
      this.uris.set(id, uri);
      added.push({ id, ...segment });
    }
    const outcome = this.apply({ kind: 'publish', added, departed, windowMs, rendition: rendition ?? null,
      behindLiveMs: this.behindLive, recording: this.fetcher !== undefined });
    if (outcome.kind === 'work') this.follow(outcome.work);
  }

  // A held body for an address, a copy the caller owns; `player` notes it as
  // the player's own request.
  lease(uri: string, player: boolean): Uint8Array | undefined {
    if (this.closed) return undefined;
    if (player) {
      const id = this.declared.get(uri)?.id;
      if (id !== undefined) this.apply({ kind: 'playerRequest', id });
    }
    return this.bodies.get(uri)?.slice();
  }

  accepts(uri: string): boolean { return !this.closed && this.declared.has(uri); }

  // The declared addresses whose bodies are held.
  cachedDeclared(): string[] {
    if (this.closed) return [];
    return [...this.declared.keys()].filter(uri => this.bodies.has(uri));
  }

  // A complete body for a declared address, fetched by the player or the
  // cache. The cache keeps its own copy.
  put(uri: string, body: Uint8Array): void {
    if (this.closed || body.byteLength === 0 || body.byteLength > this.maxBytes || this.bodies.has(uri)) return;
    const id = this.declared.get(uri)?.id;
    if (id === undefined) return;
    const outcome = this.apply({ kind: 'stored', id, bytes: body.byteLength, behindLiveMs: this.behindLive });
    if (outcome.kind !== 'stored' || !outcome.kept) return;
    this.bodies.set(uri, body.slice());
    this.storedBytes += body.byteLength;
    this.follow(outcome.work);
  }

  // Drops every body and declaration, stops recording and keeps nothing more.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    this.bodies.clear(); this.declared.clear(); this.uris.clear(); this.inFlight.clear(); this.queue.length = 0;
    this.storedBytes = 0; this.fetcher = undefined;
    try { this.index.free(); } catch { /* Already released. */ }
  }

  private apply(operation: LiveCacheOperation): LiveCacheOutcome {
    return this.core.liveCacheIndexApply(this.index, [operation])[0];
  }

  private drop(id: number): boolean {
    const uri = this.uris.get(id), body = uri === undefined ? undefined : this.bodies.get(uri);
    if (uri === undefined || !body) return false;
    this.bodies.delete(uri);
    this.storedBytes -= body.byteLength;
    return true;
  }

  // Drops the bodies the index evicted, forgets what it no longer declares
  // and queues the recordings it asked for.
  private follow(work: LiveCacheWork): void {
    for (const id of work.evictedByHorizon) if (this.drop(id)) this.evictedByHorizon++;
    // Over the byte cap, the oldest media by content time goes first, not by
    // arrival: backfill records older segments after newer ones (#618).
    for (const id of work.evictedByBytes) if (this.drop(id)) this.evictedByBytes++;
    for (const id of work.forgotten) {
      const uri = this.uris.get(id);
      if (uri === undefined) continue;
      this.uris.delete(id);
      if (this.declared.get(uri)?.id === id) this.declared.delete(uri);
    }
    for (const id of work.record) {
      const uri = this.uris.get(id);
      if (uri === undefined || this.inFlight.has(uri)) continue;
      this.inFlight.set(uri, id);
      this.queue.push([uri, id]);
    }
    this.drain();
  }

  private drain(): void {
    while (!this.closed && this.running < this.slots && this.queue.length) {
      const [uri, id] = this.queue.shift()!;
      this.running++;
      void this.record(uri, id).finally(() => { this.running--; this.drain(); });
    }
  }

  private async record(uri: string, id: number): Promise<void> {
    let skipped = false, failed = false;
    // A segment that left the manifest while queued is no longer declared
    // media: don't even ask for it (#618). A missed recording only narrows
    // the window.
    try {
      const fetch = this.fetcher;
      if (!this.accepts(uri) || !fetch) skipped = true;
      else {
        const body = await fetch(uri, this.lifetime.signal);
        if (body) this.put(uri, body); else failed = true;
      }
    } catch { failed = true; }
    if (this.closed) return;
    if (this.inFlight.get(uri) === id) {
      this.inFlight.delete(uri);
      this.apply({ kind: 'recordingDone', id });
    }
    if (this.bodies.has(uri)) this.recorded++;
    else if (skipped) this.recordSkipped++;
    else if (failed) this.recordFetchFailed++;
    else this.recordNotStored++;
  }
}
