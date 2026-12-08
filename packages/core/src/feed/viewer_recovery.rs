//! A viewer's decisions around a failed feed (#1308): what a failure does
//! besides its pane, when Retry is offered, what the pane's action, a waiting
//! check or an automatic attempt does, and when an unconfirmed cleanup stops
//! playback or the routes can be released. These are Android's
//! `PrototypeActivity` rules (`failFeed`, `canRetryFeed`, `requestFeedRetry`,
//! `onRecoverFeed`, `processWaitingChecks`).
//!
//! Decisions only: the host keeps its players, cleanup, routes, storage and
//! timers, and carries out the plans.

use crate::{
    FeedFailure, FeedFailureReason, PlaybackNotice, cleanup_recovery_policy, export,
    feed_recovery_action,
};

/// What a host knows about whether a feed can be retried.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedRetryAvailability {
    /// The viewer can still start feeds: no cleanup is unconfirmed and its
    /// playback run is current.
    pub playback_active: bool,
    /// The viewer holds a route for the feed's provider instance.
    pub route_held: bool,
    /// The route engine found every configured route of this feed failed.
    pub routes_exhausted: bool,
    /// The feed's failure, while it stands.
    pub failure: Option<FeedFailure>,
}

/// Whether the feed can be retried now (Android's `canRetryFeed`): its pane
/// offers Retry and Check now only then. A feed whose configured routes all
/// failed retries them from the top (#271).
#[export]
pub fn feed_retry_available(availability: FeedRetryAvailability) -> bool {
    availability.playback_active
        && (availability.route_held
            || availability.routes_exhausted
                && availability
                    .failure
                    .is_some_and(|failure| failure.reason == FeedFailureReason::RoutesExhausted))
}

/// Who asks to retry a failed feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedRetryOrigin {
    /// The pane's recovery button: Check now while the feed waits, otherwise
    /// the user's Retry.
    Pane,
    /// The user's Retry, also the route engine's manual retry of a feed it moved.
    User,
    /// A waiting feed's due check (#587).
    WaitingCheck,
    /// An automatic attempt: the feed's retry burst or a route switch's retry.
    Automatic,
}

/// A request to retry one feed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedRetryRequest {
    pub origin: FeedRetryOrigin,
    /// The feed's failure, while it stands.
    pub failure: Option<FeedFailure>,
    /// The feed waits for its show to go live (#587).
    pub waiting: bool,
    /// [`feed_retry_available`]'s answer.
    pub retry_available: bool,
    /// A route switch is moving this feed.
    pub route_moving: bool,
    /// A retry of this feed was already requested or runs.
    pub retrying: bool,
}

/// What a retry request does.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedRetryPlan {
    /// Nothing; a waiting check is deferred.
    Refused,
    /// The waiting feed checks now and restarts its cadence.
    CheckNow,
    /// The route engine walks the configured routes from the top again
    /// (`UserRetry`); it retries the feed itself.
    RouteRetry,
    /// Reopen the feed once its previous session's cleanup is confirmed.
    Reopen {
        /// Forget the replay's remembered position: Play again starts an
        /// ended replay from its beginning.
        forget_saved_replay_position: bool,
        /// The feed's automatic retry burst ends.
        ends_automatic_recovery: bool,
        /// How long the previous session's cleanup may take after the
        /// request; past it playback stops with
        /// [`PlaybackNotice::PlaybackCleanupUnconfirmed`]
        /// ([`cleanup_recovery_policy`]).
        cleanup_deadline_ms: i64,
    },
}

/// What a retry request does (Android's `onRecoverFeed`, `requestFeedRetry`
/// and `processWaitingChecks`). A waiting check may follow a passing failure
/// that has no action of its own; every other retry needs the failure's
/// recovery action.
#[export]
pub fn feed_retry_plan(request: FeedRetryRequest) -> FeedRetryPlan {
    use FeedRetryOrigin as O;
    if request.origin == O::Pane && request.waiting {
        return FeedRetryPlan::CheckNow;
    }
    let Some(failure) = request.failure else {
        return FeedRetryPlan::Refused;
    };
    if request.route_moving {
        return FeedRetryPlan::Refused;
    }
    let user = matches!(request.origin, O::Pane | O::User);
    if user && failure.reason == FeedFailureReason::RoutesExhausted {
        return if request.retry_available {
            FeedRetryPlan::RouteRetry
        } else {
            FeedRetryPlan::Refused
        };
    }
    if !request.retry_available
        || request.origin != O::WaitingCheck && feed_recovery_action(failure.clone()).is_none()
        || request.retrying
    {
        return FeedRetryPlan::Refused;
    }
    FeedRetryPlan::Reopen {
        forget_saved_replay_position: failure.reason == FeedFailureReason::ReplayEnded,
        ends_automatic_recovery: request.origin != O::Automatic,
        cleanup_deadline_ms: cleanup_recovery_policy().timeout_ms,
    }
}

/// A viewer action that may end its feeds' automatic retry bursts (#1315).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedRetryBurstAction {
    /// The user's Play.
    Play,
    /// The user's Pause, also opening Diagnostics.
    Pause,
    /// Playback lost the device's audio focus to another app.
    FocusLost,
    /// A skip or scrub, also Start over moving every feed by one amount.
    Skip,
    /// Live. `moved`: it moved the pair it started with (requested or
    /// clamped). `keeps_offset`: every feed moved by one amount.
    Live { moved: bool, keeps_offset: bool },
    /// Start over in a replay-and-live view, which moves only the replays;
    /// `moved` and `keeps_offset` as for [`Live`](Self::Live).
    ReplayStartOver { moved: bool, keeps_offset: bool },
    /// A live feed's own Back to live.
    BackToLive,
    /// A Timing adjustment (Advance a feed) that the pair is not busy for.
    TimingAdjustment,
    /// A marked alignment that the pair is not busy for.
    MarkAlignment,
    /// The Offset toggle, once the pair can take it.
    OffsetToggle,
}

/// Whether a viewer action ends every feed's automatic retry burst: its
/// pending attempt is dropped and its attempt count starts again (Android's
/// `cancelRetryPlaybackIntent`). Play, Pause, losing audio focus, Back to
/// live, Timing adjustments, marked alignments and the Offset toggle do; a
/// skip keeps the pair's relationship and does not; Live and Start over do
/// only when they moved the pair and dropped its offset. Leaving the viewer,
/// also for the background, ends the bursts with the viewer's run.
#[export]
pub fn feed_retry_burst_cancelled(action: FeedRetryBurstAction) -> bool {
    use FeedRetryBurstAction as A;
    match action {
        A::Play
        | A::Pause
        | A::FocusLost
        | A::BackToLive
        | A::TimingAdjustment
        | A::MarkAlignment
        | A::OffsetToggle => true,
        A::Skip => false,
        A::Live {
            moved,
            keeps_offset,
        }
        | A::ReplayStartOver {
            moved,
            keeps_offset,
        } => moved && !keeps_offset,
    }
}

/// A feed failure as its viewer records it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedFailurePlanInput {
    pub failure: FeedFailure,
    /// [`feed_retry_available`]'s answer as the failure is recorded.
    pub retry_available: bool,
    /// The viewer is in the foreground (Android's resumed activity).
    pub resumed: bool,
    /// The viewer is closing.
    pub closing: bool,
    /// A user pause, focus loss, the background or Stop holds playback.
    pub explicit_playback_held: bool,
}

/// What a failure does besides its pane (Android's `failFeed`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedFailurePlan {
    /// The feed's waiting state takes the failure (`feed_waiting_apply`'s
    /// `Failed`); otherwise its waiting ends.
    pub waiting_allowed: bool,
    /// Automatic recovery may schedule an attempt (`allow_recovery`). A feed
    /// that waits spends no automatic attempt.
    pub automatic_recovery_allowed: bool,
    /// Forget the session's last replay position: Play again starts an ended
    /// replay from its beginning.
    pub forget_replay_position: bool,
    /// Remember when this off-air refusal was checked (#557).
    pub not_airing_checked: bool,
}

/// What a failure does besides its pane. Every failure also loses the
/// pair's applied offset: a saved offset is restored again once both feeds
/// play ([`pair_offset_restore_step`](crate::pair_offset_restore_step)).
#[export]
pub fn feed_failure_plan(input: FeedFailurePlanInput) -> FeedFailurePlan {
    let open = input.retry_available && input.resumed && !input.closing;
    let reason = input.failure.reason;
    FeedFailurePlan {
        waiting_allowed: open,
        automatic_recovery_allowed: open && !input.explicit_playback_held,
        forget_replay_position: reason == FeedFailureReason::ReplayEnded,
        not_airing_checked: matches!(
            reason,
            FeedFailureReason::ChannelNotAiring | FeedFailureReason::ChannelNotOpen
        ),
    }
}

/// One selected feed of a viewer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedViewerFeed {
    pub failed: bool,
    /// Its failure offers a recovery action ([`feed_recovery_action`]).
    pub recovery_offered: bool,
    /// It waits for its show to go live.
    pub waiting: bool,
}

/// A viewer after one of its feeds failed and was closed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedViewerInput {
    /// Each selected feed, with the one that failed.
    pub feeds: Vec<FeedViewerFeed>,
    /// The failed feed's cleanup could not be confirmed.
    pub cleanup_unconfirmed: bool,
    /// A route switch runs.
    pub route_switching: bool,
}

/// What the viewer does after a feed failed and was closed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedViewerPlan {
    /// Every selected feed still running fails with this failure.
    pub fail_running: Option<FeedFailure>,
    /// Playback stops with this notice.
    pub stop: Option<PlaybackNotice>,
    /// The viewer's routes can be released: every selected feed failed,
    /// none offers an action or waits, and no route switch runs. Waiting
    /// checks need their routes, and a switch its run.
    pub release_routes: bool,
}

/// What the viewer does after a feed failed and was closed (Android's
/// `failFeed`): an unconfirmed cleanup fails the other feeds and stops
/// playback, since no feed may start until the app restarts.
#[export]
pub fn feed_viewer_plan(input: FeedViewerInput) -> FeedViewerPlan {
    let unconfirmed = input.cleanup_unconfirmed;
    // Running feeds fail with CleanupFailed, which offers no action.
    let settled = |feed: &FeedViewerFeed| {
        if feed.failed {
            !feed.recovery_offered && !feed.waiting
        } else {
            unconfirmed
        }
    };
    FeedViewerPlan {
        fail_running: unconfirmed.then(|| FeedFailure::new(FeedFailureReason::CleanupFailed)),
        stop: unconfirmed.then_some(PlaybackNotice::StoppedCleanupUnconfirmed),
        release_routes: !input.route_switching && input.feeds.iter().all(settled),
    }
}
