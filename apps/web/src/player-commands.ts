import type { CommandResult, Observation, RelativePlan, TimingCore } from './player';
import type { CommandSeekReport } from '../../../build/core/web/tachiai_core_web.js';

// Shared owned/ad-free media commands. This does not grant provider seeking.
export function relativePlan(core: TimingCore, observation: Observation, deltaMs: bigint, signal?: AbortSignal): RelativePlan {
  if (observation.state !== 'ready') return { outcome: 'unavailable' };
  try {
    // Core integers are safe-integer numbers; anything else is refused there.
    const plan = core.planRelativeSeek({ positionMs: observation.positionMs ?? null, durationMs: observation.durationMs ?? null,
      windowStartMs: observation.windowStartMs ?? null, defaultPositionMs: null, live: observation.live === true,
      seekable: observation.seekable, canSeekDefault: false, playingAd: false }, Number(deltaMs));
    switch (plan.kind) {
      case 'noChange': return { outcome: 'unchanged' };
      case 'unavailable': return { outcome: 'unavailable' };
      case 'unsupported': return { outcome: 'unsupported' };
      case 'adBlocked': return { outcome: 'ad-blocked' };
      case 'outsideWindow': return { outcome: 'outside-window' };
      case 'requested': case 'clamped':
        return { outcome: plan.kind, targetMs: BigInt(plan.targetMs), originMs: observation.live ? observation.windowStartMs : 0,
          toleranceMs: core.playbackLimits().seekToleranceMs };
    }
  } catch { return { outcome: signal?.aborted ? 'cancelled' : 'invalid' }; }
}

export function dispatchRelativeSeek(plan: RelativePlan, deltaMs: bigint, fullStep: boolean,
  dispatch: (seconds: number, toleranceMs: number, accepted?: () => void) => Promise<CommandResult>, accepted?: () => void): Promise<CommandResult> {
  if (plan.outcome !== 'requested' && plan.outcome !== 'clamped') return Promise.resolve(plan.outcome);
  if (fullStep && plan.outcome !== 'requested') return Promise.resolve('outside-window');
  if (plan.targetMs === undefined || plan.originMs === undefined || plan.toleranceMs === undefined) return Promise.resolve('unavailable');
  if (!Number.isSafeInteger(plan.originMs)) return Promise.resolve('invalid');
  const absoluteMs = BigInt(plan.originMs) + plan.targetMs;
  if (absoluteMs < 0n || absoluteMs > BigInt(Number.MAX_SAFE_INTEGER)) return Promise.resolve('invalid');
  const movement = Number(deltaMs < 0n ? -deltaMs : deltaMs);
  if (!Number.isSafeInteger(movement)) return Promise.resolve('invalid');
  // A nudge shorter than the core's tolerance cannot settle at its unchanged
  // starting position.
  return dispatch(Number(absoluteMs) / 1000, Math.min(plan.toleranceMs, movement / 2), accepted);
}

// The player's error and gap-jump events.
export interface PlayerEventSource {
  addEventListener(type: 'error' | 'gapjumped', listener: () => void): void;
  removeEventListener(type: 'error' | 'gapjumped', listener: () => void): void;
}

// Seeks to `seconds` and settles when the element reports where it landed.
// The player's gap jumper can move a seek it has not yet seen to the next
// buffered range, from the previous seek's state (#1251). The core then has
// the target sought again, so it lands where asked, as Android's Media3 does.
export function seekTo(core: TimingCore, video: HTMLVideoElement, player: PlayerEventSource, lifetime: AbortSignal,
  isReady: () => boolean, seconds: number, toleranceMs: number, dispatched?: () => void): Promise<CommandResult> {
  return new Promise(resolve => {
    let settled = false, reissues = 0, seekingSeen = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      video.removeEventListener('seeked', seeked); video.removeEventListener('error', failed);
      video.removeEventListener('seeking', seeking, { capture: true });
      player.removeEventListener('error', failed); player.removeEventListener('gapjumped', jumped);
      lifetime.removeEventListener('abort', cancelled);
      resolve(result);
    };
    const landed = () => Math.abs(video.currentTime - seconds) <= toleranceMs / 1000;
    const step = (report: CommandSeekReport) => {
      switch (core.commandSeekStep(reissues, report)) {
        case 'completed': finish('completed'); break;
        case 'failed': finish('failed'); break;
        case 'reissue':
          ++reissues; seekingSeen = false;
          try { video.currentTime = seconds; } catch { failed(); }
          break;
        case 'wait': break;
      }
    };
    const seeked = () => step({ kind: 'seeked', settled: isReady() && !video.seeking, landed: landed() });
    // Capturing, so this runs before the player's own seeking listener.
    const seeking = () => { seekingSeen = true; };
    const jumped = () => step({ kind: 'gapJumped', landed: landed(), seekingSeen });
    const failed = () => finish('failed');
    const cancelled = () => finish('cancelled');
    const timer = window.setTimeout(() => finish('failed'), core.playbackLimits().seekSettleMs);
    video.addEventListener('seeked', seeked); video.addEventListener('error', failed);
    video.addEventListener('seeking', seeking, { capture: true });
    player.addEventListener('error', failed); player.addEventListener('gapjumped', jumped);
    lifetime.addEventListener('abort', cancelled, { once: true });
    if (lifetime.aborted) cancelled();
    else {
      try {
        video.currentTime = seconds;
        // Accepted request accounting precedes settlement, as in NativeMixedPair.
        dispatched?.();
      } catch { failed(); }
    }
  });
}
