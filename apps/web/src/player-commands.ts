import type { CommandResult, Observation, RelativePlan, TimingCore } from './player';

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
        return { outcome: plan.kind, targetMs: BigInt(plan.targetMs), originMs: observation.live ? observation.windowStartMs : 0 };
    }
  } catch { return { outcome: signal?.aborted ? 'cancelled' : 'invalid' }; }
}

export function dispatchRelativeSeek(plan: RelativePlan, deltaMs: bigint, fullStep: boolean,
  dispatch: (seconds: number, toleranceMs: number, accepted?: () => void) => Promise<CommandResult>, accepted?: () => void): Promise<CommandResult> {
  if (plan.outcome !== 'requested' && plan.outcome !== 'clamped') return Promise.resolve(plan.outcome);
  if (fullStep && plan.outcome !== 'requested') return Promise.resolve('outside-window');
  if (plan.targetMs === undefined || plan.originMs === undefined) return Promise.resolve('unavailable');
  if (!Number.isSafeInteger(plan.originMs)) return Promise.resolve('invalid');
  const absoluteMs = BigInt(plan.originMs) + plan.targetMs;
  if (absoluteMs < 0n || absoluteMs > BigInt(Number.MAX_SAFE_INTEGER)) return Promise.resolve('invalid');
  const movement = Number(deltaMs < 0n ? -deltaMs : deltaMs);
  if (!Number.isSafeInteger(movement)) return Promise.resolve('invalid');
  // A 100 ms nudge cannot settle at its unchanged starting position.
  return dispatch(Number(absoluteMs) / 1000, Math.min(100, movement / 2), accepted);
}

export interface MediaErrorSource {
  addEventListener(type: 'error', listener: () => void): void;
  removeEventListener(type: 'error', listener: () => void): void;
}

export function seekTo(video: HTMLVideoElement, errors: MediaErrorSource, lifetime: AbortSignal,
  isReady: () => boolean, seconds: number, toleranceMs: number, dispatched?: () => void): Promise<CommandResult> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      video.removeEventListener('seeked', seeked); video.removeEventListener('error', failed);
      errors.removeEventListener('error', failed); lifetime.removeEventListener('abort', cancelled);
      resolve(result);
    };
    const seeked = () => finish(isReady() && !video.seeking && Math.abs(video.currentTime - seconds) <= toleranceMs / 1000 ? 'completed' : 'failed');
    const failed = () => finish('failed');
    const cancelled = () => finish('cancelled');
    const timer = window.setTimeout(() => finish('failed'), 5000);
    video.addEventListener('seeked', seeked); video.addEventListener('error', failed);
    errors.addEventListener('error', failed); lifetime.addEventListener('abort', cancelled, { once: true });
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
