//! The viewer's transport, skip and Live notices, resume and Start over,
//! building delay, Mark and the pair offset session.

use super::{Text, TextPart};
use crate::{
    CountdownClock, EventMarkNotice, FeedSide, LiveNotice, MarkAlignment, NoticeSubject,
    OldestResumeNotice, OutsideFeeds, PairOffsetMessage, PlaybackClock, ReplayResumeNotice,
    SkipAmount, SkipRefusal, StartOverNotice, TransportPosition, export, playback_clock,
};

fn side(side: FeedSide) -> &'static str {
    match side {
        FeedSide::A => "A",
        FeedSide::B => "B",
    }
}

fn clock(clock: PlaybackClock) -> String {
    if clock.with_hours {
        format!("{}:{:02}:{:02}", clock.hours, clock.minutes, clock.seconds)
    } else {
        format!("{}:{:02}", clock.minutes, clock.seconds)
    }
}

/// A playback time; the total decides whether hours show.
fn time(ms: i64, total_ms: i64) -> String {
    clock(playback_clock(ms, total_ms))
}

/// "2:14:05 / 4:45:00"
fn position(position_ms: i64, span_ms: i64) -> String {
    format!(
        "{} / {}",
        time(position_ms, span_ms),
        time(span_ms, span_ms)
    )
}

/// `h:mm:ss`, or `m:ss` without hours.
#[export]
pub fn playback_clock_text(clock: PlaybackClock) -> Text {
    Text::from(self::clock(clock))
}

/// The position row: "2:14:05 / 4:45:00", "−1:35" behind live, or "LIVE".
#[export]
pub fn transport_position_text(position: TransportPosition) -> Text {
    Text::from(match position {
        TransportPosition::Replay {
            position_ms,
            span_ms,
        } => self::position(position_ms, span_ms),
        TransportPosition::BehindLive { behind_ms } => format!("−{}", time(behind_ms, behind_ms)),
        TransportPosition::Live => "LIVE".to_owned(),
    })
}

/// The position row for screen readers: "2:14:05 of 4:45:00", "1:35 behind
/// live" or "Live".
#[export]
pub fn transport_position_description(position: TransportPosition) -> Text {
    Text::from(match position {
        TransportPosition::Replay {
            position_ms,
            span_ms,
        } => format!(
            "{} of {}",
            time(position_ms, span_ms),
            time(span_ms, span_ms)
        ),
        TransportPosition::BehindLive { behind_ms } => {
            format!("{} behind live", time(behind_ms, behind_ms))
        }
        TransportPosition::Live => "Live".to_owned(),
    })
}

/// "+10 s", "−1 min", "+1 min 30 s".
#[export]
pub fn skip_amount_text(amount: SkipAmount) -> Text {
    let sign = if amount.backward { "−" } else { "+" };
    Text::from(match (amount.minutes, amount.seconds) {
        (0, seconds) => format!("{sign}{seconds} s"),
        (minutes, 0) => format!("{sign}{minutes} min"),
        (minutes, seconds) => format!("{sign}{minutes} min {seconds} s"),
    })
}

/// A building delay's countdown, "1:30".
#[export]
pub fn countdown_clock_text(clock: CountdownClock) -> Text {
    Text::from(format!("{}:{:02}", clock.minutes, clock.seconds))
}

/// The held feed's pane while its delay builds, "Building delay… 1:30".
#[export]
pub fn delay_build_pane_text(remaining_ms: i64) -> Text {
    Text::from("Building delay… ").append(countdown_clock_text(crate::delay_build_countdown(
        remaining_ms,
    )))
}

/// Why a skip, Live or Start over moved nothing, naming the feed of a pair
/// that prevented it.
#[export]
pub fn skip_refusal_text(refusal: SkipRefusal) -> Text {
    let named = |feed: Option<FeedSide>, named: fn(&str) -> String, unnamed: &str| {
        feed.map_or_else(|| unnamed.to_owned(), |feed| named(side(feed)))
    };
    Text::from(match refusal {
        SkipRefusal::Live { feed } => named(
            feed,
            |feed| format!("{feed} is live; neither feed moved."),
            "Already live.",
        ),
        SkipRefusal::AtEnd { feed } => named(
            feed,
            |feed| format!("{feed} is at its end; neither feed moved."),
            "At the end.",
        ),
        SkipRefusal::AtStart { feed } => named(
            feed,
            |feed| format!("{feed} is at its start; neither feed moved."),
            "At the start.",
        ),
        SkipRefusal::Advertisement { feed } => named(
            feed,
            |feed| format!("Skipping waits for {feed}'s advertisement; neither feed moved."),
            "Skipping waits for the advertisement to finish.",
        ),
        SkipRefusal::CannotSkip { feed } => named(
            feed,
            |feed| format!("{feed} can't skip, so neither feed moved."),
            "This feed can't skip.",
        ),
        // A feed outside its window (#660): name it and what brings it back.
        SkipRefusal::OutsideWindow {
            feed,
            back_to_live: true,
        } => named(
            feed,
            |feed| format!("{feed} is outside its window; use Back to live {feed} in ⋯ More."),
            "The feed is outside its window; use Back to live in ⋯ More.",
        ),
        SkipRefusal::OutsideWindow {
            feed,
            back_to_live: false,
        } => named(
            feed,
            |feed| {
                format!("{feed} is outside its window; neither feed moved. Live brings it back.")
            },
            "The feed is outside its window. Live brings it back.",
        ),
        SkipRefusal::Unavailable { feed } => named(
            feed,
            |feed| format!("Skipping waits for {feed}; neither feed moved."),
            "Skipping is unavailable right now.",
        ),
    })
}

/// Live's notice when it brought a feed back from outside its window.
#[export]
pub fn live_notice_text(notice: LiveNotice) -> Text {
    let subject = |outside: OutsideFeeds| match outside {
        OutsideFeeds::Unnamed => "A feed was outside its window".to_owned(),
        OutsideFeeds::Side { side: outside } => format!("{} was outside its window", side(outside)),
        OutsideFeeds::Both => "Both feeds were outside their windows".to_owned(),
    };
    Text::from(match notice {
        LiveNotice::EachReturned { outside } => format!(
            "{}, so each feed returned to live; the offset was not kept.",
            subject(outside)
        ),
        LiveNotice::MovedTogether { outside } => format!(
            "{}; both feeds moved forward to live together, keeping the offset.",
            subject(outside)
        ),
        LiveNotice::FeedReturned => {
            "The feed was outside its window; it returned to live.".to_owned()
        }
    })
}

/// A paused feed that passed the oldest recorded point resumed there.
#[export]
pub fn oldest_resume_notice_text(notice: OldestResumeNotice) -> Text {
    let subject = match notice.subject {
        NoticeSubject::TheFeed => "The feed",
        NoticeSubject::BothFeeds => "Both feeds",
        NoticeSubject::Side { side: subject } => side(subject),
    };
    let offset = if notice.offset_not_kept {
        "; the offset was not kept"
    } else {
        ""
    };
    Text::from(format!(
        "{subject} passed the oldest recorded point while paused, so playback resumed there{offset}."
    ))
}

/// "Resumed at 2:14:05. Start over is in ⋯ More." or, in a pair, "Resumed A
/// at 2:14:05, B at 2:14:17. Start over is in ⋯ More."
#[export]
pub fn replay_resume_notice_text(notice: ReplayResumeNotice) -> Text {
    let at = |position_ms, duration_ms| format!("at {}", time(position_ms, duration_ms));
    let resumed = if notice.named {
        notice
            .feeds
            .iter()
            .map(|feed| {
                format!(
                    "{} {}",
                    side(feed.side),
                    at(feed.position_ms, feed.duration_ms)
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        notice
            .feeds
            .first()
            .map(|feed| at(feed.position_ms, feed.duration_ms))
            .unwrap_or_default()
    };
    Text::from(format!("Resumed {resumed}. Start over is in ⋯ More."))
}

/// "Started over · 0:00 / 3:24:00", or why nothing moved.
#[export]
pub fn start_over_notice_text(notice: StartOverNotice) -> Text {
    match notice {
        StartOverNotice::StartedOver {
            position_ms,
            duration_ms,
        } => Text::from(format!(
            "Started over · {}",
            position(position_ms, duration_ms)
        )),
        StartOverNotice::Refused { refusal } => skip_refusal_text(refusal),
    }
}

/// The second mark's alignment message.
fn alignment_text(alignment: MarkAlignment) -> &'static str {
    match alignment {
        MarkAlignment::Unavailable => "The marked estimate is unavailable or too large to align.",
        MarkAlignment::NotNeeded => "No adjustment needed for these marks.",
        MarkAlignment::AdBlocked => {
            "Alignment refused during an advertisement. Mark again after it finishes."
        }
        MarkAlignment::WindowUnavailable => {
            "Full alignment is unavailable in the current playback window."
        }
        MarkAlignment::Requested => "Alignment requested from the marked event.",
        MarkAlignment::Applied => "Alignment applied. Marks cleared; mark another matching event.",
        MarkAlignment::NotNeededCleared => {
            "No adjustment needed for these marks. Marks cleared; mark another matching event."
        }
    }
}

/// The Timing panel's line under the Mark buttons: how to mark, the marked
/// estimate of which feed is ahead and the Advance row that closes the gap.
/// The estimate's seconds are rounded half up to tenths and written with the
/// locale's decimal separator.
#[export]
pub fn event_mark_notice_text(notice: EventMarkNotice) -> Text {
    match notice {
        EventMarkNotice::Updating => Text::from("Updating marked estimate after adjustment…"),
        EventMarkNotice::Estimate {
            alignment,
            offset_ms,
        } => {
            let tenths = i64::try_from(offset_ms.unsigned_abs().saturating_add(50) / 100)
                .unwrap_or(i64::MAX);
            let seconds = TextPart::Tenths { tenths };
            let result = match offset_ms.signum() {
                1 => Text::from("A is about ")
                    .hole(seconds)
                    .push(" s ahead of B. Advance B to close the gap."),
                -1 => Text::from("B is about ")
                    .hole(seconds)
                    .push(" s ahead of A. Advance A to close the gap."),
                _ => Text::from("About ").hole(seconds).push(" s apart."),
            };
            let message = alignment.map_or(Text::default(), |alignment| {
                Text::from(alignment_text(alignment)).push(" ")
            });
            message
                .push("Marked estimate: ")
                .append(result)
                .push(" Press a Marked button to clear both marks.")
        }
        EventMarkNotice::Waiting { alignment } => Text::from(alignment.map_or(
            "Waiting for both playback positions to update the marked estimate.",
            alignment_text,
        )),
        EventMarkNotice::Marked { side: FeedSide::A } => {
            Text::from("A marked. Mark B at the same event to align automatically.")
        }
        EventMarkNotice::Marked { side: FeedSide::B } => {
            Text::from("B marked. Mark A at the same event to align automatically.")
        }
        EventMarkNotice::Prompt { alignment } => Text::from(alignment.map_or(
            "Press Mark in each row when you see or hear the same event. The second mark aligns the feeds.",
            alignment_text,
        )),
    }
}

/// The pair offset session's status line. `None` for a
/// [`PairOffsetMessage::HostReason`]: the host words its own reason.
#[export]
pub fn pair_offset_message_text(message: PairOffsetMessage) -> Option<Text> {
    use PairOffsetMessage as M;
    Some(Text::from(match message {
        M::BaselineChanged => "Offset baseline changed; saved preference retained.",
        M::BaselineUnavailable => "Offset baseline is unavailable; saved preference retained.",
        M::AdjustmentCanceled => "Offset adjustment canceled; saved preference retained.",
        M::RestoreDeferred => "The saved offset will be restored once both feeds play.",
        M::OutOfRange => "Offset exceeds the supported range.",
        M::MarkedOutOfRange => "Marked timestamp adjustment exceeds the supported range.",
        M::WaitForAdjustment => {
            "Wait for the current playback adjustment; its result is unconfirmed."
        }
        M::WaitForSave => "Wait for the pair offset to finish saving.",
        M::KeptAtResumedPositions => {
            "Saved offset kept at the resumed positions; alignment remains an estimate."
        }
        M::NothingToToggle => "Adjust timing or mark an event before saving an offset.",
        M::ReversalUnavailable => "Offset baseline is unknown; automatic reversal is unavailable.",
        M::NotConfirmed => "Offset change could not be confirmed; saved preference retained.",
        M::UnavailableInWindow => {
            "Offset adjustment is unavailable in the current playback window."
        }
        M::ChangedOutside => "Playback changed outside the saved offset; its baseline is unknown.",
        M::RecoveryRestored => {
            "Alignment restored after a feed moved on its own; it remains an estimate."
        }
        M::MarkedReapplied => {
            "Saved marked timestamps reapplied; relative offset baseline remains unknown."
        }
        M::EstimateReapplied => {
            "Previous offset reapplied as an estimate; relative offset baseline remains unknown."
        }
        M::MarkedApplied => "Saved marked timestamps applied; alignment remains an estimate.",
        M::SavedRequested => {
            "Saved offset requested for this session; alignment remains an estimate."
        }
        M::SavingMarked => "Saving marked timestamps; relative offset baseline remains unknown.",
        M::NotRemembered => {
            "Timing changed, but its unknown baseline cannot be remembered as an offset."
        }
        M::Saving => "Saving pair offset…",
        M::SavedMarkAgain => {
            "Pair offset saved. Mark again to save a timestamp mapping for this timing."
        }
        M::Saved => "Pair offset saved.",
        M::NotSaved => "Offset kept for this session; it could not be saved.",
        M::ReturnedToLive => "Returned to live; reopen this pair to reapply its saved offset.",
        M::RestoreAfterRecovery => "Waiting to restore the previous offset after feed recovery.",
        M::ResumedFromOldest => {
            "A feed resumed from its oldest recorded point; reopen this pair to reapply its saved offset."
        }
        M::HostReason { .. } => return None,
    }))
}
