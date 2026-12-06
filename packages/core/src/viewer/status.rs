//! The pair's transport status (#991): what Play, Pause, Timing, Mark, skips,
//! Back to live and building delay report in the Status panel and its brief
//! notices. Ported from Android's `NativeMixedPair`,
//! `PrototypePlaybackController` and `NativeReplayPair`, whose words are the
//! shared rule.
//!
//! Hosts keep their transactions and decide, as they run, which status
//! stands; the core holds the vocabulary, the few shared choices below and
//! the English (`viewer_status_text`).

use crate::{
    FeedSide, MarkedAlignmentPlan, OldestResumeNotice, PairSkipPlan, RelativeNudgeOutcome,
    SeekOutcome, TimingTargetProblem, export,
};

/// Whose transport a status describes: the pair, or the one available feed
/// of a viewer whose other feed is missing (or a single-feed viewer).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerStatusScope {
    Pair,
    Feed,
}

/// A held pair transaction, named in its status: "Timing", "Marked
/// alignment", "Catch-up" (Back to live) or "Skip".
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTransaction {
    Timing,
    MarkedAlignment,
    CatchUp,
    Skip,
}

/// Why a held transaction could not resume both feeds. The target
/// failures name the transaction's target ("Timing target", "Marked target",
/// "Skip target"); the others name the transaction.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransactionResumeFailure {
    /// "cannot resume in the current live window"
    LiveWindow,
    /// "resume denied"
    Denied,
    /// "authorization changed"
    AuthorizationChanged,
    /// "resume timed out"
    TimedOut,
    /// The target's session changed.
    TargetSessionChanged,
    /// The target no longer stands.
    Target { problem: TimingTargetProblem },
    /// "untouched feed is no longer held READY"
    UntouchedNotHeld,
    /// "untouched feed clock kind changed"
    UntouchedClockKindChanged,
    /// "untouched feed cannot continue its buffered point"
    UntouchedCannotContinue,
    /// "audio focus denied"
    FocusDenied,
    /// "playback request was refused"
    PlayRefused,
}

/// Why a building delay stopped (#618).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildStop {
    AuthorizationLost,
    /// Its clock moved backward.
    ClockMovedBackward,
    /// The held feed did not resume at its target.
    NotResumed {
        side: FeedSide,
    },
    /// The other feed did not play on long enough.
    PeerShort {
        side: FeedSide,
    },
    /// The held feed changed while held.
    HeldChanged {
        side: FeedSide,
    },
    /// The other feed stopped playing.
    PeerStopped {
        side: FeedSide,
    },
    /// A playback clock is unavailable.
    ClockUnavailable,
    /// The held feed's target left its window.
    TargetLeftWindow {
        side: FeedSide,
    },
    /// The held feed's resume was refused.
    ResumeRefused {
        side: FeedSide,
    },
    /// The held feed's recorded history ran out.
    HistoryRanOut {
        side: FeedSide,
    },
}

/// How a canceled building delay ended.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildCancel {
    /// Pause canceled it: "; paused."
    Paused,
    /// A skip or Live that moved nothing restored the held feed.
    OffsetUnchanged,
    /// The held feed could not be restored.
    OffsetUnknown,
    /// A skip, Live or Back to live moved the feeds on.
    Moved,
    /// The pair's coordination ended.
    CoordinationEnded,
}

/// Why a skip, Live or Start over moved neither feed after holding both
/// (#660). `side` names the feed, or "A feed" when none is known.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipHoldRefusal {
    /// "wasn't ready once held"
    NotReady { side: Option<FeedSide> },
    /// "changed while holding both feeds"
    Changed { side: Option<FeedSide> },
    /// "started an advertisement while holding both feeds"
    Advertisement { side: Option<FeedSide> },
    /// "can no longer skip"
    CannotSkip { side: Option<FeedSide> },
    /// "is outside its window"
    OutsideWindow { side: Option<FeedSide> },
    /// "is live"
    Live { side: Option<FeedSide> },
    /// "can't move any further"
    AtLimit { side: Option<FeedSide> },
}

/// The Status panel's playback line. Variants with `held` word whether the
/// pause that followed a refusal took effect ("both paused") or was itself
/// refused ("pause refused; Stop required"). Variants with `canceled_build`
/// follow a building delay that Back to live canceled.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewerStatus {
    // The viewer and its transport.
    /// No pair or feed has been prepared: "Use setup to prepare playback."
    NoPlayback,
    /// "No playable feeds."
    NoPlayableFeeds,
    /// "Prepared paused; press Play."
    Prepared,
    /// A single feed prepared: `single` is a single-feed viewer, otherwise
    /// the other feed of a pair is unavailable.
    FeedPrepared {
        single: bool,
    },
    /// The one available feed plays.
    FeedPlaying {
        single: bool,
    },
    /// A retried feed joined its still-playing partner (#737).
    FeedRejoined,
    /// The viewer waits for the playing feed to resume before a retried feed
    /// rejoins it.
    WaitingToRejoin,
    /// The viewer waits to pause the original provider player.
    WaitingToPausePlayer,
    /// "Paused."
    Paused,
    PauseRefused {
        scope: ViewerStatusScope,
    },
    FocusLost {
        scope: ViewerStatusScope,
        held: bool,
    },
    /// Play needs every feed READY (and the single feed outside an advertisement).
    NotReadyForPlay {
        scope: ViewerStatusScope,
    },
    /// Play found a live feed outside its current window.
    PlayStaleLive {
        scope: ViewerStatusScope,
        held: bool,
    },
    /// Audio focus or playback admission was denied.
    PlayDenied {
        scope: ViewerStatusScope,
    },
    PlayRefused {
        scope: ViewerStatusScope,
        held: bool,
    },
    /// "Play requested; no synchronization lock."
    PlayRequested,
    /// Play resumed a feed at its oldest recorded point (#618).
    OldestResumed {
        notice: OldestResumeNotice,
    },
    OldestResumeRefused {
        scope: ViewerStatusScope,
        held: bool,
    },
    /// "Relative timing requires two playable feeds."
    TimingUnpaired,
    /// "Marked alignment requires two playable feeds."
    MarkUnpaired,
    /// "Pair coordination ended."
    CoordinationEnded,
    Stopped {
        cleanup_failed: bool,
    },

    // Timing (a relative step) and direct shifts.
    /// "Shift refused: OUTSIDE_WINDOW"
    ShiftRefused {
        outcome: SeekOutcome,
    },
    ShiftClockUnavailable,
    /// "Delay is limited to 6:00" (#618).
    DelayLimited,
    FullStepUnavailable,
    /// "No shift within the current window."
    NoShift,
    /// "Seek refused or changed; pause requested for both."
    SeekRefused,
    /// Holding both for the selected target (8 s maximum).
    TimingHolding,
    /// A relative step while a seek check runs.
    TimingBusy,
    /// "Relative shift: NO_FULL_STEP; no full step selected."
    TimingUnselected {
        outcome: RelativeNudgeOutcome,
    },
    /// The step's target was observed held within `tolerance_ms`.
    TimingObserved {
        tolerance_ms: i64,
    },
    /// "Seek check timed out or authorization lost; pause requested for both."
    SeekCheckFailed,
    /// "Seek check timed out; pause requested for both."
    SeekCheckTimedOut,

    // Building delay (#618). `side` is the held feed.
    /// More recorded history is needed, and a delay builds only while both play.
    DelayBuildNeedsPlayback,
    DelayBuildRefused,
    DelayBuildClockUnavailable,
    DelayBuildWindowChanged {
        side: FeedSide,
    },
    DelayBuildSeekRefused,
    DelayBuilding {
        side: FeedSide,
    },
    /// A Timing step would move the held feed further forward than it can.
    DelayBuildCannotResume {
        side: FeedSide,
    },
    DelayBuildRemaining {
        side: FeedSide,
        remaining_ms: i64,
    },
    DelayBuildResuming {
        side: FeedSide,
    },
    DelayBuilt {
        side: FeedSide,
    },
    DelayBuildStopped {
        reason: DelayBuildStop,
        held: bool,
    },
    DelayBuildCanceled {
        cancel: DelayBuildCancel,
    },
    /// The held feed's oldest history moved on; the build takes longer.
    DelayBuildHistoryMoved {
        side: FeedSide,
    },

    // Mark (marked alignment).
    MarkNoChange,
    /// The marked step is larger than the feeds' windows allow.
    MarkUnavailable {
        requested_ms: i64,
        available_ms: i64,
    },
    /// "Marked alignment refused: OUTSIDE_WINDOW."
    MarkRefused {
        outcome: SeekOutcome,
    },
    MarkRefusedAfterHold,
    MarkTargetChanged {
        dispatched: bool,
    },
    MarkDispatchUncertain,
    MarkHolding,
    MarkAuthorizationLost,
    MarkTimedOut,
    MarkObserved,

    // Skips, Live and Start over (#655, #660).
    SkipUnmoved {
        reason: SkipHoldRefusal,
        canceled_build: bool,
        resumed: bool,
    },
    SkipAuthorizationLost,
    SkipRefusedBy {
        side: FeedSide,
    },
    SkipCheckFailed,
    SkipCheckTimedOut,
    /// A single feed's skip was refused.
    FeedSkipRefused,

    // Held transactions resuming both feeds.
    ResumeFailed {
        transaction: ViewerTransaction,
        failure: TransactionResumeFailure,
        held: bool,
    },
    ResumeRequested {
        transaction: ViewerTransaction,
    },

    // Back to live (catch-up).
    CatchUpBusy,
    CatchUpNeedsLiveFeed,
    CatchUpNotAdmitted,
    CatchUpNotDispatched {
        outcome: SeekOutcome,
        canceled_build: bool,
    },
    CatchUpHoldRefused {
        scope: ViewerStatusScope,
        canceled_build: bool,
    },
    CatchUpRefused {
        scope: ViewerStatusScope,
        held: bool,
        canceled_build: bool,
    },
    CatchUpRequested {
        canceled_build: bool,
    },
    CatchUpTimedOut {
        scope: ViewerStatusScope,
        held: bool,
    },
    CatchUpAuthorizationLost {
        scope: ViewerStatusScope,
        held: bool,
    },
    /// The SDK's live default is READY and held; Play is explicit.
    CatchUpSettled {
        scope: ViewerStatusScope,
    },
    /// A single feed's Back to live could not resume it.
    BackToLiveCannotResume,
    BackToLiveRequested,

    // The developer replay pair (`NativeReplayPair`).
    ReplayFocusDenied,
    ReplayPlayRefused,
    ReplayPlayRequested,
    /// "Alignment refused: OUT_OF_RANGE"
    ReplayAlignmentRefused {
        outcome: ReplayAlignmentOutcome,
    },
    ReplayHoldRefused,
    ReplayPartialSeekRefused,
    ReplayHolding,
    ReplaySeekTimedOut,
    ReplayObserved,
}

/// The developer replay pair's alignment outcomes.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayAlignmentOutcome {
    Requested,
    Unavailable,
    Unsupported,
    AdBlocked,
    OutOfRange,
}

/// Why a skip, Live or Start over that held both feeds moved neither, from
/// the plan made again once held (Android's `heldRefusalReason`).
#[export]
pub fn skip_hold_refusal(plan: PairSkipPlan) -> SkipHoldRefusal {
    let side = plan.blocked_by.or(plan.limited_by);
    match plan.outcome {
        SeekOutcome::AdBlocked => SkipHoldRefusal::Advertisement { side },
        SeekOutcome::Unsupported => SkipHoldRefusal::CannotSkip { side },
        SeekOutcome::OutsideWindow => SkipHoldRefusal::OutsideWindow { side },
        SeekOutcome::NoChange if plan.limited_at_live => SkipHoldRefusal::Live { side },
        SeekOutcome::NoChange => SkipHoldRefusal::AtLimit { side },
        _ => SkipHoldRefusal::NotReady { side },
    }
}

/// Why a marked alignment moved nothing before holding, or `None` when its
/// plan was requested. `delta_ms` is the marked step.
#[export]
pub fn marked_alignment_refusal(plan: MarkedAlignmentPlan, delta_ms: i64) -> Option<ViewerStatus> {
    Some(match plan.outcome {
        SeekOutcome::Requested => return None,
        SeekOutcome::NoChange => ViewerStatus::MarkNoChange,
        _ if plan.delay_limited => ViewerStatus::DelayLimited,
        outcome => match plan.available_magnitude_ms {
            Some(available_ms) => ViewerStatus::MarkUnavailable {
                requested_ms: delta_ms,
                available_ms,
            },
            None => ViewerStatus::MarkRefused { outcome },
        },
    })
}

/// Why a Timing step selected no full step, or `None` when one was
/// selected. `delay_limited`: the step would pass the 6:00 delay limit.
#[export]
pub fn relative_nudge_refusal(
    outcome: RelativeNudgeOutcome,
    delay_limited: bool,
) -> Option<ViewerStatus> {
    match outcome {
        RelativeNudgeOutcome::Selected => None,
        RelativeNudgeOutcome::NoFullStep if delay_limited => Some(ViewerStatus::DelayLimited),
        outcome => Some(ViewerStatus::TimingUnselected { outcome }),
    }
}

/// The requested adjustment line in Status and Timing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairAdjustment {
    /// Relative timing needs two playable feeds.
    Unpaired,
    /// The earlier adjustment total is unknown.
    Unknown,
    /// A relative to B, requested and not measured.
    Requested { requested_ms: i64 },
}

/// The adjustment line for a pair (`paired`), whether its requested total
/// is still known (`valid`) and that total.
#[export]
pub fn pair_adjustment(paired: bool, valid: bool, requested_ms: i64) -> PairAdjustment {
    if !paired {
        PairAdjustment::Unpaired
    } else if !valid {
        PairAdjustment::Unknown
    } else {
        PairAdjustment::Requested { requested_ms }
    }
}
