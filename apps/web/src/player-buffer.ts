import type { PlayerBufferPolicy } from '../../../build/core/web/tachiai_core_web.js';

export type { PlayerBufferPolicy };

// The shared core's buffer policy (#1497), as Android's load control applies
// it: a player keeps the policy's media buffered ahead and starts once its
// start goal is buffered. Shaka has one goal for starting and for resuming
// after a rebuffer, so, as the core says, it uses the start goal until
// playback has first started and the rebuffer goal after that.
export const shakaBuffering = (policy: PlayerBufferPolicy, started: boolean) =>
  ({ bufferingGoal: policy.aheadMs / 1000, rebufferingGoal: (started ? policy.rebufferMs : policy.startMs) / 1000 });

interface BufferedPlayer {
  configure(config: { streaming: ReturnType<typeof shakaBuffering> }): boolean;
  addEventListener(type: 'buffering', listener: (event: Event) => void): void;
  removeEventListener(type: 'buffering', listener: (event: Event) => void): void;
}

// Configures a Shaka player before it loads; false when Shaka refused it.
// Its first buffering event that ends buffering is playback starting.
export function applyBufferPolicy(player: BufferedPlayer, policy: PlayerBufferPolicy): boolean {
  if (player.configure({ streaming: shakaBuffering(policy, false) }) === false) return false;
  const started = (event: Event) => {
    if ((event as Event & { buffering?: unknown }).buffering !== false) return;
    player.removeEventListener('buffering', started);
    player.configure({ streaming: shakaBuffering(policy, true) });
  };
  player.addEventListener('buffering', started);
  return true;
}

// A policy received from elsewhere (the app's message to the provider
// frame), checked exactly: whole milliseconds up to two minutes, ahead at
// least as long as either goal, as Shaka requires.
export function playerBufferPolicy(value: unknown): PlayerBufferPolicy {
  const names = ['aheadMs', 'startMs', 'rebufferMs'];
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const valid = (item: unknown): item is number => Number.isSafeInteger(item) && (item as number) >= 0 && (item as number) <= 120000;
  if (!record || Object.keys(record).sort().join() !== [...names].sort().join() || !names.every(name => valid(record[name]))) throw new Error('Buffer policy refused');
  const policy = { aheadMs: record.aheadMs as number, startMs: record.startMs as number, rebufferMs: record.rebufferMs as number };
  if (policy.aheadMs < policy.startMs || policy.aheadMs < policy.rebufferMs) throw new Error('Buffer policy refused');
  return policy;
}
