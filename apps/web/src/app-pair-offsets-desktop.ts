import { parsePairOffsetPreference, validPairOffsetKey, validPairOffsetLegacyKey, type PairOffsetLegacyKey, type PairOffsetPreference } from './pair-offset-record';
import type { PairOffsetStore } from './pair-offset';
import { loadAppModel } from './app-model-loader';

// The desktop app's pair offsets bridge (apps/desktop/src/preload.cts). Saved
// offsets live in the desktop main process, encrypted with OS storage, as
// Android keeps them in its encrypted private store (#897). The page reads and
// writes one pair's record at a time by its opaque key, with the pair's former
// key when it has one (drift 18). The browser app,
// without this bridge, keeps them in its own store (app-pair-offset-store.ts).
interface DesktopPairOffsetBridge {
  read(key: string, legacy?: PairOffsetLegacyKey): Promise<unknown>;
  save(key: string, preference: PairOffsetPreference): Promise<unknown>;
}

const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

export class DesktopPairOffsets implements PairOffsetStore {
  constructor(private readonly bridge: DesktopPairOffsetBridge) {}
  async read(key: string, legacy?: PairOffsetLegacyKey): Promise<PairOffsetPreference | null> {
    const model = await loadAppModel();
    if (!validPairOffsetKey(model, key) || (legacy !== undefined && !validPairOffsetLegacyKey(model, legacy))) throw Error('Refused');
    const result = await (legacy === undefined ? this.bridge.read(key) : this.bridge.read(key, { key: legacy.key, reversed: legacy.reversed }));
    if (!record(result, ['ok', 'value']) || result.ok !== true) throw Error('Pair offset unavailable.');
    return result.value === null ? null : parsePairOffsetPreference(model, result.value);
  }
  async save(key: string, preference: PairOffsetPreference): Promise<void> {
    const model = await loadAppModel(), value = parsePairOffsetPreference(model, preference);
    if (!validPairOffsetKey(model, key)) throw Error('Refused');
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
