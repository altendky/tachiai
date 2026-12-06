//! The viewer's feed panes and pair offset controls.

use super::{Text, feed_failure_text, feed_recovery_action_text, feed_waiting_text};
use super::{pair_offset_message_text, playback_clock_text, route_notice_text};
use crate::{
    FeedPaneAction, FeedPaneActionLabel, FeedPaneAutomatic, FeedPaneLine, FeedPaneMessage,
    PairOffsetReadbackLine, PairOffsetReadbackMessage, PairOffsetToggle, PairOffsetToggleState,
    TimelineConsistency, export,
};
use crate::{ViewerNotice, ViewerNoticeLine};

/// A feed pane's text. `title` is a waiting channel's program title and
/// `account` the host's own account message, each when the message names it.
#[export]
pub fn feed_pane_text(message: FeedPaneMessage, title: String, account: String) -> Text {
    let line = match message.line {
        FeedPaneLine::Route { notice } => route_notice_text(notice),
        FeedPaneLine::AccountChecking => Text::from("Checking account connection…"),
        FeedPaneLine::AccountRenewing => Text::from("Renewing the remembered ABEMA account…"),
        FeedPaneLine::Waiting { message } => feed_waiting_text(message, title),
        FeedPaneLine::Retrying => Text::from("Retrying this feed…"),
        FeedPaneLine::RetryingAutomatically { attempt, attempts } => Text::from(format!(
            "Retrying automatically (attempt {attempt} of {attempts})…"
        )),
        FeedPaneLine::Failure { message } => feed_failure_text(message),
        FeedPaneLine::AccountFailure => Text::from(account),
        FeedPaneLine::Resuming { clock } => Text::from("Resuming at ")
            .append(playback_clock_text(clock))
            .push("…"),
        FeedPaneLine::Preparing => Text::from("Preparing this feed…"),
    };
    match message.automatic {
        Some(FeedPaneAutomatic::Shortly) => line.push("\nRetrying automatically shortly…"),
        Some(FeedPaneAutomatic::Stopped) => {
            line.push("\nAutomatic recovery stopped after repeated failures. Retry when ready.")
        }
        None => line,
    }
}

/// A feed pane's button label.
#[export]
pub fn feed_pane_action_text(action: FeedPaneAction) -> Text {
    match action.label {
        FeedPaneActionLabel::Recovery { action } => feed_recovery_action_text(action),
        FeedPaneActionLabel::Retrying => Text::from("Retrying…"),
    }
}

/// The pair offset toggle's label.
#[export]
pub fn pair_offset_toggle_text(toggle: PairOffsetToggle) -> Text {
    Text::from(match toggle {
        PairOffsetToggle::On => "Offset: On",
        PairOffsetToggle::Off => "Offset: Off",
        PairOffsetToggle::Apply => "Apply offset",
    })
}

/// The pair offset toggle's state, for accessibility.
#[export]
pub fn pair_offset_toggle_state_text(state: PairOffsetToggleState) -> Text {
    Text::from(match state {
        PairOffsetToggleState::Applied => "Offset applied",
        PairOffsetToggleState::Unknown => "Current offset unknown",
        PairOffsetToggleState::Off => "Offset off",
        PairOffsetToggleState::NotApplied => "Offset not applied",
    })
}

/// The pair offset readback, one line each. `host` is the host's own line
/// (a [`PairOffsetReadbackMessage::Host`] or a session's host reason); a blank
/// one is left out.
#[export]
pub fn pair_offset_readback_text(lines: Vec<PairOffsetReadbackLine>, host: String) -> Text {
    let lines = lines.into_iter().filter_map(|line| {
        Some(match line {
            PairOffsetReadbackLine::OffsetValue { offset_ms } => {
                Text::from(format!("Offset value: {}.", advance(offset_ms)))
            }
            PairOffsetReadbackLine::NoOffsetValue => Text::from("No offset value to apply."),
            PairOffsetReadbackLine::AppliedUnknown => Text::from("Current offset is unknown."),
            PairOffsetReadbackLine::NoneApplied => Text::from("No offset applied."),
            PairOffsetReadbackLine::Applied { offset_ms } => {
                Text::from(format!("Applied offset: {}.", advance(offset_ms)))
            }
            PairOffsetReadbackLine::Retained => Text::from("Offset value is retained."),
            PairOffsetReadbackLine::Timeline { consistency } => Text::from(match consistency {
                TimelineConsistency::Consistent => {
                    "Marked timestamps saved. Timelines appear consistent; alignment remains an estimate."
                }
                TimelineConsistency::Changed => {
                    "Marked timestamps saved. A timeline changed; timestamp restore is unavailable. The seconds offset remains an estimate."
                }
                TimelineConsistency::Unknown => {
                    "Marked timestamps saved. Timeline continuity is unverified. The seconds offset remains a fallback estimate."
                }
            }),
            PairOffsetReadbackLine::Updating => Text::from("Updating offset…"),
            PairOffsetReadbackLine::Unavailable => {
                Text::from("Offset changes are unavailable right now.")
            }
            PairOffsetReadbackLine::Message { message } => return message_text(message, &host),
        })
    });
    Text::join(lines, "\n")
}

fn message_text(message: PairOffsetReadbackMessage, host: &str) -> Option<Text> {
    let host = || (!host.trim().is_empty()).then(|| Text::from(host));
    match message {
        PairOffsetReadbackMessage::Loading => Some(Text::from("Loading pair offset…")),
        PairOffsetReadbackMessage::ReadFailed => Some(Text::from(
            "Pair offset could not be read; saved data was not replaced.",
        )),
        PairOffsetReadbackMessage::WaitingForFeeds => Some(Text::from("Waiting for both feeds.")),
        // A session's host reason is the host's line too.
        PairOffsetReadbackMessage::Session { message } => {
            pair_offset_message_text(message).or_else(host)
        }
        PairOffsetReadbackMessage::Host => host(),
    }
}

/// "advance A by 2.5 s relative to B": the offset in seconds with its
/// trailing zeros removed and a full stop, as Android wrote it.
fn advance(offset_ms: i64) -> String {
    if offset_ms == 0 {
        return "no relative advance".to_owned();
    }
    let magnitude = offset_ms.unsigned_abs();
    let whole = magnitude / 1_000;
    let fraction = format!("{:03}", magnitude % 1_000);
    let fraction = fraction.trim_end_matches('0');
    let seconds = if fraction.is_empty() {
        whole.to_string()
    } else {
        format!("{whole}.{fraction}")
    };
    if offset_ms > 0 {
        format!("advance A by {seconds} s relative to B")
    } else {
        format!("advance B by {seconds} s relative to A")
    }
}

/// A brief status notice: its lines, one per row.
#[export]
pub fn viewer_notice_text(notice: ViewerNotice) -> Text {
    Text::join(notice.lines.iter().map(viewer_notice_line_text), "\n")
}

pub(crate) fn viewer_notice_line_text(line: &ViewerNoticeLine) -> Text {
    match line {
        ViewerNoticeLine::Host { text } => Text::from(text.as_str()),
        ViewerNoticeLine::FeedReady { name } => Text::from(format!("{name} ready")),
        ViewerNoticeLine::FeedUnavailable { name } => Text::from(format!("{name} unavailable")),
    }
}
