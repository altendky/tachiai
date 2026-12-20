import type shaka from 'shaka-player/dist/shaka-player.compiled.debug';
import type { DashTimelineEntry } from '../../../build/core/web/tachiai_core_web.js';
import type { LiveSegment, LiveSegmentCache } from './live-rewind';

export type DashRecorderCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'dashTimelineRetention' | 'dashDurationMs' | 'dashPeriodId' | 'dashPeriodKey' | 'dashRetainedPeriods' | 'dashManifestLimits'>;

const MPD = 'urn:mpeg:dash:schema:mpd:2011';
// Media3's track types, as Android's cache files its declarations.
const TRACK_AUDIO = 1, TRACK_VIDEO = 2;
// The period start Shaka gives a reference matches the manifest's within this.
const PERIOD_START_TOLERANCE_MS = 1;

// The period a reference belongs to, as the manifest last naming it named
// it: each adaptation set's first listed entry (µs within the period, after
// retention), and where its media begins, in presentation seconds (the
// latest start of its audio and video timelines).
type PeriodPlan = { id: string | null; startMs: number; representations: Map<string, number>; firsts: Map<number, number>; start?: number };
type Reference = shaka.media.SegmentReference & { appendWindowStart: number;
  initSegmentReference?: (shaka.media.InitSegmentReference & { getUris(): string[] }) | null };
type Combined = shaka.extern.Stream & { matchedStreams?: unknown[] };
// One template's edit: the entries to list ahead of the provider's, and its
// start number with them.
type Edit = { timeline: Element; first: Element; firstTime: number; prepend: DashTimelineEntry[]; startNumber?: number; holder: Element };

const children = (element: Element, name: string) =>
  [...element.children].filter(child => child.namespaceURI === MPD && child.localName === name);
const child = (element: Element | undefined, name: string) => element ? children(element, name)[0] : undefined;
const integer = (text: string | null | undefined, fallback: number) => {
  if (text === null || text === undefined) return fallback;
  if (!/^[+-]?[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
};
const kind = (adaptation: Element) => {
  const type = adaptation.getAttribute('contentType') ?? adaptation.getAttribute('mimeType')?.split('/')[0] ??
    children(adaptation, 'Representation')[0]?.getAttribute('mimeType')?.split('/')[0];
  return type === 'video' ? TRACK_VIDEO : type === 'audio' ? TRACK_AUDIO : undefined;
};

// #974: the DASH recorder for a live ABEMA feed's rewind buffer, as the live
// part of Android's BoundedDashManifestParser (#568, #618). A live manifest
// is a sliding window. This keeps the timeline entries the provider dropped
// in the manifest the player reads while the feed's LiveSegmentCache holds
// their bodies, widens the manifest's time-shift window by the core's
// extension, and declares every segment the player's model lists to the
// cache. It also keeps the periods the provider dropped while the cache
// holds all of their media (#722): it goes on declaring them, and the window
// starts with the first of them. The numbers are the shared core's
// (dash_timeline_retention, dash_live_window_extension_ms,
// dash_retained_periods); this reads the document and the player's model as
// Media3 reads them on Android. Addresses never leave this page and nothing
// here logs.
//
// Shaka keeps a live stream's references after the provider drops them, a
// dropped period's included, as long as they are inside the time-shift
// window, so the retained window the player may use is the one the
// timelines and retained periods name: retainedStart(). Unlike Media3,
// Shaka needs no dropped period written back into the manifest.
export class DashLiveRecorder {
  // Timeline entries seen in earlier refreshes, per period, adaptation set,
  // timescale and offset.
  private readonly histories = new Map<string, DashTimelineEntry[]>();
  // The provider's periods of the last refresh, after the ones retained.
  private periods: PeriodPlan[] = [];
  // The provider's own time-shift window, unwidened.
  private windowMs = 0;
  // #722: when the stream last crossed a period boundary, on the caller's
  // clock, and the period the playhead was last seen in since its last seek.
  private boundaryAtMs?: number;
  private playheadPeriod?: PeriodPlan;

  constructor(private readonly core: DashRecorderCore, private readonly cache: LiveSegmentCache) {}

  // #722: how long ago the live stream crossed a period boundary, as
  // Android's player records one for failure attribution only: its periods
  // changed in number at a refresh, or its playhead moved into another
  // period other than by a seek. Undefined when it never has.
  periodBoundaryAgeMs(nowMs: number): number | undefined {
    return this.boundaryAtMs === undefined ? undefined : Math.max(0, Math.round(nowMs - this.boundaryAtMs));
  }

  // The playhead at `seconds` (presentation time) as it plays, or a seek
  // (undefined): a seek moves it without crossing a boundary.
  playhead(seconds: number | undefined, nowMs: number): void {
    const period = seconds === undefined || !Number.isFinite(seconds) ? undefined :
      this.periods.filter(known => known.startMs <= seconds * 1000 + PERIOD_START_TOLERANCE_MS).at(-1);
    if (period && this.playheadPeriod && period.startMs !== this.playheadPeriod.startMs) this.boundaryAtMs = nowMs;
    this.playheadPeriod = period;
  }

  // Where the media the player may still play begins, in presentation
  // seconds: the latest start of the first period's audio and video
  // timelines, retained periods and entries included, as Media3 reads its
  // window's start.
  retainedStart(): number | undefined { return this.periods[0]?.start; }

  // Called with each audited live manifest before the player reads it. It
  // changes the document only once every template's retention is known.
  // Throws when the core refuses a timeline, which refuses the manifest.
  // nowMs: the caller's clock, for period boundaries (#722).
  normalize(root: Element, nowMs: number): void {
    if (root.getAttribute('type') !== 'dynamic') return;
    // One live value sizes this manifest's window, read once per refresh.
    const depthText = root.getAttribute('timeShiftBufferDepth');
    const depthMs = depthText === null ? undefined : this.core.dashDurationMs(depthText) ?? undefined;
    const periods: PeriodPlan[] = [], edits: Edit[] = [];
    let previousEnd = 0;
    for (const period of children(root, 'Period')) {
      const startText = period.getAttribute('start'), durationText = period.getAttribute('duration');
      const startMs = (startText === null ? previousEnd : this.core.dashDurationMs(startText)) ?? previousEnd;
      const durationMs = durationText === null ? undefined : this.core.dashDurationMs(durationText) ?? undefined;
      previousEnd = durationMs === undefined ? startMs : startMs + durationMs;
      const id = this.core.dashPeriodId(period.getAttribute('id'));
      const plan: PeriodPlan = { id, startMs, representations: new Map(), firsts: new Map() };
      periods.push(plan);
      const periodTemplate = child(period, 'SegmentTemplate');
      children(period, 'AdaptationSet').forEach((adaptation, adaptationIndex) => {
        const adaptationTemplate = child(adaptation, 'SegmentTemplate');
        const track = kind(adaptation);
        let adaptationFirst: number | undefined;
        children(adaptation, 'Representation').forEach((representation, position) => {
          const representationId = representation.getAttribute('id');
          if (representationId !== null) plan.representations.set(representationId, adaptationIndex);
          const chain = [periodTemplate, adaptationTemplate, child(representation, 'SegmentTemplate')]
            .filter((element): element is Element => element !== undefined);
          const attribute = (name: string) => chain.reduce<string | null>((found, element) => element.getAttribute(name) ?? found, null);
          const holder = [...chain].reverse().find(element => child(element, 'SegmentTimeline'));
          const timeline = child(holder, 'SegmentTimeline');
          const entries = timeline ? children(timeline, 'S') : [];
          const media = attribute('media');
          // Only a timeline of this adaptation set's own (a period's is
          // shared by its adaptation sets, which may keep different entries).
          if (!holder || !timeline || !entries.length || !media || holder === periodTemplate) return;
          const timescale = integer(attribute('timescale'), 1), offset = integer(attribute('presentationTimeOffset'), 0);
          const startNumber = integer(attribute('startNumber'), 1);
          if (timescale === undefined || timescale <= 0 || offset === undefined || startNumber === undefined) return;
          // The entries as Media3 expands them; the audit has closed open repeats.
          const listed: DashTimelineEntry[] = [];
          let time = 0;
          for (const entry of entries) {
            const t = integer(entry.getAttribute('t'), time), d = integer(entry.getAttribute('d'), -1), r = integer(entry.getAttribute('r'), 0);
            if (t === undefined || d === undefined || d <= 0 || r === undefined || r < 0 || listed.length + r + 1 > 1 << 20) return;
            time = t;
            for (let repeat = 0; repeat <= r; repeat++) { listed.push({ time, duration: d }); time += d; }
            if (!Number.isSafeInteger(time)) return;
          }
          const edit = edits.find(known => known.holder === holder);
          let prepend: DashTimelineEntry[] = edit?.prepend ?? [];
          if (!edit && id !== null) {
            const numbered = /\$Number(%0[0-9]+d)?\$/.test(media);
            const key = `${id}|${adaptationIndex}|${timescale}|${offset}`;
            const retention = this.core.dashTimelineRetention({ history: this.histories.get(key) ?? [], timeline: listed,
              cachedStartsUs: this.cache.cachedStartsUs(id, adaptationIndex), timescale, presentationTimeOffset: offset,
              numbered, startNumber });
            if (!retention) throw new Error('Timeline refused');
            this.histories.set(key, retention.history);
            prepend = retention.prepend;
            if (prepend.length) edits.push({ holder, timeline, first: entries[0], firstTime: listed[0].time, prepend,
              ...(numbered ? { startNumber: retention.startNumber } : {}) });
          }
          const firstTime = prepend[0]?.time ?? listed[0].time;
          const firstUs = Math.trunc((firstTime - offset) * 1000000 / timescale);
          // Media3 reads an adaptation set's start from its first representation.
          if (position === 0) {
            adaptationFirst = firstUs;
            plan.firsts.set(adaptationIndex, firstUs);
          }
        });
        if (track !== undefined && adaptationFirst !== undefined) {
          const seconds = startMs / 1000 + adaptationFirst / 1000000;
          plan.start = plan.start === undefined ? seconds : Math.max(plan.start, seconds);
        }
      });
    }
    // The provider's periods, after the earlier ones kept while the buffer
    // holds them, within a manifest's period limit, as Android's.
    const kept = [...this.retained(periods), ...periods].slice(-this.core.dashManifestLimits().periods);
    for (const edit of edits) {
      edit.first.setAttribute('t', String(edit.firstTime));
      for (const entry of edit.prepend) {
        const element = root.ownerDocument.createElementNS(MPD, 'S');
        element.setAttribute('t', String(entry.time)); element.setAttribute('d', String(entry.duration));
        edit.timeline.insertBefore(element, edit.first);
      }
      if (edit.startNumber !== undefined) edit.holder.setAttribute('startNumber', String(edit.startNumber));
    }
    if (depthMs !== undefined && depthMs > 0) {
      const widened = depthMs + this.cache.windowExtensionMs(depthMs);
      root.setAttribute('timeShiftBufferDepth', `PT${(widened / 1000).toFixed(3)}S`);
    }
    this.windowMs = depthMs !== undefined && depthMs > 0 ? depthMs : 0;
    // A refresh that changes how many periods the stream has is a period
    // boundary, as Android's timeline change.
    if (this.periods.length && kept.length !== this.periods.length) this.boundaryAtMs = nowMs;
    this.periods = kept;
  }

  // The earlier periods kept after the provider dropped them (#722): the
  // core's count of the last refresh's newest ones before the provider's
  // first, while the buffer holds everything needed from each.
  private retained(server: PeriodPlan[]): PeriodPlan[] {
    const first = server[0];
    if (!first) return [];
    const candidates = this.periods.filter(period => period.startMs < first.startMs);
    const reference = (period: PeriodPlan) => ({ id: period.id, startMs: period.startMs });
    const retainable = [...new Set(candidates.flatMap(period => period.id === null ? [] : [period.id]))]
      .filter(id => this.cache.periodRetainable(id));
    const count = this.core.dashRetainedPeriods(this.periods.map(reference), server.map(reference), retainable);
    return count > 0 ? candidates.slice(-count) : [];
  }

  // Called with each publication of the player's model: every whole segment
  // it lists from each period's own timeline, of every representation,
  // with its initialization, as Android declares them.
  declare(model: shaka.extern.Manifest): void {
    const timeline = model.presentationTimeline, origin = timeline.getPresentationStartTime();
    if (!timeline.isLive() || origin === null || !Number.isFinite(origin) || origin < 0) return;
    const originMs = Math.round(origin * 1000);
    const end = timeline.getSegmentAvailabilityEnd(), from = Math.max(0, timeline.getSegmentAvailabilityStart());
    const segments = new Map<string, LiveSegment>(), seen = new Set<shaka.extern.Stream>();
    for (const variant of model.variants) for (const combined of [variant.video, variant.audio] as (Combined | null)[]) {
      if (!combined || seen.has(combined)) continue;
      seen.add(combined);
      for (const candidate of combined.matchedStreams ?? [combined]) {
        const stream = candidate as shaka.extern.Stream;
        const index = stream?.segmentIndex, representationId = stream?.originalId;
        if (!index || typeof representationId !== 'string' || (stream.type !== 'video' && stream.type !== 'audio')) continue;
        const track = stream.type === 'video' ? TRACK_VIDEO : TRACK_AUDIO;
        const bandwidth = Number.isSafeInteger(stream.bandwidth) ? stream.bandwidth! : 0;
        const iterator = index.getIteratorForTime(from);
        if (!iterator) continue;
        for (let next = iterator.next(); !next.done; next = iterator.next()) {
          const reference = next.value as Reference | null;
          if (!reference || reference.getStartTime() > end) break;
          const periodStart = reference.appendWindowStart;
          const period = this.periods.find(known => Math.abs(known.startMs - periodStart * 1000) <= PERIOD_START_TOLERANCE_MS);
          const adaptationIndex = period?.representations.get(representationId);
          if (!period || adaptationIndex === undefined) continue;
          const key = this.core.dashPeriodKey(period.id, period.startMs), periodStartMs = originMs + period.startMs;
          const startUs = Math.round((reference.getStartTime() - periodStart) * 1000000);
          const endUs = Math.round((reference.getEndTime() - periodStart) * 1000000);
          // Only what the timeline lists, retained entries included: Shaka
          // keeps older references the manifest no longer names.
          const firstUs = period.firsts.get(adaptationIndex);
          if (firstUs !== undefined && startUs < firstUs - 1000) continue;
          const segment = (startUs: number, endUs: number, initialization: boolean): LiveSegment => ({ periodKey: key, adaptationIndex,
            track, representationId, bandwidth, startUs, absoluteStartMs: periodStartMs + Math.trunc(startUs / 1000),
            absoluteEndMs: periodStartMs + Math.trunc(endUs / 1000), initialization, sequence: -1 });
          const initialization = reference.initSegmentReference;
          if (initialization) for (const uri of initialization.getUris()) segments.set(uri, segment(0, 0, true));
          // A byte range of a file is not a whole segment the buffer keeps.
          if (reference.getStartByte() !== 0 || reference.getEndByte() !== null) continue;
          for (const uri of reference.getUris()) segments.set(uri, segment(startUs, endUs, false));
        }
      }
    }
    this.cache.publish(segments, this.windowMs);
  }
}
