//! The pair's transport status and the requested adjustment line.

use super::{Text, countdown_clock_text, oldest_resume_notice_text};
use crate::{
    DelayBuildCancel, DelayBuildStop, FeedSide, PairAdjustment, RelativeNudgeOutcome,
    ReplayAlignmentOutcome, SeekOutcome, SkipHoldRefusal, TimingTargetProblem,
    TransactionResumeFailure, ViewerStatus, ViewerStatusScope, ViewerTransaction,
    ViewerTransportNotice, delay_build_countdown, export,
};

fn side(side: FeedSide) -> &'static str {
    match side {
        FeedSide::A => "A",
        FeedSide::B => "B",
    }
}

fn other(side: FeedSide) -> &'static str {
    match side {
        FeedSide::A => "B",
        FeedSide::B => "A",
    }
}

/// Android's enum names, shown as they were.
fn seek_outcome(outcome: SeekOutcome) -> &'static str {
    match outcome {
        SeekOutcome::Requested => "REQUESTED",
        SeekOutcome::Clamped => "CLAMPED",
        SeekOutcome::NoChange => "NO_CHANGE",
        SeekOutcome::Unavailable => "UNAVAILABLE",
        SeekOutcome::Unsupported => "UNSUPPORTED",
        SeekOutcome::AdBlocked => "AD_BLOCKED",
        SeekOutcome::OutsideWindow => "OUTSIDE_WINDOW",
    }
}

fn nudge_outcome(outcome: RelativeNudgeOutcome) -> &'static str {
    match outcome {
        RelativeNudgeOutcome::Selected => "SELECTED",
        RelativeNudgeOutcome::NoChange => "NO_CHANGE",
        RelativeNudgeOutcome::Unavailable => "UNAVAILABLE",
        RelativeNudgeOutcome::AdBlocked => "AD_BLOCKED",
        RelativeNudgeOutcome::NoFullStep => "NO_FULL_STEP",
    }
}

fn replay_outcome(outcome: ReplayAlignmentOutcome) -> &'static str {
    match outcome {
        ReplayAlignmentOutcome::Requested => "REQUESTED",
        ReplayAlignmentOutcome::Unavailable => "UNAVAILABLE",
        ReplayAlignmentOutcome::Unsupported => "UNSUPPORTED",
        ReplayAlignmentOutcome::AdBlocked => "AD_BLOCKED",
        ReplayAlignmentOutcome::OutOfRange => "OUT_OF_RANGE",
    }
}

/// Milliseconds as seconds in Kotlin's `Double` text, as Android wrote
/// `ms / 1_000.0`: a whole number keeps one decimal place ("2.0", "-0.5"),
/// and 10^7 s or more is scientific ("1.0E7"). Past a `Double`'s precision
/// (2^53 ms) these are the exact digits, which Kotlin would round.
pub(crate) fn kotlin_seconds(ms: i64) -> String {
    let sign = if ms < 0 { "-" } else { "" };
    let magnitude = ms.unsigned_abs();
    let (whole, fraction) = (magnitude / 1_000, magnitude % 1_000);
    if whole >= 10_000_000 {
        let digits = magnitude.to_string();
        let exponent = digits.len() - 4;
        let significant = digits.trim_end_matches('0');
        let tail = &significant[1..];
        return format!(
            "{sign}{}.{}E{exponent}",
            &significant[..1],
            if tail.is_empty() { "0" } else { tail }
        );
    }
    let fraction = format!("{fraction:03}");
    let fraction = fraction.trim_end_matches('0');
    format!(
        "{sign}{whole}.{}",
        if fraction.is_empty() { "0" } else { fraction }
    )
}

/// "both paused" or "pause refused; Stop required".
fn hold(held: bool) -> &'static str {
    if held {
        "both paused"
    } else {
        "pause refused; Stop required"
    }
}

fn transaction(transaction: ViewerTransaction) -> &'static str {
    match transaction {
        ViewerTransaction::Timing => "Timing",
        ViewerTransaction::MarkedAlignment => "Marked alignment",
        ViewerTransaction::CatchUp => "Catch-up",
        ViewerTransaction::Skip => "Skip",
    }
}

fn target(transaction: ViewerTransaction) -> &'static str {
    match transaction {
        ViewerTransaction::Timing => "Timing target",
        ViewerTransaction::MarkedAlignment => "Marked target",
        ViewerTransaction::CatchUp => "Catch-up",
        ViewerTransaction::Skip => "Skip target",
    }
}

fn target_problem(problem: TimingTargetProblem) -> &'static str {
    match problem {
        TimingTargetProblem::NotHeld => "is no longer held READY outside advertisements",
        TimingTargetProblem::ClockKindChanged => "clock kind changed",
        TimingTargetProblem::ClockMoved => "clock moved after confirmation",
        TimingTargetProblem::PositionUnavailable => "position is unavailable",
        TimingTargetProblem::WindowUnavailable => "playback window is unavailable",
        TimingTargetProblem::ExpiredWhilePaused => "expired while playback was paused",
        TimingTargetProblem::ContinuationUnavailable => {
            "expired and its buffered continuation is unavailable"
        }
        TimingTargetProblem::BeyondWindow => "is beyond its playback window",
    }
}

fn resume_failure(name: ViewerTransaction, failure: TransactionResumeFailure) -> String {
    let label = transaction(name);
    match failure {
        TransactionResumeFailure::LiveWindow => {
            format!("{label} cannot resume in the current live window")
        }
        TransactionResumeFailure::Denied => format!("{label} resume denied"),
        TransactionResumeFailure::AuthorizationChanged => format!("{label} authorization changed"),
        TransactionResumeFailure::TimedOut => format!("{label} resume timed out"),
        TransactionResumeFailure::TargetSessionChanged => {
            format!("{} session changed", target(name))
        }
        TransactionResumeFailure::Target { problem } => {
            format!("{} {}", target(name), target_problem(problem))
        }
        TransactionResumeFailure::UntouchedNotHeld => {
            format!("{label} untouched feed is no longer held READY")
        }
        TransactionResumeFailure::UntouchedClockKindChanged => {
            format!("{label} untouched feed clock kind changed")
        }
        TransactionResumeFailure::UntouchedCannotContinue => {
            format!("{label} untouched feed cannot continue its buffered point")
        }
        TransactionResumeFailure::FocusDenied => format!("{label} audio focus denied"),
        TransactionResumeFailure::PlayRefused => format!("{label} playback request was refused"),
    }
}

fn delay_build_stop(reason: DelayBuildStop) -> String {
    match reason {
        DelayBuildStop::AuthorizationLost => "authorization lost".to_owned(),
        DelayBuildStop::ClockMovedBackward => "its clock moved backward".to_owned(),
        DelayBuildStop::NotResumed { side: held } => format!("{} didn't resume", side(held)),
        DelayBuildStop::PeerShort { side: peer } => {
            format!("{} didn't play on long enough", side(peer))
        }
        DelayBuildStop::HeldChanged { side: held } => format!("{} changed while held", side(held)),
        DelayBuildStop::PeerStopped { side: peer } => format!("{} stopped playing", side(peer)),
        DelayBuildStop::ClockUnavailable => "a playback clock is unavailable".to_owned(),
        DelayBuildStop::TargetLeftWindow { side: held } => {
            format!("{}'s target left its window", side(held))
        }
        DelayBuildStop::ResumeRefused { side: held } => {
            format!("{}'s resume was refused", side(held))
        }
        DelayBuildStop::HistoryRanOut { side: held } => {
            format!("{}'s recorded history ran out", side(held))
        }
    }
}

/// A skip's refusal after holding both feeds, without its ending (Android's
/// skip plan `reason`).
#[export]
pub fn skip_hold_refusal_text(refusal: SkipHoldRefusal) -> Text {
    let subject = |feed: Option<FeedSide>| feed.map_or("A feed", side);
    Text::from(match refusal {
        SkipHoldRefusal::NotReady { side } => format!("{} wasn't ready once held", subject(side)),
        SkipHoldRefusal::Changed { side } => {
            format!("{} changed while holding both feeds", subject(side))
        }
        SkipHoldRefusal::Advertisement { side } => format!(
            "{} started an advertisement while holding both feeds",
            subject(side)
        ),
        SkipHoldRefusal::CannotSkip { side } => format!("{} can no longer skip", subject(side)),
        SkipHoldRefusal::OutsideWindow { side } => {
            format!("{} is outside its window", subject(side))
        }
        SkipHoldRefusal::Live { side } => format!("{} is live", subject(side)),
        SkipHoldRefusal::AtLimit { side } => format!("{} can't move any further", subject(side)),
    })
}

const CANCELED: &str = "Building delay canceled";

fn canceled(canceled_build: bool, text: Text) -> Text {
    if canceled_build {
        Text::from(format!("{CANCELED}. ")).append(text)
    } else {
        text
    }
}

fn by_scope(scope: ViewerStatusScope, pair: &str, feed: &str) -> Text {
    Text::from(match scope {
        ViewerStatusScope::Pair => pair,
        ViewerStatusScope::Feed => feed,
    })
}

/// "both paused; timing anchor invalid" for a pair, "available feed paused"
/// for a feed, or the pause's refusal.
fn catch_up_hold(scope: ViewerStatusScope, held: bool) -> &'static str {
    match (scope, held) {
        (ViewerStatusScope::Pair, true) => "both paused; timing anchor invalid",
        (ViewerStatusScope::Pair, false) => "pause refused; Stop required; timing anchor invalid",
        (ViewerStatusScope::Feed, true) => "available feed paused",
        (ViewerStatusScope::Feed, false) => "pause refused; return to sources",
    }
}

fn pause_refused(scope: ViewerStatusScope) -> Text {
    by_scope(
        scope,
        "Pause refused; Stop required.",
        "Pause refused; return to sources.",
    )
}

/// The Status panel's playback line.
#[export]
pub fn viewer_status_text(status: ViewerStatus) -> Text {
    use ViewerStatusScope::{Feed, Pair};
    let text = |text: &str| Text::from(text);
    match status {
        ViewerStatus::NoPlayback => text("Use setup to prepare playback."),
        ViewerStatus::NoPlayableFeeds => text("No playable feeds."),
        ViewerStatus::Prepared => text("Prepared paused; press Play."),
        ViewerStatus::FeedPrepared { single: true } => text("Feed prepared paused; press Play."),
        ViewerStatus::FeedPrepared { single: false } => {
            text("One feed prepared paused; press Play.")
        }
        ViewerStatus::FeedPlaying { single: true } => text("Feed playing."),
        ViewerStatus::FeedPlaying { single: false } => {
            text("One feed playing; the other feed is unavailable.")
        }
        ViewerStatus::FeedRejoined => {
            text("Retried feed playback requested; existing feed left playing.")
        }
        ViewerStatus::WaitingToRejoin => {
            text("Waiting for the existing feed to resume before rejoining.")
        }
        ViewerStatus::WaitingToPausePlayer => {
            text("Waiting to safely pause the original provider player.")
        }
        ViewerStatus::Paused => text("Paused."),
        ViewerStatus::PauseRefused { scope } => pause_refused(scope),
        ViewerStatus::FocusLost { held: true, .. } => {
            text("Audio focus lost; explicit Play required.")
        }
        ViewerStatus::FocusLost { scope, held: false } => by_scope(
            scope,
            "Audio focus lost; pause refused; Stop required.",
            "Audio focus lost; pause refused; return to sources.",
        ),
        ViewerStatus::NotReadyForPlay { scope } => by_scope(
            scope,
            "Both players must be READY before Play.",
            "The available feed must be READY and outside an advertisement before Play.",
        ),
        ViewerStatus::PlayStaleLive { scope, held: true } => by_scope(
            scope,
            "Play refused: live point outside/unknown current window; explicit catch-up required.",
            "Play refused: live point outside/unknown current window.",
        ),
        ViewerStatus::PlayStaleLive { scope, held: false } => by_scope(
            scope,
            "Play refused: stale live point and pause refused; Stop required.",
            "Play refused: stale live point and pause refused; return to sources.",
        ),
        ViewerStatus::PlayDenied { scope } => by_scope(
            scope,
            "Audio focus or playback admission denied; pause requested for both.",
            "Audio focus or playback admission denied; available feed paused.",
        ),
        ViewerStatus::PlayRefused { scope: Pair, .. } => {
            text("Play refused; pause requested for both.")
        }
        ViewerStatus::PlayRefused {
            scope: Feed,
            held: true,
        } => text("Play refused; available feed paused."),
        ViewerStatus::PlayRefused {
            scope: Feed,
            held: false,
        } => text("Play refused and pause refused; return to sources."),
        ViewerStatus::PlayRequested => text("Play requested; no synchronization lock."),
        ViewerStatus::OldestResumed { notice } => oldest_resume_notice_text(notice),
        ViewerStatus::OldestResumeRefused { scope: Pair, .. } => {
            text("Resuming from the oldest recorded point was refused; pause requested for both.")
        }
        ViewerStatus::OldestResumeRefused {
            scope: Feed,
            held: true,
        } => text("Resuming from the oldest recorded point was refused; feed paused."),
        ViewerStatus::OldestResumeRefused {
            scope: Feed,
            held: false,
        } => text("Play refused and pause refused; return to sources."),
        ViewerStatus::TimingUnpaired => text("Relative timing requires two playable feeds."),
        ViewerStatus::MarkUnpaired => text("Marked alignment requires two playable feeds."),
        ViewerStatus::CoordinationEnded => text("Pair coordination ended."),
        ViewerStatus::Stopped {
            cleanup_failed: true,
        } => text("Stopped; cleanup reported failure."),
        ViewerStatus::Stopped {
            cleanup_failed: false,
        } => text("Stopped."),

        ViewerStatus::ShiftRefused { outcome } => {
            Text::from(format!("Shift refused: {}", seek_outcome(outcome)))
        }
        ViewerStatus::ShiftClockUnavailable => {
            text("Shift refused: stable live content clock unavailable.")
        }
        ViewerStatus::DelayLimited => text("Delay is limited to 6:00"),
        ViewerStatus::FullStepUnavailable => {
            text("Relative shift refused: selected full step no longer available.")
        }
        ViewerStatus::NoShift => text("No shift within the current window."),
        ViewerStatus::SeekRefused => text("Seek refused or changed; pause requested for both."),
        ViewerStatus::TimingHolding => {
            text("Holding both; waiting for selected target clock (8 s maximum).")
        }
        ViewerStatus::TimingBusy => {
            text("Relative shift refused: wait for the current seek check.")
        }
        ViewerStatus::TimingUnselected { outcome } => Text::from(format!(
            "Relative shift: {}; no full step selected.",
            nudge_outcome(outcome)
        )),
        ViewerStatus::TimingObserved { tolerance_ms } => Text::from(format!(
            "Selected held target observed within {tolerance_ms} ms; no frame/audio precision claim."
        )),
        ViewerStatus::SeekCheckFailed => {
            text("Seek check timed out or authorization lost; pause requested for both.")
        }
        ViewerStatus::SeekCheckTimedOut => text("Seek check timed out; pause requested for both."),

        ViewerStatus::DelayBuildNeedsPlayback => {
            text("That needs more recorded history; a delay builds only while both feeds play.")
        }
        ViewerStatus::DelayBuildRefused => {
            text("Building delay refused; pause requested for both.")
        }
        ViewerStatus::DelayBuildClockUnavailable => {
            text("Building delay refused: a playback clock is unavailable.")
        }
        ViewerStatus::DelayBuildWindowChanged { side: held } => Text::from(format!(
            "Building delay refused: {}'s window changed.",
            side(held)
        )),
        ViewerStatus::DelayBuildSeekRefused => {
            text("Building delay refused after a seek; pause requested for both.")
        }
        ViewerStatus::DelayBuilding { side: held } => Text::from(format!(
            "Building delay for {}; {} keeps playing.",
            side(held),
            other(held)
        )),
        ViewerStatus::DelayBuildCannotResume { side: held } => Text::from(format!(
            "{} can't move that far forward; the delay is still building.",
            side(held)
        )),
        ViewerStatus::DelayBuildRemaining {
            side: held,
            remaining_ms,
        } => Text::from(format!("Building delay for {}: ", side(held)))
            .append(countdown_clock_text(delay_build_countdown(remaining_ms)))
            .push(" to go."),
        ViewerStatus::DelayBuildResuming { side: held } => {
            Text::from(format!("Building delay for {}: resuming.", side(held)))
        }
        ViewerStatus::DelayBuilt { side: held } => {
            Text::from(format!("Delay built; {} resumed.", side(held)))
        }
        ViewerStatus::DelayBuildStopped { reason, held } => Text::from(format!(
            "Building delay stopped: {}; {}.",
            delay_build_stop(reason),
            self::hold(held)
        )),
        ViewerStatus::DelayBuildCanceled { cancel } => Text::from(format!(
            "{CANCELED}{}",
            match cancel {
                DelayBuildCancel::Paused => "; paused.",
                DelayBuildCancel::OffsetUnchanged => "; the offset is unchanged.",
                DelayBuildCancel::OffsetUnknown => "; the offset is unknown.",
                DelayBuildCancel::Moved => ".",
                DelayBuildCancel::CoordinationEnded => "; pair coordination ended.",
            }
        )),
        ViewerStatus::DelayBuildHistoryMoved { side: held } => Text::from(format!(
            "{}'s oldest history moved on; the delay takes a little longer.",
            side(held)
        )),

        ViewerStatus::MarkNoChange => text("No adjustment needed for the marked event."),
        ViewerStatus::MarkUnavailable {
            requested_ms,
            available_ms,
        } => Text::from(format!(
            "Marked alignment unavailable: requested {} s; combined current windows allow {} s.",
            kotlin_seconds(requested_ms).trim_start_matches('-'),
            kotlin_seconds(available_ms)
        )),
        ViewerStatus::MarkRefused { outcome } => Text::from(format!(
            "Marked alignment refused: {}.",
            seek_outcome(outcome)
        )),
        ViewerStatus::MarkRefusedAfterHold => {
            text("Marked alignment refused after holding both feeds.")
        }
        ViewerStatus::MarkTargetChanged { dispatched: true } => {
            text("Marked alignment target changed after a seek; both paused.")
        }
        ViewerStatus::MarkTargetChanged { dispatched: false } => {
            text("Marked alignment target changed before dispatch; both paused.")
        }
        ViewerStatus::MarkDispatchUncertain => {
            text("Marked alignment dispatch uncertain; both paused.")
        }
        ViewerStatus::MarkHolding => {
            text("Holding both; waiting for all marked targets (8 s maximum).")
        }
        ViewerStatus::MarkAuthorizationLost => {
            text("Marked alignment authorization lost; both paused.")
        }
        ViewerStatus::MarkTimedOut => {
            text("Marked alignment timed out or its clock moved backward; both paused.")
        }
        ViewerStatus::MarkObserved => {
            text("All marked target clocks observed held; no frame/audio precision claim.")
        }

        ViewerStatus::SkipUnmoved {
            reason,
            canceled_build,
            resumed,
        } => canceled(
            canceled_build,
            skip_hold_refusal_text(reason).push(if resumed {
                "; neither feed moved."
            } else {
                "; neither feed moved; both paused."
            }),
        ),
        ViewerStatus::SkipAuthorizationLost => text("Skip authorization lost; both paused."),
        ViewerStatus::SkipRefusedBy { side: refused } => {
            Text::from(format!("Skip refused by {}; both paused.", side(refused)))
        }
        ViewerStatus::SkipCheckFailed => {
            text("Skip check timed out or authorization lost; both paused.")
        }
        ViewerStatus::SkipCheckTimedOut => text("Skip check timed out; both paused."),
        ViewerStatus::FeedSkipRefused => text("Skip refused; the feed keeps its position."),

        ViewerStatus::ResumeFailed {
            transaction,
            failure,
            held,
        } => Text::from(format!(
            "{}; {}.",
            resume_failure(transaction, failure),
            self::hold(held)
        )),
        ViewerStatus::ResumeRequested { transaction } => Text::from(format!(
            "{} playback requested; no synchronization lock.",
            self::transaction(transaction)
        )),

        ViewerStatus::CatchUpBusy => text("Catch-up refused: wait for the current seek check."),
        ViewerStatus::CatchUpNeedsLiveFeed => text("Catch-up requires an available live feed."),
        ViewerStatus::CatchUpNotAdmitted => text("Catch-up not dispatched: authorization lost."),
        ViewerStatus::CatchUpNotDispatched {
            outcome,
            canceled_build,
        } => canceled(
            canceled_build,
            Text::from(format!(
                "Catch-up not dispatched: {}.",
                seek_outcome(outcome)
            )),
        ),
        ViewerStatus::CatchUpHoldRefused {
            scope,
            canceled_build,
        } => canceled(canceled_build, pause_refused(scope)),
        ViewerStatus::CatchUpRefused {
            scope,
            held,
            canceled_build,
        } => canceled(
            canceled_build,
            Text::from(format!("Catch-up refused; {}.", catch_up_hold(scope, held))),
        ),
        ViewerStatus::CatchUpRequested { canceled_build } => canceled(
            canceled_build,
            text("Catch-up requested; waiting for held live window (8 s maximum)."),
        ),
        ViewerStatus::CatchUpTimedOut { scope, held } => Text::from(format!(
            "Catch-up check timed out; {}.",
            catch_up_hold(scope, held)
        )),
        ViewerStatus::CatchUpAuthorizationLost { scope, held } => Text::from(format!(
            "Catch-up authorization lost; {}.",
            catch_up_hold(scope, held)
        )),
        ViewerStatus::CatchUpSettled { scope } => Text::from(format!(
            "SDK READY in current live window; {}. Explicit Play required; not exact live edge.",
            match scope {
                Pair => "both paused",
                Feed => "available feed paused",
            }
        )),
        ViewerStatus::BackToLiveCannotResume => {
            text("Back to live cannot resume; available feed paused.")
        }
        ViewerStatus::BackToLiveRequested => {
            text("Back to live playback requested; SDK live default, not exact live edge.")
        }

        ViewerStatus::ReplayFocusDenied => text("Audio focus denied; pause requested for both."),
        ViewerStatus::ReplayPlayRefused => text("Play refused; both remain paused."),
        ViewerStatus::ReplayPlayRequested => {
            text("Play requested; measured offset is not a synchronization lock.")
        }
        ViewerStatus::ReplayAlignmentRefused { outcome } => {
            Text::from(format!("Alignment refused: {}", replay_outcome(outcome)))
        }
        ViewerStatus::ReplayHoldRefused => text("Hold refused; both remain paused."),
        ViewerStatus::ReplayPartialSeekRefused => text("Partial seek refused; both remain paused."),
        ViewerStatus::ReplayHolding => {
            text("Holding both; waiting for target clocks (8 s maximum).")
        }
        ViewerStatus::ReplaySeekTimedOut => text("Seek check timed out; both remain paused."),
        ViewerStatus::ReplayObserved => {
            text("Held targets observed within 100 ms; no frame/audio precision claim.")
        }
    }
}

/// The transport controller's notice.
#[export]
pub fn viewer_transport_notice_text(notice: ViewerTransportNotice) -> Text {
    Text::from(match notice {
        ViewerTransportNotice::WaitForAdjustment => "Wait for the current adjustment to finish.",
        ViewerTransportNotice::AlreadyLive => "Already live.",
    })
}

/// The requested adjustment line.
#[export]
pub fn pair_adjustment_text(adjustment: PairAdjustment) -> Text {
    Text::from(match adjustment {
        PairAdjustment::Unpaired => "Relative timing requires two playable feeds.".to_owned(),
        PairAdjustment::Unknown => {
            "Earlier adjustment total is unknown. Fresh marks can still align the feeds.".to_owned()
        }
        PairAdjustment::Requested { requested_ms } => format!(
            "Requested A relative to B: {} s (not measured).",
            kotlin_seconds(requested_ms)
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::kotlin_seconds;

    #[test]
    fn seconds_follow_kotlin_double_text() {
        let cases = [
            (0, "0.0"),
            (2_000, "2.0"),
            (1_500, "1.5"),
            (-500, "-0.5"),
            (1, "0.001"),
            (12_345, "12.345"),
            (-120_000, "-120.0"),
            (9_999_999_999, "9999999.999"),
            (10_000_000_000, "1.0E7"),
            (12_345_678_900, "1.23456789E7"),
            (-10_000_000_001, "-1.0000000001E7"),
            (100_000_000_000, "1.0E8"),
        ];
        for (ms, text) in cases {
            assert_eq!(kotlin_seconds(ms), text, "{ms}");
        }
        assert_eq!(kotlin_seconds(i64::MIN), "-9.223372036854775808E15");
    }
}
