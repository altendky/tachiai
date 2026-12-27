import type { CommandResult, Observation, RelativePlan, TimingCore } from './player';
import type { CommandSeekReport, CommandSeekStep } from '../../../build/core/web/tachiai_core_web.js';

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
          fromMs: observation.positionMs, toleranceMs: core.playbackLimits().seekToleranceMs };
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

// What a command seek asks of the shared core: its step rule and settle limit.
export type SeekCore = { commandSeekStep(reissues: number, report: CommandSeekReport): CommandSeekStep;
  playbackLimits(): { seekSettleMs: number } };

// The core's command seek rule (command_seek_step) written out as a table,
// for the ABEMA provider frame, which has no core (#1855), as its retry rule
// is (media-retry.ts). Each row is one reissue count, with the step for each
// report in SEEK_REPORTS' order. Rows run until one no longer reissues; past
// the last row, its steps hold. A row is written as one letter per step
// (STEP_CODES), rows separated by '/', which keeps the frame's message small.
export type CommandSeekTable = Readonly<{ settleMs: number; steps: string }>;
const SEEK_REPORTS: readonly CommandSeekReport[] = [false, true].flatMap(first => [false, true].flatMap(second => [
  { kind: 'seeked', settled: first, landed: second }, { kind: 'gapJumped', landed: first, seekingSeen: second }] as CommandSeekReport[]));
const SEEK_STEPS: readonly CommandSeekStep[] = ['completed', 'failed', 'reissue', 'wait'];
const STEP_CODES = 'cfrw';
const SEEK_ROWS = 64;
const seekReportIndex = (report: CommandSeekReport) => SEEK_REPORTS.findIndex(known => known.kind === report.kind && (known.kind === 'seeked' ?
  report.kind === 'seeked' && known.settled === report.settled && known.landed === report.landed :
  report.kind === 'gapJumped' && known.landed === report.landed && known.seekingSeen === report.seekingSeen));
export function commandSeekTable(core: SeekCore): CommandSeekTable {
  const steps: string[] = [];
  for (let reissues = 0; reissues < SEEK_ROWS; reissues++) {
    const row = SEEK_REPORTS.map(report => STEP_CODES[SEEK_STEPS.indexOf(core.commandSeekStep(reissues, report))] ?? '?').join('');
    steps.push(row);
    if (!row.includes('r')) return commandSeekCore({ settleMs: core.playbackLimits().seekSettleMs, steps: steps.join('/') }).table;
  }
  throw new Error('Command seek rule refused');
}
// A table received from elsewhere (the app's message to the provider frame),
// checked exactly, as the core's rule for seekTo.
export function commandSeekCore(value: unknown): SeekCore & { table: CommandSeekTable } {
  const refused = () => { throw new Error('Command seek rule refused'); };
  const plain = (item: unknown) => !!item && typeof item === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(item));
  if (!plain(value) || Object.keys(value as object).sort().join(',') !== 'settleMs,steps') refused();
  const { settleMs, steps } = value as { settleMs: unknown; steps: unknown };
  const pattern = new RegExp(`^[${STEP_CODES}]{${SEEK_REPORTS.length}}$`);
  const rows = typeof steps === 'string' && steps.length <= SEEK_ROWS * (SEEK_REPORTS.length + 1) ? steps.split('/') : [];
  if (!Number.isSafeInteger(settleMs) || (settleMs as number) < 1 || (settleMs as number) > 600000 || rows.length < 1 ||
    rows.length > SEEK_ROWS || rows.some(row => !pattern.test(row)) || rows[rows.length - 1].includes('r')) refused();
  const table: CommandSeekTable = Object.freeze({ settleMs: settleMs as number, steps: steps as string });
  return { table, playbackLimits: () => ({ seekSettleMs: table.settleMs }), commandSeekStep: (reissues, report) => {
    const index = seekReportIndex(report);
    if (!Number.isSafeInteger(reissues) || reissues < 0 || index < 0) return 'failed';
    return SEEK_STEPS[STEP_CODES.indexOf(rows[Math.min(reissues, rows.length - 1)][index])];
  } };
}

// Seeks to `seconds` and settles when the element reports where it landed.
// The player's gap jumper can move a seek it has not yet seen to the next
// buffered range, from the previous seek's state (#1251). The core then has
// the target sought again, so it lands where asked, as Android's Media3 does.
export function seekTo(core: SeekCore, video: HTMLVideoElement, player: PlayerEventSource, lifetime: AbortSignal,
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
