//! A feed's quality: tracks and requests, the Quality panel and Status.

use super::Text;
use crate::{
    QualityBandwidth, QualityChoice, QualityChoiceKind, QualityControl, QualityDetails,
    QualityField, QualityKind, QualityMessage, QualityOutcome, QualityRequest, QualityScope,
    QualityTrack, export,
};

fn known(value: Option<i64>) -> String {
    value.map_or_else(|| "?".to_owned(), |value| value.to_string())
}

fn track(track: &QualityTrack) -> String {
    let rate = known(track.bitrate_bps.map(|bps| bps / 1000));
    let codec = track.codec.name();
    match track.kind {
        QualityKind::Video => format!(
            "{}×{} {codec} {rate} kb/s",
            known(track.width),
            known(track.height)
        ),
        QualityKind::Audio => format!(
            "{codec} {rate} kb/s {} ch {} Hz",
            known(track.channel_count),
            known(track.sample_rate_hz)
        ),
    }
}

fn request(value: &QualityRequest) -> String {
    value
        .track
        .as_ref()
        .map_or_else(|| "Auto".to_owned(), track)
}

fn title(kind: QualityKind) -> &'static str {
    match kind {
        QualityKind::Video => "Video",
        QualityKind::Audio => "Audio",
    }
}

fn upper(kind: QualityKind) -> &'static str {
    match kind {
        QualityKind::Video => "VIDEO",
        QualityKind::Audio => "AUDIO",
    }
}

fn explanation(control: &QualityControl) -> &'static str {
    match control.outcome {
        QualityOutcome::Auto => "Auto selection",
        QualityOutcome::Pending => "Waiting for supported tracks; Auto until available",
        QualityOutcome::Requested => {
            "Manual selection requested; actual format is reported separately"
        }
        QualityOutcome::Unavailable => {
            "Requested quality unavailable or ambiguous; Auto until available"
        }
    }
}

fn capability(control: &QualityControl) -> &'static str {
    if control.options.len() <= 1 {
        "No separate quality alternatives exposed; bundled tracks may be coupled"
    } else {
        "Supported alternatives in the current content group; independent audio/video changes are not guaranteed"
    }
}

/// A track: `1920×1080 AVC 6000 kb/s` or `AAC 128 kb/s 2 ch 48000 Hz`, with
/// `?` for what the player does not state.
#[export]
pub fn quality_track_text(value: QualityTrack) -> Text {
    Text::from(track(&value))
}

/// Which request applies: `Stream default` or `Feed override (this session)`.
#[export]
pub fn quality_scope_text(scope: QualityScope) -> Text {
    Text::from(scope_name(scope))
}

fn scope_name(scope: QualityScope) -> &'static str {
    match scope {
        QualityScope::StreamDefault => "Stream default",
        QualityScope::FeedOverride => "Feed override (this session)",
    }
}

/// A request: `Auto` or its track.
#[export]
pub fn quality_request_text(value: QualityRequest) -> Text {
    Text::from(request(&value))
}

/// A feed's quality choices, one line each.
#[export]
pub fn quality_choices_text(choices: Vec<QualityChoice>) -> Vec<Text> {
    choices
        .into_iter()
        .map(|choice| {
            Text::from(match choice.choice {
                QualityChoiceKind::StreamDefault { request: value } => {
                    format!("Use stream default ({})", request(&value))
                }
                QualityChoiceKind::Auto => "Auto for this feed".to_owned(),
                QualityChoiceKind::Track { track: value } => track(&value),
            })
        })
        .collect()
}

/// A quality field's button: `Video · Auto · choose`.
#[export]
pub fn quality_field_choose_text(field: QualityField) -> Text {
    let requested = field.readback.as_ref().map_or_else(
        || "unavailable".to_owned(),
        |readback| request(&readback.effective),
    );
    Text::from(format!("{} · {requested} · choose", title(field.kind)))
}

/// A quality field's readback: which request applies and the format played.
#[export]
pub fn quality_field_readback_text(field: QualityField) -> Text {
    let (scope, requested) = field.readback.as_ref().map_or_else(
        || ("Unavailable", "unavailable".to_owned()),
        |readback| (scope_name(readback.scope), request(&readback.effective)),
    );
    let actual = field
        .actual
        .as_ref()
        .map_or_else(|| "unavailable".to_owned(), track);
    Text::from(format!(
        "{scope} · requested: {requested}\nActual {}: {actual}",
        title(field.kind)
    ))
}

/// A quality field's explanation, the alternatives' capability and the
/// panel's message.
#[export]
pub fn quality_field_capability_text(field: QualityField) -> Text {
    let mut text = match &field.control {
        Some(control) => {
            let mut line = format!("{}. {}.", explanation(control), capability(control));
            if control.omitted > 0 {
                line.push_str(&format!(" {} additional options omitted.", control.omitted));
            }
            line
        }
        None => "Waiting for this feed's supported tracks; no quality change confirmed.".to_owned(),
    };
    if let Some(message) = field.message {
        text.push('\n');
        text.push_str(&message_line(message));
    }
    Text::from(text)
}

const REFUSED: &str = "Quality request refused; actual playback is shown separately.";

fn message_line(message: QualityMessage) -> String {
    let stream = |kind: QualityKind, done: &str, refused: bool| {
        let kind = title(kind).to_lowercase();
        let line = format!("Stream {kind} default {done}. Feed overrides stay in this session.");
        if refused {
            format!("{line}\n{REFUSED}")
        } else {
            line
        }
    };
    match message {
        QualityMessage::Saving => "Saving stream quality…".to_owned(),
        QualityMessage::Saved { media, refused } => stream(media, "saved", refused),
        QualityMessage::Reset { media, refused } => stream(media, "reset to Auto", refused),
        QualityMessage::SaveFailed => {
            "Stream quality could not be saved. Saved preferences were not replaced.".to_owned()
        }
        QualityMessage::Refused => REFUSED.to_owned(),
    }
}

/// The Quality panel's message.
#[export]
pub fn quality_message_text(message: QualityMessage) -> Text {
    Text::from(message_line(message))
}

/// Status's quality lines for a feed (Android's `NativeQualitySnapshot.details`).
#[export]
pub fn quality_details_text(details: QualityDetails) -> Text {
    let format = |value: &Option<QualityTrack>| {
        value
            .as_ref()
            .map_or_else(|| "unavailable".to_owned(), track)
    };
    let mut text = format!(
        "Video: {}; audio: {}\n",
        format(&details.video),
        format(&details.audio)
    );
    text.push_str(&match details.bandwidth {
        QualityBandwidth::Unavailable => "Bandwidth estimate: unavailable.".to_owned(),
        QualityBandwidth::Estimate { estimate_bps } => {
            format!("Bandwidth estimate: {} kb/s.", estimate_bps / 1000)
        }
        QualityBandwidth::Initial { estimate_bps } => {
            format!(
                "Bandwidth estimate: {} kb/s (initial/reset).",
                estimate_bps / 1000
            )
        }
        QualityBandwidth::Sampled {
            estimate_bps,
            sample,
        } => format!(
            "Bandwidth estimate: {} kb/s (samples observed).\nLast sample: {} bytes in {} ms.",
            estimate_bps / 1000,
            sample.bytes,
            sample.elapsed_ms
        ),
    });
    let tracks: Vec<String> = details
        .available
        .iter()
        .map(|option| {
            format!(
                "{}: {}{}{}",
                upper(option.track.kind),
                track(&option.track),
                if option.supported {
                    ""
                } else {
                    " [unsupported]"
                },
                if option.selected {
                    " [eligible/selected]"
                } else {
                    ""
                }
            )
        })
        .collect();
    text.push_str("\nAvailable tracks: ");
    text.push_str(&tracks.join("; "));
    if details.omitted > 0 {
        text.push_str(&format!(" (+{} omitted)", details.omitted));
    }
    for control in &details.controls {
        text.push_str(&format!(
            "\n{} requested: {}. {}. {}.",
            upper(control.kind),
            request(&control.requested),
            explanation(control),
            capability(control)
        ));
    }
    Text::from(text)
}

const SDK_DEFAULT_COUPLED: &str =
    "No separate quality alternatives exposed; bundled tracks may be coupled.";

fn sdk_default_explanation(requested: &QualityRequest) -> &'static str {
    if requested.track.is_some() {
        "Manual preference unavailable; default player selection"
    } else {
        "Default player selection; manual preferences unavailable"
    }
}

/// A quality field's explanation for a player that keeps its default
/// selection (a provider's player that admits no manual quality; only the
/// web has one), then the panel's message.
#[export]
pub fn quality_sdk_default_text(
    requested: QualityRequest,
    message: Option<QualityMessage>,
) -> Text {
    let mut text = format!(
        "{}. {SDK_DEFAULT_COUPLED}",
        sdk_default_explanation(&requested)
    );
    if let Some(message) = message {
        text.push('\n');
        text.push_str(&message_line(message));
    }
    Text::from(text)
}

/// Status's quality line for a player that keeps its default selection:
/// "VIDEO requested: Auto. Default player selection; …".
#[export]
pub fn quality_sdk_default_details_text(kind: QualityKind, requested: QualityRequest) -> Text {
    Text::from(format!("{} requested: ", title(kind).to_uppercase()))
        .append(quality_request_text(requested.clone()))
        .push(&format!(
            ". {}. {SDK_DEFAULT_COUPLED}",
            sdk_default_explanation(&requested)
        ))
}
