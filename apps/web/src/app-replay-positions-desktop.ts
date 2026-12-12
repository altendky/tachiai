import {
  parseReplayPositionItems, parseReplayPositions, type ReplayPositionStore, type StoredReplayPosition,
} from './replay-position-record';
import { loadAppModel } from './app-model-loader';

// The desktop app's replay positions bridge (apps/desktop/src/preload.cts).
// Remembered positions live in the desktop main process, encrypted with OS
// storage, as Android keeps them in its encrypted private store (#655 part 2).
// The page asks for the items it plays by their opaque keys; a read's reply
// is a list of { item, positionMs } holding only items it asked for. The
// browser app, without this bridge, keeps them in its own store
// (app-replay-position-store.ts).
interface DesktopReplayPositionBridge {
  read(items: string[]): Promise<unknown>;
  record(positions: StoredReplayPosition[]): Promise<unknown>;
  forget(items: string[]): Promise<unknown>;
}

const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const written = (result: unknown) => record(result, ['ok', 'value']) && result.ok === true && result.value === null;

export class DesktopReplayPositions implements ReplayPositionStore {
  constructor(private readonly bridge: DesktopReplayPositionBridge) {}
  async read(items: readonly string[]): Promise<Map<string, number>> {
    const model = await loadAppModel(), wanted = parseReplayPositionItems(model, items, true);
    if (!wanted.length) return new Map();
    const result = await this.bridge.read(wanted);
    if (!record(result, ['ok', 'value']) || result.ok !== true) throw Error('Replay positions unavailable.');
    const positions = parseReplayPositions(model, result.value);
    if (!positions.every(position => wanted.includes(position.item))) throw Error('Replay positions unavailable.');
    return new Map(positions.map(position => [position.item, position.positionMs]));
  }
  async record(positions: readonly StoredReplayPosition[]): Promise<void> {
    const value = parseReplayPositions(await loadAppModel(), positions);
    if (!value.length) return;
    if (!written(await this.bridge.record(value))) throw Error('Replay positions not saved.');
  }
  async forget(items: readonly string[]): Promise<void> {
    const value = parseReplayPositionItems(await loadAppModel(), items);
    if (!value.length) return;
    if (!written(await this.bridge.forget(value))) throw Error('Replay positions not saved.');
  }
}

let positions: DesktopReplayPositions | undefined;
export function desktopReplayPositions(): DesktopReplayPositions | undefined {
  if (positions) return positions;
  const bridge = (globalThis as { tachiaiDesktop?: { replayPositions?: DesktopReplayPositionBridge } }).tachiaiDesktop?.replayPositions;
  if (!bridge || typeof bridge.read !== 'function' || typeof bridge.record !== 'function' || typeof bridge.forget !== 'function') return undefined;
  return positions = new DesktopReplayPositions(bridge);
}
