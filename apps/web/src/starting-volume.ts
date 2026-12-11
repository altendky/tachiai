import type { TimingCore } from './player';

// A player's volume before the viewer applies its mix: the shared core's
// default mix for one feed, as Android's players (#1495).
export type StartingVolumeCore = Pick<TimingCore, 'viewerMixDefault' | 'viewerMixGains'>;
export const startingVolume = (core: StartingVolumeCore): number =>
  core.viewerMixGains(core.viewerMixDefault(), false).a;

// The ABEMA provider frame cannot compile the core, so its player starts at
// this copy, tested against startingVolume (starting-volume.spec.ts).
export const PROVIDER_FRAME_STARTING_VOLUME = 0.5;
