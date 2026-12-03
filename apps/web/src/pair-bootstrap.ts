import type { PlayerFactory, Source } from './player';
import type { QualityStore } from './quality-store';
import type { PairLifecycle, ReplayPositions } from './pair';
import type { PairOffsets } from './pair-offset';

export interface PairBootstrap {
  readonly sources: readonly (Source & { readonly label: string })[];
  readonly factory?: PlayerFactory;
  readonly qualityStore?: QualityStore;
  readonly lifecycle?: PairLifecycle;
  // Remembered pair offsets, where this viewer saves them (the app, #897).
  readonly pairOffsets?: PairOffsets;
  // Remembered replay positions, where this viewer saves them (#655 part 2).
  readonly replayPositions?: ReplayPositions;
}

let configured: PairBootstrap | undefined;
let consumed = false;

// Internal entry-module configuration, consumed before the shared viewer loads.
export function configurePairBootstrap(value: PairBootstrap): void {
  if (configured || consumed) throw new Error('Fixture bootstrap already selected');
  if (value.sources.some(source => source.kind !== 'fixture') && (!value.factory || !value.qualityStore || !value.lifecycle))
    throw new Error('Provider presentation dependencies required.');
  configured = Object.freeze({ ...value, sources: [...value.sources] });
}

export function takePairBootstrap(defaultSources: PairBootstrap['sources']): PairBootstrap {
  if (consumed) throw new Error('Fixture bootstrap already consumed');
  consumed = true;
  return configured ?? { sources: defaultSources };
}
