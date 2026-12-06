// The remembered replay positions record, shared by the page and the desktop
// main process (apps/desktop compiles this file into #shared). It mirrors
// Android's ReplayPositionStore (#655 part 2): one bounded record of items,
// most recently saved first, keyed by the opaque hash of each item's public
// catalog identity (the core's replayPositionKey), with no titles, accounts,
// routes or authorization. Positions Android keeps as Long are safe integers.

// The shared core's MAX_REPLAY_POSITION_RECORDS and MAX_REPLAY_POSITION_MS.
export const MAX_REPLAY_POSITION_RECORDS = 200;
export const MAX_REPLAY_POSITION_MS = 7 * 24 * 60 * 60 * 1000;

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

// The core's valid_replay_position_key: a lowercase SHA-256 hex digest.
export const validReplayPositionKey = (key: unknown): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
export const validReplayPositionMs = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_REPLAY_POSITION_MS;

const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = (): never => { throw new Error('Invalid replay positions.'); };

// A validated copy of one call's items: at most 200 valid keys, each once. A
// read may name an item twice (two slots playing one replay); the others may not.
export function parseReplayPositionItems(value: unknown, duplicates = false): string[] {
  if (!Array.isArray(value) || value.length > MAX_REPLAY_POSITION_RECORDS) return invalid();
  const items = [...value as unknown[]];
  if (!items.every(validReplayPositionKey) || (!duplicates && new Set(items).size !== items.length)) invalid();
  return items as string[];
}

// A validated copy of positions, in order: at most 200, exactly these fields, each item once.
export function parseReplayPositions(value: unknown): StoredReplayPosition[] {
  if (!Array.isArray(value) || value.length > MAX_REPLAY_POSITION_RECORDS) return invalid();
  const seen = new Set<string>();
  return (value as unknown[]).map(raw => {
    if (!exact(raw, ['item', 'positionMs']) || !validReplayPositionKey(raw.item) || !validReplayPositionMs(raw.positionMs) ||
      seen.has(raw.item)) return invalid();
    seen.add(raw.item);
    return { item: raw.item, positionMs: raw.positionMs };
  });
}
