import { parsePairOffsetPreference, validPairOffsetKey, type PairOffsetPreference } from './pair-offset-record';
import type { PairOffsetStore } from './pair-offset';

// The desktop app's pair offsets bridge (apps/desktop/src/preload.cts). Saved
// offsets live in the desktop main process, encrypted with OS storage, as
// Android keeps them in its encrypted private store (#897). The page reads and
// writes one pair's record at a time by its opaque key. The browser app,
// without this bridge, keeps them in its own store (app-pair-offset-store.ts).
interface DesktopPairOffsetBridge {
  read(key: string): Promise<unknown>;
  save(key: string, preference: PairOffsetPreference): Promise<unknown>;
}

const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

export class DesktopPairOffsets implements PairOffsetStore {
  constructor(private readonly bridge: DesktopPairOffsetBridge) {}
  async read(key: string): Promise<PairOffsetPreference | null> {
    if (!validPairOffsetKey(key)) throw Error('Refused');
    const result = await this.bridge.read(key);
    if (!record(result, ['ok', 'value']) || result.ok !== true) throw Error('Pair offset unavailable.');
    return result.value === null ? null : parsePairOffsetPreference(result.value);
  }
  async save(key: string, preference: PairOffsetPreference): Promise<void> {
    const value = parsePairOffsetPreference(preference);
    if (!validPairOffsetKey(key)) throw Error('Refused');
    const result = await this.bridge.save(key, value);
    if (!record(result, ['ok', 'value']) || result.ok !== true || result.value !== null) throw Error('Pair offset not saved.');
  }
}

let offsets: DesktopPairOffsets | undefined;
export function desktopPairOffsets(): DesktopPairOffsets | undefined {
  if (offsets) return offsets;
  const bridge = (globalThis as { tachiaiDesktop?: { pairOffsets?: DesktopPairOffsetBridge } }).tachiaiDesktop?.pairOffsets;
  if (!bridge || typeof bridge.read !== 'function' || typeof bridge.save !== 'function') return undefined;
  return offsets = new DesktopPairOffsets(bridge);
}
