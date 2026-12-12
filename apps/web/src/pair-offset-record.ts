// The saved pair offset record, shared by the page and the desktop main
// process (apps/desktop compiles this file into #shared). It mirrors Android's
// PairOffsetPreference and PairOffsetStore (#897): one bounded record per pair
// of specific streams, keyed by an opaque hash, with no titles, routes or
// authorization. Values Android keeps as Long are safe integers here.

import type { TachiaiModel } from './app-model.js';

// The record's rules are the shared model's (#1556): its key form and its
// preference checks (a bounded user preference, not a measured
// synchronization result: at most a day either way, at most 8 HLS samples).
// The parsers here check only the shape a value needs to reach the model.
export type PairOffsetRecordModel = Pick<TachiaiModel, 'isStoredKey' | 'pairOffsetPreferenceProblem'>;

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

export const validPairOffsetKey = (model: PairOffsetRecordModel, key: unknown): key is string =>
  typeof key === 'string' && model.isStoredKey(key);

const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
// The key a pair's record may have been saved under before the shared key
// (drift 18), and whether its orientation differs from the shared key's.
export interface PairOffsetLegacyKey { key: string; reversed: boolean }
export const validPairOffsetLegacyKey = (model: PairOffsetRecordModel, value: unknown): value is PairOffsetLegacyKey =>
  exact(value, ['key', 'reversed']) && validPairOffsetKey(model, value.key) && typeof value.reversed === 'boolean';
const integer = (value: unknown): value is number => Number.isSafeInteger(value);
const invalid = (): never => { throw new Error('Invalid pair offset record.'); };

// The shape of a timeline; the model checks its values.
function timeline(value: unknown): PairOffsetTimeline | null {
  if (value === null) return null;
  if (exact(value, ['kind', 'availabilityStartTimeMs', 'periodStartMs']) && value.kind === 'dash' &&
    integer(value.availabilityStartTimeMs) && integer(value.periodStartMs))
    return { kind: 'dash', availabilityStartTimeMs: value.availabilityStartTimeMs, periodStartMs: value.periodStartMs };
  if (exact(value, ['kind', 'durationMs']) && value.kind === 'replay' && integer(value.durationMs))
    return { kind: 'replay', durationMs: value.durationMs };
  if (!exact(value, ['kind', 'samples']) || value.kind !== 'hls' || !Array.isArray(value.samples)) return invalid();
  const samples = (value.samples as unknown[]).map(sample => {
    if (!exact(sample, ['sequence', 'startTimeMs', 'durationMs', 'discontinuity']) || !integer(sample.sequence) ||
      !integer(sample.startTimeMs) || !integer(sample.durationMs) || !integer(sample.discontinuity)) return invalid();
    return { sequence: sample.sequence, startTimeMs: sample.startTimeMs, durationMs: sample.durationMs, discontinuity: sample.discontinuity };
  });
  return { kind: 'hls', samples };
}

// The shape of a correspondence; the model checks its values.
function correspondence(value: unknown): PairOffsetCorrespondence {
  if (!exact(value, ['aMs', 'bMs', 'aLive', 'bLive', 'aTimeline', 'bTimeline', 'residualMs']) || !integer(value.aMs) || !integer(value.bMs) ||
    typeof value.aLive !== 'boolean' || typeof value.bLive !== 'boolean' || !integer(value.residualMs)) return invalid();
  return { aMs: value.aMs, bMs: value.bMs, aLive: value.aLive, bLive: value.bLive,
    aTimeline: timeline(value.aTimeline), bTimeline: timeline(value.bTimeline), residualMs: value.residualMs };
}

// A validated copy, or an error. Exactly these fields; correspondence only
// when present. The model's pair_offset_preference_problem checks the values.
export function parsePairOffsetPreference(model: PairOffsetRecordModel, value: unknown): PairOffsetPreference {
  const withCorrespondence = exact(value, ['offsetMs', 'enabled', 'correspondence']);
  if (!withCorrespondence && !exact(value, ['offsetMs', 'enabled'])) return invalid();
  const record = value as Record<string, unknown>;
  if (!integer(record.offsetMs) || typeof record.enabled !== 'boolean') return invalid();
  const parsed: PairOffsetPreference = { offsetMs: record.offsetMs, enabled: record.enabled,
    ...(withCorrespondence ? { correspondence: correspondence(record.correspondence) } : {}) };
  if (model.pairOffsetPreferenceProblem({ ...parsed, correspondence: parsed.correspondence ?? null }) !== null) invalid();
  return parsed;
}
