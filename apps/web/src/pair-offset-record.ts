// The saved pair offset record, shared by the page and the desktop main
// process (apps/desktop compiles this file into #shared). It mirrors Android's
// PairOffsetPreference and PairOffsetStore (#897): one bounded record per pair
// of specific streams, keyed by an opaque hash, with no titles, routes or
// authorization. Values Android keeps as Long are safe integers here.

// A bounded user preference, not a measured synchronization result. One day
// covers live latency/replay alignment without admitting arbitrary values.
export const MAX_PAIR_OFFSET_MS = 24 * 60 * 60 * 1000;
export const MAX_PAIR_OFFSET_RECORDS = 64;
export const MAX_PAIR_OFFSET_TIMELINE_SAMPLES = 8;
// The encrypted record's plaintext bound. Android's private store holds 8192
// bytes of a compact binary encoding; this JSON encoding is larger, so the bound
// is too. Records with timeline evidence can reach it before 64 records.
export const PAIR_OFFSET_PLAINTEXT_LIMIT = 65536;

export type PairOffsetStoreFailure = 'STORAGE' | 'INVALID_RECORD' | 'CAPACITY';
export const PAIR_OFFSET_STORE_FAILURES: readonly PairOffsetStoreFailure[] = ['STORAGE', 'INVALID_RECORD', 'CAPACITY'];

export interface PairOffsetHlsSample { sequence: number; startTimeMs: number; durationMs: number; discontinuity: number }
export type PairOffsetTimeline =
  | { kind: 'dash'; availabilityStartTimeMs: number; periodStartMs: number }
  | { kind: 'hls'; samples: PairOffsetHlsSample[] }
  | { kind: 'replay'; durationMs: number };
// A marked event's own timestamps (Android's Mark). Absolute clocks are private
// continuity inputs: never log or display them.
export interface PairOffsetCorrespondence {
  aMs: number; bMs: number; aLive: boolean; bLive: boolean;
  aTimeline: PairOffsetTimeline | null; bTimeline: PairOffsetTimeline | null; residualMs: number;
}
export interface PairOffsetPreference { offsetMs: number; enabled: boolean; correspondence?: PairOffsetCorrespondence }

export const validPairOffsetKey = (key: unknown): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
export const validPairOffsetMs = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Math.abs(value as number) <= MAX_PAIR_OFFSET_MS;

const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const natural = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const invalid = (): never => { throw new Error('Invalid pair offset record.'); };

function timeline(value: unknown): PairOffsetTimeline | null {
  if (value === null) return null;
  if (exact(value, ['kind', 'availabilityStartTimeMs', 'periodStartMs']) && value.kind === 'dash' &&
    natural(value.availabilityStartTimeMs) && natural(value.periodStartMs) &&
    Number.isSafeInteger(value.availabilityStartTimeMs + value.periodStartMs))
    return { kind: 'dash', availabilityStartTimeMs: value.availabilityStartTimeMs, periodStartMs: value.periodStartMs };
  if (exact(value, ['kind', 'durationMs']) && value.kind === 'replay' && positive(value.durationMs))
    return { kind: 'replay', durationMs: value.durationMs };
  if (!exact(value, ['kind', 'samples']) || value.kind !== 'hls' || !Array.isArray(value.samples) ||
    value.samples.length < 1 || value.samples.length > MAX_PAIR_OFFSET_TIMELINE_SAMPLES) return invalid();
  const samples = (value.samples as unknown[]).map(sample => {
    if (!exact(sample, ['sequence', 'startTimeMs', 'durationMs', 'discontinuity']) || !natural(sample.sequence) ||
      !natural(sample.startTimeMs) || !positive(sample.durationMs) || !natural(sample.discontinuity) ||
      !Number.isSafeInteger(sample.startTimeMs + sample.durationMs)) return invalid();
    return { sequence: sample.sequence, startTimeMs: sample.startTimeMs, durationMs: sample.durationMs, discontinuity: sample.discontinuity };
  });
  if (samples.some((sample, index) => index > 0 && samples[index - 1].sequence >= sample.sequence)) invalid();
  return { kind: 'hls', samples };
}

export function parsePairOffsetCorrespondence(value: unknown): PairOffsetCorrespondence {
  if (!exact(value, ['aMs', 'bMs', 'aLive', 'bLive', 'aTimeline', 'bTimeline', 'residualMs']) || !natural(value.aMs) || !natural(value.bMs) ||
    typeof value.aLive !== 'boolean' || typeof value.bLive !== 'boolean' || !validPairOffsetMs(value.residualMs)) return invalid();
  return { aMs: value.aMs, bMs: value.bMs, aLive: value.aLive, bLive: value.bLive,
    aTimeline: timeline(value.aTimeline), bTimeline: timeline(value.bTimeline), residualMs: value.residualMs };
}

// A validated copy, or an error. Exactly these fields; correspondence only when present.
export function parsePairOffsetPreference(value: unknown): PairOffsetPreference {
  const withCorrespondence = exact(value, ['offsetMs', 'enabled', 'correspondence']);
  if (!withCorrespondence && !exact(value, ['offsetMs', 'enabled'])) return invalid();
  const record = value as Record<string, unknown>;
  if (!validPairOffsetMs(record.offsetMs) || typeof record.enabled !== 'boolean') return invalid();
  return { offsetMs: record.offsetMs, enabled: record.enabled,
    ...(withCorrespondence ? { correspondence: parsePairOffsetCorrespondence(record.correspondence) } : {}) };
}

// The whole saved record, as stored: version 1, at most 64 pairs, unique keys.
export function parsePairOffsetRecords(value: unknown): Map<string, PairOffsetPreference> {
  if (!exact(value, ['schema', 'records']) || value.schema !== 1 || !Array.isArray(value.records) ||
    value.records.length > MAX_PAIR_OFFSET_RECORDS) return invalid();
  const result = new Map<string, PairOffsetPreference>();
  for (const raw of value.records as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
    const { key, ...preference } = raw as Record<string, unknown>;
    if (!validPairOffsetKey(key) || result.has(key)) invalid();
    result.set(key as string, parsePairOffsetPreference(preference));
  }
  return result;
}

// Keys in sorted order, as Android writes them.
export function serializePairOffsetRecords(records: ReadonlyMap<string, PairOffsetPreference>): string {
  return JSON.stringify({ schema: 1, records: [...records.keys()].sort().map(key => ({ key, ...records.get(key)! })) });
}
