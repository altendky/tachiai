import { channelNotAiringMessage, feedRecoveryAction, feedViewerMessage, type ClockFormat, type FeedFailure } from './feed-failure';
import { feedWaitingMessage, type FeedWaitingKind } from './feed-waiting';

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
// feedRecovery: a waiting feed keeps its waiting text and Check now through
// its own checks; a retry shows its progress; a failure shows its reason's
// text and action, or none.
export function feedPane(input: FeedPaneInput, nowEpochMs: number, format: ClockFormat = {}): FeedPane {
  const hidden = !input.waiting && !input.failed && input.ready;
  const waiting = input.waiting;
  // During a route switch the pane follows the switch, and its Retry is
  // disabled until the moved feed plays or fails again.
  if (input.route !== undefined && (input.failed || input.retrying)) return { hidden, text: input.route, action: { label: 'Retry', enabled: false } };
  if (waiting) return { hidden, text: feedWaitingMessage(waiting.kind, waiting.startEpochMs, waiting.lastCheckedEpochMs, nowEpochMs,
    { ...format, notOpen: waiting.notOpen }), action: { label: 'Check now', enabled: !input.retrying } };
  if (input.retrying) return { hidden, text: 'Retrying this feed…', action: { label: 'Retrying…', enabled: false } };
  if (input.failed) {
    const failure = input.failure ?? { reason: 'player-failed' }, action = feedRecoveryAction(failure);
    const text = input.notAiringCheckedAt === undefined ? feedViewerMessage(failure) :
      channelNotAiringMessage(failure, input.notAiringCheckedAt, format);
    return { hidden, text, ...(action ? { action: { label: action, enabled: !input.busy } } : {}) };
  }
  return { hidden, text: 'Preparing this feed…' };
}
