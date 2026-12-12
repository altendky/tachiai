//! The viewer's feed panes and pair offset controls.

use super::{Text, TextPart, feed_failure_text, feed_recovery_action_text, feed_waiting_text};
use super::{pair_adjustment_text, quality_request_text, quality_scope_text};
use super::{pair_offset_message_text, playback_clock_text, route_notice_text};
use super::{skip_amount_text, transport_position_text, viewer_feed_label, viewer_status_text};
use crate::{
    FeedPaneAction, FeedPaneActionLabel, FeedPaneAutomatic, FeedPaneLine, FeedPaneMessage,
    PairOffsetReadbackLine, PairOffsetReadbackMessage, PairOffsetToggle, PairOffsetToggleState,
    TimelineConsistency, export,
};
use crate::{FeedSide, FloatingFeedSize, PairAdjustment, QualityKind, QualityRequest};
use crate::{QualityScope, SkipAmount, TransportPosition, ViewerPanel, ViewerStatus};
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

/// The viewer's own labels, accessibility names and lines (#1376), in
/// Android's `NativePairViewer` wording. Feed labels (which already name
/// their slot, "A · …") and texts the host already rendered are host text.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewerLine {
    /// The top bar's Audio.
    Audio,
    /// The top bar's Timing.
    Timing,
    /// ⋯ More's accessibility name.
    More,
    /// The top bar's Stop.
    Stop,
    /// Stop's accessibility name.
    StopDescription,
    /// The transport's Live.
    Live,
    /// Live's state while the view is already at live (#660).
    AtLive,
    /// A skip button's amount: "1 min" or "10 s".
    SkipButton {
        delta_ms: i64,
    },
    /// A skip button's accessibility name: "Back 1 minute", "Forward 10 seconds".
    SkipDescription {
        delta_ms: i64,
    },
    /// The scrub bar before it follows a feed.
    PlaybackPosition,
    /// The scrub bar following the feed titled `title`.
    PositionIn {
        title: String,
    },
    /// An open panel's title: "Audio controls".
    PanelTitle {
        panel: ViewerPanel,
    },
    /// A panel's back button.
    BackToControls,
    /// Fit video, in a panel that keeps its own space.
    FitVideo {
        on: bool,
    },
    FitVideoDescription,
    /// Audio's overall volume: "Overall · 50%".
    Overall {
        percent: i64,
    },
    OverallDescription,
    /// Audio's mix: "Mix A ↔ B · 50% toward B (50% = equal)".
    Mix {
        balance: i64,
    },
    /// The mix bar's accessibility name, between the feeds `a` and `b`.
    MixDescription {
        a: String,
        b: String,
    },
    /// A mix nudge button's accessibility name, toward the feed `label`.
    Nudge {
        label: String,
    },
    CentreMix,
    /// A mute button: "Mute A" or "Unmute A".
    Mute {
        side: FeedSide,
        muted: bool,
    },
    /// Its accessibility name: "Mute <feed>".
    MuteDescription {
        label: String,
        muted: bool,
    },
    /// Status's audio warning.
    VolumeFailed,
    /// Timing's row for the feed `label`: "Advance <feed>".
    Advance {
        label: String,
    },
    /// A Timing step: "0.25 s".
    TimingStep {
        step_ms: i64,
    },
    /// A step's accessibility name: "Advance <feed> by 0.25 s relative to <other>".
    AdvanceStepDescription {
        label: String,
        step_ms: i64,
        other: String,
    },
    /// Mark's accessibility name for the feed `label`.
    MarkDescription {
        label: String,
    },
    /// The event marks line's accessibility name; `marks` is the line.
    EventMarksDescription {
        a: String,
        b: String,
        marks: String,
    },
    /// The requested adjustment's accessibility name; `adjustment` is the line.
    AdjustmentDescription {
        a: String,
        b: String,
        adjustment: String,
    },
    /// The pair offset toggle's accessibility name; `toggle` is its label.
    PairOffsetDescription {
        a: String,
        b: String,
        toggle: String,
    },
    /// The pair offset readback's accessibility name; `readback` is its text.
    PairOffsetReadbackDescription {
        a: String,
        b: String,
        readback: String,
    },
    /// Status's Copy.
    Copy,
    /// Copy's accessibility name.
    CopyStatus,
    /// The note under Status.
    StatusNote,
    /// Status's accessibility name; `details` is what it shows.
    StatusDescription {
        details: String,
    },
    /// The note at the top of Quality.
    QualityNote,
    SaveStreamDefault,
    ResetStreamDefault,
    /// Save's accessibility name for the feed `label`.
    SaveStreamDefaultDescription {
        label: String,
        media: QualityKind,
    },
    /// Reset's accessibility name for the feed `label`.
    ResetStreamDefaultDescription {
        label: String,
        media: QualityKind,
    },
    /// A quality field's choice, for accessibility: the feed, the kind, which
    /// request applies and the request, each "unavailable" when unknown.
    QualityChooseDescription {
        label: String,
        media: QualityKind,
        scope: Option<QualityScope>,
        requested: Option<QualityRequest>,
    },
    /// A quality field's heading in the web's drop-down form (UX-024),
    /// "A · Video".
    QualityLegend {
        side: FeedSide,
        media: QualityKind,
    },
    /// A feed pane's accessibility name; a pair's floating feed swaps on tap.
    FeedDescription {
        label: String,
        paired: bool,
    },
    /// A pane's line for accessibility: "<feed>: <text>".
    FeedLine {
        label: String,
        text: String,
    },
    /// A pane's recovery button for accessibility: "<feed> · <action>".
    FeedAction {
        label: String,
        action: String,
    },
    /// A slot's label without a source: "A · No source selected".
    NoSourceSelected {
        side: FeedSide,
    },
    /// A television's ⋯ More submenu for the floating feed's corner.
    FloatingPosition,
    /// One of its corners: "Top left".
    FloatingCorner {
        right: bool,
        bottom: bool,
    },
    /// A television's ⋯ More submenu for the floating feed's size.
    FloatingSize,
    /// One of its sizes: "Medium".
    FloatingSizeChoice {
        size: FloatingFeedSize,
    },
    /// The web's status line while saved quality defaults are read.
    QualityDefaultsReading,
    /// The web's line when saved quality defaults could not be read;
    /// `reopen` adds how to retry.
    QualityDefaultsUnreadable {
        reopen: bool,
    },
    /// The web's status line once its timing core is ready.
    TimingCoreReady,
    /// The web's line when its Back navigation could not be prepared.
    NavigationUnavailable,
    /// The feed preparation page's heading while the viewer is behind it.
    Viewer,
    /// That heading's button back to the viewer.
    ReturnToViewer,
    /// A feed's state on the preparation page, after its label (as a
    /// [`ViewerLine::FeedLine`]): ready to play.
    FeedReady,
    /// The same while it still prepares.
    FeedPreparing,
    /// ⋯ More's item for the feed preparation and provider pages.
    SetupPages,
}

fn slot(side: FeedSide) -> &'static str {
    match side {
        FeedSide::A => "A",
        FeedSide::B => "B",
    }
}

fn mute(muted: bool) -> &'static str {
    if muted { "Unmute" } else { "Mute" }
}

/// The line's English.
#[export]
pub fn viewer_text(line: ViewerLine) -> Text {
    use ViewerLine as L;
    let long = |delta_ms: i64| delta_ms.unsigned_abs() >= 60_000;
    let kind = |media: QualityKind| match media {
        QualityKind::Video => "video",
        QualityKind::Audio => "audio",
    };
    Text::from(match line {
        L::Audio => "Audio".to_owned(),
        L::Timing => "Timing".to_owned(),
        L::More => "More".to_owned(),
        L::Stop => "Stop".to_owned(),
        L::StopDescription => "Stop playback".to_owned(),
        L::Live => "Live".to_owned(),
        L::AtLive => "At live".to_owned(),
        L::SkipButton { delta_ms } => if long(delta_ms) { "1 min" } else { "10 s" }.to_owned(),
        L::SkipDescription { delta_ms } => format!(
            "{} {}",
            if delta_ms < 0 { "Back" } else { "Forward" },
            if long(delta_ms) {
                "1 minute"
            } else {
                "10 seconds"
            }
        ),
        L::PlaybackPosition => "Playback position".to_owned(),
        L::PositionIn { title } => format!("Position in {title}"),
        L::PanelTitle { panel } => format!(
            "{} controls",
            match panel {
                ViewerPanel::Audio => "Audio",
                ViewerPanel::Timing => "Timing",
                ViewerPanel::Status => "Status",
                ViewerPanel::Quality => "Quality",
            }
        ),
        L::BackToControls => "Back to playback controls".to_owned(),
        L::FitVideo { on } => format!("Fit video: {}", if on { "on" } else { "off" }),
        L::FitVideoDescription => {
            "Fit video beside visible controls; toggle without restarting playback".to_owned()
        }
        L::Overall { percent } => format!("Overall · {percent}%"),
        L::OverallDescription => "Overall mix volume".to_owned(),
        L::Mix { balance } => format!("Mix A ↔ B · {balance}% toward B (50% = equal)"),
        L::MixDescription { a, b } => format!("Mix: {a} to {b}; centre is equal"),
        L::Nudge { label } => format!("Mix one percent toward {label}; hold to repeat"),
        L::CentreMix => "Centre mix".to_owned(),
        L::Mute { side, muted } => format!("{} {}", mute(muted), slot(side)),
        L::MuteDescription { label, muted } => format!("{} {label}", mute(muted)),
        L::VolumeFailed => {
            "Volume request failed; shown mix is requested, not confirmed.".to_owned()
        }
        L::Advance { label } => format!("Advance {label}"),
        L::TimingStep { step_ms } => step(step_ms),
        L::AdvanceStepDescription {
            label,
            step_ms,
            other,
        } => format!("Advance {label} by {} relative to {other}", step(step_ms)),
        L::MarkDescription { label } => format!("Mark matching event in feed {label}"),
        L::EventMarksDescription { a, b, marks } => {
            format!("Event marks for {a} and {b}: {marks}")
        }
        L::AdjustmentDescription { a, b, adjustment } => {
            format!("{a} relative to {b}: {adjustment}")
        }
        L::PairOffsetDescription { a, b, toggle } => {
            format!("Pair offset for {a} and {b}: {toggle}")
        }
        L::PairOffsetReadbackDescription { a, b, readback } => {
            format!("Offset for {a} and {b}: {readback}")
        }
        L::Copy => "Copy".to_owned(),
        L::CopyStatus => "Copy playback status".to_owned(),
        L::StatusNote => "Requested offsets are not measured synchronization. \
            Live movement is limited to the available window."
            .to_owned(),
        L::StatusDescription { details } => format!("Playback status: {details}"),
        L::QualityNote => "Feed overrides last for this session. Save stream defaults \
            explicitly. Auto retains audio-first selection and device constraints."
            .to_owned(),
        L::SaveStreamDefault => "Save stream default".to_owned(),
        L::ResetStreamDefault => "Reset stream default".to_owned(),
        L::SaveStreamDefaultDescription { label, media } => {
            format!("Save {label} {} preference as stream default", kind(media))
        }
        L::ResetStreamDefaultDescription { label, media } => format!(
            "Reset {label} stream {} default to Auto; retain feed override",
            kind(media)
        ),
        L::QualityLegend { side, media } => format!(
            "{} · {}",
            match side {
                FeedSide::A => "A",
                FeedSide::B => "B",
            },
            match media {
                QualityKind::Video => "Video",
                QualityKind::Audio => "Audio",
            }
        ),
        L::QualityChooseDescription {
            label,
            media,
            scope,
            requested,
        } => {
            let name = match media {
                QualityKind::Video => "Video",
                QualityKind::Audio => "Audio",
            };
            let scope = scope.map_or_else(
                || "unavailable".to_owned(),
                |scope| render(quality_scope_text(scope)),
            );
            let requested = requested.map_or_else(
                || "unavailable".to_owned(),
                |value| render(quality_request_text(value)),
            );
            format!("{label} {name} quality; {scope}; requested {requested}; choose")
        }
        L::FeedDescription { label, paired } => {
            if paired {
                format!("{label} feed; tap floating feed to swap, drag to move")
            } else {
                format!("{label} feed")
            }
        }
        L::FeedLine { label, text } => format!("{label}: {text}"),
        L::FeedAction { label, action } => format!("{label} · {action}"),
        L::NoSourceSelected { side } => viewer_feed_label(slot(side).to_owned(), None),
        L::FloatingPosition => "Floating feed position".to_owned(),
        L::FloatingCorner { right, bottom } => format!(
            "{} {}",
            if bottom { "Bottom" } else { "Top" },
            if right { "right" } else { "left" }
        ),
        L::FloatingSize => "Floating feed size".to_owned(),
        L::FloatingSizeChoice { size } => match size {
            FloatingFeedSize::Small => "Small",
            FloatingFeedSize::Medium => "Medium",
            FloatingFeedSize::Large => "Large",
        }
        .to_owned(),
        L::QualityDefaultsReading => "Reading saved quality defaults…".to_owned(),
        L::QualityDefaultsUnreadable { reopen } => {
            let line = "Saved quality defaults could not be read. Nothing was replaced.";
            if reopen {
                format!("{line} Close and reopen to retry.")
            } else {
                line.to_owned()
            }
        }
        L::TimingCoreReady => "Timing core ready".to_owned(),
        L::NavigationUnavailable => {
            "Navigation could not be prepared. Reload this page to retry.".to_owned()
        }
        L::Viewer => "Viewer".to_owned(),
        L::ReturnToViewer => "Return to viewer".to_owned(),
        L::FeedReady => "Ready".to_owned(),
        L::FeedPreparing => "Preparing".to_owned(),
        L::SetupPages => "Preparation / provider pages".to_owned(),
    })
}

/// A text of literals only, as one string.
fn render(text: Text) -> String {
    text.parts
        .into_iter()
        .map(|part| match part {
            TextPart::Literal { text } => text,
            _ => String::new(),
        })
        .collect()
}

/// A Timing step in seconds with trailing zeros removed: "0.25 s", "1 s".
fn step(step_ms: i64) -> String {
    let sign = if step_ms < 0 { "−" } else { "" };
    let magnitude = step_ms.unsigned_abs();
    let fraction = format!("{:03}", magnitude % 1_000);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        format!("{sign}{} s", magnitude / 1_000)
    } else {
        format!("{sign}{}.{fraction} s", magnitude / 1_000)
    }
}

/// One feed's line in Status: its slot and host text.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerFeedText {
    pub side: FeedSide,
    pub text: String,
}

/// What the Status panel shows (#732): the audio warning and play status,
/// the requested adjustment, then each selected feed's route and quality.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerStatusDetails {
    /// The last mix request was refused, so the shown mix is not confirmed.
    pub volume_failed: bool,
    pub status: ViewerStatus,
    pub adjustment: PairAdjustment,
    /// Each selected feed's current route name, in feed order.
    pub routes: Vec<ViewerFeedText>,
    /// Each selected feed's quality lines, in feed order.
    pub quality: Vec<ViewerFeedText>,
}

/// The play status line, after the audio warning when the mix was refused.
/// Its changes show as brief notices.
#[export]
pub fn viewer_status_line_text(status: ViewerStatus, volume_failed: bool) -> Text {
    let status = viewer_status_text(status);
    if volume_failed {
        viewer_text(ViewerLine::VolumeFailed)
            .push("\n")
            .append(status)
    } else {
        status
    }
}

/// The Status panel's text, one line each: the status line, the requested
/// adjustment, "A route: …" per feed and "A quality:" with its lines.
#[export]
pub fn viewer_status_details_text(details: ViewerStatusDetails) -> Text {
    let routes = details
        .routes
        .into_iter()
        .map(|route| Text::from(format!("{} route: {}", slot(route.side), route.text)));
    let quality = details
        .quality
        .into_iter()
        .map(|quality| Text::from(format!("{} quality:\n{}", slot(quality.side), quality.text)));
    Text::join(
        [
            viewer_status_line_text(details.status, details.volume_failed),
            pair_adjustment_text(details.adjustment),
        ]
        .into_iter()
        .chain(routes)
        .chain(quality),
        "\n",
    )
}

/// The scrub bar's pending choice before it commits: "→ 1:42:10 / 3:24:00",
/// or "→ −1:35" or "→ LIVE" on a live feed.
#[export]
pub fn scrub_target_text(position: TransportPosition) -> Text {
    Text::from("→ ").append(transport_position_text(position))
}

/// A skip's brief position flash: "+10 s · 1:42:10 / 3:24:00".
#[export]
pub fn skip_flash_text(amount: SkipAmount, position: TransportPosition) -> Text {
    skip_amount_text(amount)
        .push(" · ")
        .append(transport_position_text(position))
}
