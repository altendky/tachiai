// The remembered replay positions record, shared by the page and the desktop
// main process (apps/desktop compiles this file into #shared). It mirrors
// Android's ReplayPositionStore (#655 part 2): one bounded record of items,
// most recently saved first, keyed by the opaque hash of each item's public
// catalog identity (the core's replayPositionKey), with no titles, accounts,
// routes or authorization. Positions Android keeps as Long are safe integers.

import type { TachiaiModel } from './app-model.js';

// The record's rules are the shared model's (#1556): at most 200 items, each
// a stored key (the core's replayPositionKey) with a position of 0 to 7
// days. The parsers here check only the shape a value needs to reach it.
export type ReplayPositionRecordModel = Pick<TachiaiModel, 'modelLimits' | 'replayPositionKeysProblem' | 'replayPositionUpdatesProblem'>;
// A list longer than the model's limit is refused before the model sees it.
const bounded = (model: ReplayPositionRecordModel, value: unknown): value is unknown[] =>
  Array.isArray(value) && value.length <= model.modelLimits().maxReplayPositions;

// Remembered positions are conveniences: unreadable data reads as empty, so
// only storage itself can fail.
export type ReplayPositionStoreFailure = 'STORAGE';

export interface StoredReplayPosition { item: string; positionMs: number }

// The page's remembered positions, as Android's ReplayPositionStore. Kept by
// the desktop main process (app-replay-positions-desktop.ts) or, in the
// browser app, by its own encrypted store (app-replay-position-store.ts).
export interface ReplayPositionStore {
  // These items' saved positions (absent when none). Unreadable or invalid stored data reads as empty.
  read(items: readonly string[]): Promise<Map<string, number>>;
  // The given items become the most recent; the least recent beyond 200 are dropped. Rejects when storage fails.
  record(positions: readonly StoredReplayPosition[]): Promise<void>;
  forget(items: readonly string[]): Promise<void>;
}

const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = (): never => { throw new Error('Invalid replay positions.'); };

// A validated copy of one call's items: at most 200 valid keys, each once. A
// read may name an item twice (two slots playing one replay); the others may not.
export function parseReplayPositionItems(model: ReplayPositionRecordModel, value: unknown, duplicates = false): string[] {
  if (!bounded(model, value)) return invalid();
  const items = [...value as unknown[]];
  if (!items.every(item => typeof item === 'string') || model.replayPositionKeysProblem(items as string[], duplicates) !== null) invalid();
  return items as string[];
}

// A validated copy of positions, in order: at most 200, exactly these fields, each item once.
export function parseReplayPositions(model: ReplayPositionRecordModel, value: unknown): StoredReplayPosition[] {
  if (!bounded(model, value)) return invalid();
  const positions = (value as unknown[]).map(raw => {
    if (!exact(raw, ['item', 'positionMs']) || typeof raw.item !== 'string' || !Number.isSafeInteger(raw.positionMs)) return invalid();
    return { item: raw.item, positionMs: raw.positionMs as number };
  });
  if (model.replayPositionUpdatesProblem(positions.map(({ item, positionMs }) => ({ key: item, positionMs }))) !== null) invalid();
  return positions;
}
