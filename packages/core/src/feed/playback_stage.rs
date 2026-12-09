//! The web player's failed step and how its failure reaches the feed's
//! failure latch (#1380, moved from `apps/web/src/playback-failure.ts`).

use super::FeedFailureReason;
use crate::export;

/// The step a web player session was in when it failed: a provider account,
/// Twitch's identity, stream, GQL or permission request, the media itself,
/// its preparation deadline, its cleanup, a stop, or none known.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlaybackFailureStage {
    Account,
    Identity,
    Stream,
    Gql,
    Permission,
    Media,
    Timeout,
    Cleanup,
    Cancelled,
    Unknown,
}

/// How a session's single failure enters the feed's failure latch, as
/// Android's `fail(value)` records it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlaybackFailureObservation {
    /// An observation (`remember`): a stop.
    Remember,
    /// An explicit terminal failure (`rememberTerminal`).
    Terminal,
    /// Kept only when nothing else was observed (`rememberFallbackIfEmpty`):
    /// a failure with neither a reason nor a known step.
    Fallback,
}

/// The feed failure reason for a failed session: the provider adapter's
/// `reason` when it knew one, else Android's fallback for the step that
/// failed. A session that failed with no classification (a controlled
/// fixture's player) failed in its preparation.
#[export]
pub fn playback_failure_reason(
    stage: PlaybackFailureStage,
    reason: Option<FeedFailureReason>,
) -> FeedFailureReason {
    use PlaybackFailureStage as S;
    reason.unwrap_or(match stage {
        S::Timeout => FeedFailureReason::PreparationTimeout,
        S::Cleanup => FeedFailureReason::CleanupFailed,
        S::Cancelled => FeedFailureReason::Stopped,
        S::Media => FeedFailureReason::PlayerFailed,
        S::Account | S::Identity | S::Stream | S::Gql | S::Permission | S::Unknown => {
            FeedFailureReason::PreparationFailed
        }
    })
}

/// How a failed session's failure enters the latch: a stop is an
/// observation, a failure with no reason in no known step a fallback, and
/// anything else an explicit terminal failure.
#[export]
pub fn playback_failure_observation(
    stage: PlaybackFailureStage,
    reason: Option<FeedFailureReason>,
) -> PlaybackFailureObservation {
    if playback_failure_reason(stage, reason) == FeedFailureReason::Stopped {
        PlaybackFailureObservation::Remember
    } else if reason.is_none() && stage == PlaybackFailureStage::Unknown {
        PlaybackFailureObservation::Fallback
    } else {
        PlaybackFailureObservation::Terminal
    }
}
