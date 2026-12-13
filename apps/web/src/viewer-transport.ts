import type { Observation, PlayerSession, TimingCore } from './player';
import type { Side } from './pair';
import type { FeedSample, FeedSide, MediaKey, PairSkipPlan, PlaybackSpeed, RemoteKey, TimingSample } from '../../../build/core/web/tachiai_core_web.js';

// The web host's side of the shared core's transport (#655, #660): it maps
// players, keys and sides into the core's neutral values. Every rule (skip
// plans, refusals, positions, steps, taps, remembered positions) is the
// core's, and so is their English (rendered by core-text.ts).

export const coreSide = (side: Side): FeedSide => side === 'A' ? 'a' : 'b';
export const webSide = (side: FeedSide): Side => side === 'a' ? 'A' : 'B';

// Start over moves every feed back by one shared amount, as far as the
// earliest feed's start. The core's own constant (-i64::MAX) is beyond the
// safe-integer range the binding admits, so the web passes its most negative
// safe delta, which is as far back as any replay reaches.
export const START_OVER_MS = -Number.MAX_SAFE_INTEGER;

// A plan that moved nothing before any feed was asked, for example while
// another adjustment holds the pair.
export const UNAVAILABLE_PLAN: PairSkipPlan = Object.freeze({ outcome: 'unavailable', movementMs: 0, targets: [], blockedBy: null,
  limitedBy: null, limitedAtLive: false, keepsOffset: true }) as PairSkipPlan;
export const moved = (plan: PairSkipPlan) => plan.outcome === 'requested' || plan.outcome === 'clamped';

// The end of the buffered range at the playhead, on the window's clock.
function bufferedMs(player: PlayerSession, value: Observation): number | null {
  const video = player.surface;
  if (!(video instanceof HTMLVideoElement) || value.positionMs === undefined) return null;
  const time = video.currentTime, ranges = video.buffered;
  for (let index = 0; index < ranges.length; index++) {
    if (ranges.start(index) <= time && time <= ranges.end(index)) {
      const end = Math.round((ranges.end(index) - time) * 1000) + value.positionMs;
      return Number.isSafeInteger(end) ? end : null;
    }
  }
  return value.positionMs;
}

function speed(core: Pick<TimingCore, 'playbackSpeed'>, player: PlayerSession): PlaybackSpeed {
  const video = player.surface;
  return video instanceof HTMLVideoElement ? core.playbackSpeed(video.playbackRate) : 'normal';
}

// One feed's player as the core's TimingSample. `ready` is the host's
// READY (media can play and is not seeking). A browser live window's live
// point is its seek range end, which is also its player's own default
// position (Shaka's goToLive); a live player reporting that default can seek
// to it (Back to live). The web reports no continuous live offset and no
// advertisement (#973).
export function timingSample(core: Pick<TimingCore, 'playbackSpeed'>, player: PlayerSession | undefined, ready: boolean): TimingSample | null {
  if (!player) return null;
  let value: Observation;
  try { value = player.observe(); } catch { return null; }
  if (value.state !== 'ready') return null;
  const live = value.live === true, position = value.positionMs ?? null, duration = value.durationMs ?? null;
  return {
    positionMs: position, durationMs: duration, bufferedMs: bufferedMs(player, value),
    liveOffsetMs: null, targetLiveOffsetMs: null,
    windowStartMs: value.windowStartMs ?? null, defaultPositionMs: live ? value.defaultPositionMs ?? duration : null,
    live, dynamic: live, seekable: value.seekable, canSeekDefault: live && value.defaultPositionMs !== undefined, playingAd: false,
    ready, playRequested: !value.paused, playing: ready && !value.paused && !value.seeking, speed: speed(core, player),
  };
}

export const feedSamples = (samples: Partial<Record<Side, TimingSample | null>>): FeedSample[] =>
  (['A', 'B'] as const).filter(side => side in samples).map(side => ({ side: coreSide(side), sample: samples[side] ?? null }));

// Desktop keys for the core's remote keys: arrows and Enter, as Android
// TV's D-pad and Select.
export function remoteKey(event: Pick<KeyboardEvent, 'key'>): RemoteKey {
  switch (event.key) {
    case 'ArrowLeft': return 'left';
    case 'ArrowRight': return 'right';
    case 'Enter': return 'select';
    default: return 'other';
  }
}

// Hardware media fast-forward and rewind.
export function mediaKey(event: Pick<KeyboardEvent, 'key'>): MediaKey {
  switch (event.key) {
    case 'MediaFastForward': return 'fastForward';
    case 'MediaRewind': return 'rewind';
    default: return 'other';
  }
}
