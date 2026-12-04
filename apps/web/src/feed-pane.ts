import type { FeedWaitingKind } from '../../../build/core/web/tachiai_core_web.js';
import { feedFailure, type FeedFailure } from './feed-failure';
import { renderText, type TextFormats } from './core-text';
import type { TimingCore } from './player';

export type FeedPaneCore = Pick<TimingCore, 'feedFailureMessage' | 'feedFailureText' | 'feedRecoveryAction' | 'feedRecoveryActionText' |
  'feedWaitingMessage' | 'feedWaitingText'>;
export interface FeedPaneWaiting { kind: FeedWaitingKind; startEpochMs?: number; lastCheckedEpochMs?: number; notOpen: boolean }
export interface FeedPaneInput {
  // The feed's media is ready, its attempt failed, or a fresh attempt runs.
  ready: boolean; failed: boolean; retrying: boolean;
  // Another viewer action holds the feed controls.
  busy: boolean;
  failure?: FeedFailure;
  waiting?: FeedPaneWaiting;
  notAiringCheckedAt?: number;
  // A route switch's pane text (#271), while the feed is moved.
  route?: string;
}
export interface FeedPane { hidden: boolean; text: string; action?: { label: string; enabled: boolean } }

// A feed's pane text and recovery button, as Android's feedMessage and
// feedRecovery, from the core's messages and actions: a waiting feed keeps
// its waiting text and Check now through its own checks; a retry shows its
// progress; a failure shows its reason's text and action, or none. The
// English is the core's; `formats` fills its times, by default the device's.
export function feedPane(core: FeedPaneCore, input: FeedPaneInput, nowEpochMs: number, formats?: TextFormats): FeedPane {
  const label = (action: Parameters<FeedPaneCore['feedRecoveryActionText']>[0]) => renderText(core.feedRecoveryActionText(action));
  const hidden = !input.waiting && !input.failed && input.ready;
  const waiting = input.waiting;
  // During a route switch the pane follows the switch, and its Retry is
  // disabled until the moved feed plays or fails again.
  if (input.route !== undefined && (input.failed || input.retrying)) return { hidden, text: input.route,
    action: { label: label('retry'), enabled: false } };
  if (waiting) return { hidden, text: renderText(core.feedWaitingText(core.feedWaitingMessage(waiting.kind, waiting.startEpochMs ?? null,
    waiting.lastCheckedEpochMs ?? null, nowEpochMs, null, waiting.notOpen), ''), formats),
  action: { label: label('checkNow'), enabled: !input.retrying } };
  if (input.retrying) return { hidden, text: 'Retrying this feed…', action: { label: 'Retrying…', enabled: false } };
  if (input.failed) {
    const failure = input.failure ?? feedFailure('playerFailed'), action = core.feedRecoveryAction(failure);
    // An off-air refusal names when it was last checked (#557).
    const text = renderText(core.feedFailureText(core.feedFailureMessage(failure, true, input.notAiringCheckedAt ?? null)), formats);
    return { hidden, text, ...(action ? { action: { label: label(action), enabled: !input.busy } } : {}) };
  }
  return { hidden, text: 'Preparing this feed…' };
}
