//! How a viewer prepares a feed's player before it joins the pair (#1557):
//! Android's `prepareViewerSlot`, with its feed session events and its
//! waiting schedule lookup. The host keeps its players and clocks, carries
//! out the step's seeks and reports what it observes.

use crate::{
    FeedFailureReason, FeedProvider, FeedWaitingState, ReplayResumeStatus, SeekOutcome,
    TimingSample, export, outside_live_window, replay_resume_seek_ms,
};

/// What a viewer knows about one feed it has not prepared yet.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FeedPrepareInput {
    /// The slot's selected playback is a replay.
    pub replay_slot: bool,
    /// The feed's player, once it can be read.
    pub sample: Option<TimingSample>,
    /// The slot's remembered replay position is still being read.
    pub positions_loading: bool,
    /// Where the feed would resume
    /// ([`replay_resume_target_ms`](crate::replay_resume_target_ms)), if
    /// anywhere.
    pub resume_target_ms: Option<i64>,
    /// The resume's load ([`replay_resume_load_apply`](crate::replay_resume_load_apply))
    /// once its seek was requested; `None` before.
    pub resume_status: Option<ReplayResumeStatus>,
    /// The feed's initial move to its live position was requested.
    pub live_catch_up_started: bool,
    /// The playback limits' `live_catch_up_ms` has passed since then.
    pub live_catch_up_expired: bool,
}

/// The viewer's next step for an unprepared feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeedPrepareStep {
    /// Nothing yet: look again later.
    Wait,
    /// The feed fails with this reason.
    Fail { reason: FeedFailureReason },
    /// Seek the replay to this position and start its resume load there.
    SeekResume { target_ms: i64 },
    /// Move the live feed to its live position once (its player's default
    /// position) and start the live catch-up limit.
    SeekLiveDefault,
    /// The feed is prepared and joins the pair.
    Prepared,
}

/// Whether a feed resumes a remembered position: a replay slot whose player
/// shows a replay, not a live or still-changing window. A live or changing
/// feed starts at its live point.
#[export]
pub fn feed_prepare_resumes(replay_slot: bool, sample: TimingSample) -> bool {
    replay_slot && !sample.sliding()
}

/// An unprepared feed's next step (Android's `prepareViewerSlot`). A resume
/// that stopped loading fails first, then a live move past its limit. A feed
/// waits until its player is ready, not asked to play and outside an
/// advertisement. Only a replay slot whose player shows a replay resumes a
/// remembered position, once that position is read; it is prepared when its
/// load reaches the target. A live or still-changing window moves to its live
/// position once, and is prepared when its position is inside the window.
#[export]
pub fn feed_prepare_step(input: FeedPrepareInput) -> FeedPrepareStep {
    use FeedPrepareStep as S;
    if matches!(
        input.resume_status,
        Some(ReplayResumeStatus::Stalled | ReplayResumeStatus::TimedOut)
    ) {
        return S::Fail {
            reason: FeedFailureReason::PreparationTimeout,
        };
    }
    if input.live_catch_up_started && input.live_catch_up_expired {
        return S::Fail {
            reason: FeedFailureReason::LivePositionFailed,
        };
    }
    let Some(sample) = input.sample else {
        return S::Wait;
    };
    if !sample.ready || sample.play_requested || sample.playing_ad {
        return S::Wait;
    }
    let replay = feed_prepare_resumes(input.replay_slot, sample);
    if replay && input.positions_loading {
        return S::Wait;
    }
    if let Some(target) = input.resume_target_ms.filter(|_| replay) {
        match input.resume_status {
            None => {
                // A position beyond the item's length resumes just before its end.
                return replay_resume_seek_ms(target, sample.duration_ms)
                    .map_or(S::Wait, |target_ms| S::SeekResume { target_ms });
            }
            Some(ReplayResumeStatus::AtTarget) => {}
            Some(_) => return S::Wait,
        }
    }
    if !input.live_catch_up_started && sample.sliding() {
        return S::SeekLiveDefault;
    }
    if outside_live_window(sample) {
        return S::Wait;
    }
    S::Prepared
}

/// The failure a preparation seek's plan causes, if any: a resume must be
/// requested at exactly its target (or already be there), else
/// `PlayerFailed`; the live move must be requested (or need none), else
/// `LivePositionFailed`. Other steps seek nothing.
#[export]
pub fn feed_prepare_seek_failure(
    step: FeedPrepareStep,
    outcome: SeekOutcome,
    target_ms: Option<i64>,
) -> Option<FeedFailureReason> {
    let accepted = matches!(outcome, SeekOutcome::Requested | SeekOutcome::NoChange);
    match step {
        FeedPrepareStep::SeekResume { target_ms: wanted } => {
            (!accepted || target_ms != Some(wanted)).then_some(FeedFailureReason::PlayerFailed)
        }
        FeedPrepareStep::SeekLiveDefault => {
            (!accepted).then_some(FeedFailureReason::LivePositionFailed)
        }
        FeedPrepareStep::Wait | FeedPrepareStep::Fail { .. } | FeedPrepareStep::Prepared => None,
    }
}

/// What a feed's provider session reports while it prepares and plays.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedSessionEvent {
    Preparing,
    WaitingProvider,
    Ready,
    LicenseRequested,
    LicenseReady,
    VideoFrame,
    /// Its media needs a network approval first.
    NetworkApprovalRequired,
    Failed,
    Stopped,
}

/// The failure a session event causes, if any: a needed network approval is
/// `MediaApprovalRequired`; a failed or stopped session fails with its own
/// failure when it has one (the host's), else `PreparationFailed` or
/// `Stopped`. Other events only report progress.
#[export]
pub fn feed_session_event_failure(event: FeedSessionEvent) -> Option<FeedFailureReason> {
    match event {
        FeedSessionEvent::NetworkApprovalRequired => Some(FeedFailureReason::MediaApprovalRequired),
        FeedSessionEvent::Failed => Some(FeedFailureReason::PreparationFailed),
        FeedSessionEvent::Stopped => Some(FeedFailureReason::Stopped),
        FeedSessionEvent::Preparing
        | FeedSessionEvent::WaitingProvider
        | FeedSessionEvent::Ready
        | FeedSessionEvent::LicenseRequested
        | FeedSessionEvent::LicenseReady
        | FeedSessionEvent::VideoFrame => None,
    }
}

/// Whether a feed attempt may ask its provider for a published schedule
/// (#560), and whether it counts as having looked one up for the waiting
/// state's next signal.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedWaitingLookup {
    /// The attempt may ask for a schedule: the feed is not waiting, or its
    /// waiting period has not looked one up yet.
    pub start_lookup: bool,
    /// The `looked_up` its waiting signal reports: only Twitch asks for a
    /// schedule at startup; any other provider counts as looked up.
    pub looked_up: bool,
}

/// A feed attempt's schedule lookup, from its waiting state (`None`: not
/// waiting) and provider. A fresh waiting period's first check may ask for
/// a schedule once.
#[export]
pub fn feed_waiting_lookup(
    waiting: Option<FeedWaitingState>,
    provider: FeedProvider,
) -> FeedWaitingLookup {
    let start_lookup = waiting
        .as_ref()
        .is_none_or(|state| !state.active || state.start_lookup_needed);
    FeedWaitingLookup {
        start_lookup,
        looked_up: start_lookup || provider != FeedProvider::Twitch,
    }
}
