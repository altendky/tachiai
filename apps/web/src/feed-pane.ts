import type { FeedPaneAccountCheck, FeedPaneRecovery, FeedWaitingKind, FeedWaitingProgram, RouteNotice } from '../../../build/core/web/tachiai_core_web.js';
import { feedFailure, type FeedFailure } from './feed-failure';
import { renderText, type TextFormats } from './core-text';
import type { TimingCore } from './player';

export type FeedPaneCore = Pick<TimingCore, 'feedPane' | 'feedPaneText' | 'feedPaneActionText' | 'feedWaitingMessage'>;
// A waiting channel's program (#560) carries its title, which stays here.
export interface FeedPaneWaiting {
  kind: FeedWaitingKind; startEpochMs?: number; lastCheckedEpochMs?: number; notOpen: boolean;
  program?: FeedWaitingProgram & { title: string };
}
// A feed's route run (#271, R11, R12): the engine's pane notice during a
// switch or configuration change, whether a switch is moving the feed, and
// its automatic retry burst. A retry's ABEMA account check, and the
// readiness message its failure shows (#1856, Android's accountCheck and
// accountMessage), come with it.
export interface FeedPaneRoute { notice: RouteNotice | null; moving: boolean; recovery: FeedPaneRecovery;
  accountCheck?: FeedPaneAccountCheck; accountMessage?: string }
export interface FeedPaneInput {
  // The feed's media is ready, its attempt failed, or a fresh attempt runs.
  ready: boolean; failed: boolean; retrying: boolean;
  // The feed can be retried now (the core's feed_retry_available); by default it can.
  canRetry?: boolean;
  failure?: FeedFailure;
  waiting?: FeedPaneWaiting;
  notAiringCheckedAt?: number;
  route?: FeedPaneRoute;
  // A replay seeking to its remembered position (#655 part 2).
  resumingMs?: number;
}
export interface FeedPane { hidden: boolean; text: string; action?: { label: string; enabled: boolean } }

const NO_RECOVERY: FeedPaneRecovery = { attempt: null, pending: false, exhausted: false };

// A feed's pane text and recovery button: the shared core decides which
// line wins and what the button offers, as on Android (#991), and writes the
// English; `formats` fills its times, by default the device's.
export function feedPane(core: FeedPaneCore, input: FeedPaneInput, nowEpochMs: number, formats?: TextFormats): FeedPane {
  const waiting = input.waiting, program = waiting?.program;
  const pane = core.feedPane({
    routeNotice: input.route?.notice ?? null, routeMoving: input.route?.moving ?? false, accountCheck: input.route?.accountCheck ?? null,
    waiting: waiting ? core.feedWaitingMessage(waiting.kind, waiting.startEpochMs ?? null, waiting.lastCheckedEpochMs ?? null, nowEpochMs,
      program ? { startEpochMs: program.startEpochMs, endEpochMs: program.endEpochMs, now: program.now } : null, waiting.notOpen) : null,
    canRetry: input.canRetry ?? true, retrying: input.retrying, recovery: input.route?.recovery ?? NO_RECOVERY,
    // A retry replaces the failed attempt, whose failure Android clears as
    // the retry creates the feed.
    failure: input.failed && !input.retrying ? input.failure ?? feedFailure('playerFailed') : null,
    // An off-air refusal names when it was last checked (#557).
    notAiringCheckedAtEpochMs: input.notAiringCheckedAt ?? null, accountFailure: input.route?.accountMessage !== undefined,
    prepared: input.ready && input.resumingMs === undefined, resumeTargetMs: input.resumingMs ?? null,
  });
  const text = pane.message ? renderText(core.feedPaneText(pane.message, program?.title ?? '', input.route?.accountMessage ?? ''), formats) : '';
  return { hidden: !pane.message, text,
    ...(pane.action ? { action: { label: renderText(core.feedPaneActionText(pane.action)), enabled: pane.action.enabled } } : {}) };
}
