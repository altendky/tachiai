import type { TimingCore } from './player';
import { renderText } from './core-text';

// The shared core writes its timing messages' English (#991); shared-viewer.ts
// renders them. This keeps the viewer's own line around a core time.

type Clock = Pick<TimingCore, 'playbackClock' | 'playbackClockText'>;

// h:mm:ss, or m:ss while the total is under an hour. Negative values show 0.
export const playbackTime = (core: Clock, ms: number, totalMs = ms): string =>
  renderText(core.playbackClockText(core.playbackClock(ms, totalMs)));

// A resuming feed's pane: "Resuming at 2:14:05…".
export const resumingText = (core: Clock, targetMs: number): string => `Resuming at ${playbackTime(core, targetMs)}…`;
