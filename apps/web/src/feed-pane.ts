import type { FeedWaitingKind } from '../../../build/core/web/tachiai_core_web.js';
import { feedFailure, type FeedFailure } from './feed-failure';
import { FEED_RECOVERY_LABEL, feedFailureText, feedWaitingText, localFeedClockText, type FeedClockText } from './feed-text';
import type { TimingCore } from './player';

export type FeedPaneCore = Pick<TimingCore, 'feedFailureMessage' | 'feedRecoveryAction' | 'feedWaitingMessage'>;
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
// progress; a failure shows its reason's text and action, or none.
export function feedPane(core: FeedPaneCore, input: FeedPaneInput, nowEpochMs: number,
  clock: FeedClockText = localFeedClockText()): FeedPane {
  const hidden = !input.waiting && !input.failed && input.ready;
  const waiting = input.waiting;
  // During a route switch the pane follows the switch, and its Retry is
  // disabled until the moved feed plays or fails again.
  if (input.route !== undefined && (input.failed || input.retrying)) return { hidden, text: input.route,
    action: { label: FEED_RECOVERY_LABEL.retry, enabled: false } };
  if (waiting) return { hidden, text: feedWaitingText(core.feedWaitingMessage(waiting.kind, waiting.startEpochMs ?? null,
    waiting.lastCheckedEpochMs ?? null, nowEpochMs, null, waiting.notOpen), undefined, clock),
  action: { label: FEED_RECOVERY_LABEL.checkNow, enabled: !input.retrying } };
  if (input.retrying) return { hidden, text: 'Retrying this feed…', action: { label: 'Retrying…', enabled: false } };
  if (input.failed) {
    const failure = input.failure ?? feedFailure('playerFailed'), action = core.feedRecoveryAction(failure);
    // An off-air refusal names when it was last checked (#557).
    const text = feedFailureText(core.feedFailureMessage(failure, true, input.notAiringCheckedAt ?? null), clock);
    return { hidden, text, ...(action ? { action: { label: FEED_RECOVERY_LABEL[action], enabled: !input.busy } } : {}) };
  }
  return { hidden, text: 'Preparing this feed…' };
}
