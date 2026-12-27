//! A feed's quality: which requests are valid, what a request resolves to
//! among the player's tracks, whether the stream default or this session's
//! feed override applies, and what the Quality panel and Status show.
//!
//! Ported from Android (`NativeQualityPreference.kt`, `NativePlayerQuality.kt`,
//! `ViewerQualityState.kt`, `NativePairViewer`). Players, their track
//! groups and limits, and the saved defaults stay with the host.

use crate::export;

/// The most quality alternatives a control offers, and the most tracks
/// Status lists for one feed.
pub(crate) const QUALITY_OPTIONS_MAX: usize = 24;

#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QualityKind {
    Video,
    Audio,
}

/// A track's codec; `Other` is any the player reports that Tachiai does not
/// name. Only numeric properties and these closed names leave a player.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QualityCodec {
    Avc,
    Hevc,
    Av1,
    Vp8,
    Vp9,
    Aac,
    Opus,
    Vorbis,
    Ac3,
    Eac3,
    Mp3,
    Other,
}

impl QualityCodec {
    pub(crate) fn name(self) -> &'static str {
        match self {
            QualityCodec::Avc => "AVC",
            QualityCodec::Hevc => "HEVC",
            QualityCodec::Av1 => "AV1",
            QualityCodec::Vp8 => "VP8",
            QualityCodec::Vp9 => "VP9",
            QualityCodec::Aac => "AAC",
            QualityCodec::Opus => "OPUS",
            QualityCodec::Vorbis => "VORBIS",
            QualityCodec::Ac3 => "AC3",
            QualityCodec::Eac3 => "EAC3",
            QualityCodec::Mp3 => "MP3",
            QualityCodec::Other => "OTHER",
        }
    }

    fn video(self) -> bool {
        matches!(
            self,
            QualityCodec::Avc
                | QualityCodec::Hevc
                | QualityCodec::Av1
                | QualityCodec::Vp8
                | QualityCodec::Vp9
        )
    }

    fn audio(self) -> bool {
        matches!(
            self,
            QualityCodec::Aac
                | QualityCodec::Opus
                | QualityCodec::Vorbis
                | QualityCodec::Ac3
                | QualityCodec::Eac3
                | QualityCodec::Mp3
        )
    }
}

/// A track as a player describes it: its kind, codec and bounded numeric
/// properties. Video has a size; audio its channels and sample rate.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct QualityTrack {
    pub kind: QualityKind,
    pub codec: QualityCodec,
    pub bitrate_bps: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub channel_count: Option<i64>,
    pub sample_rate_hz: Option<i64>,
}

/// A quality request: Auto (no track) or a track.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct QualityRequest {
    pub track: Option<QualityTrack>,
}

fn within(value: Option<i64>, max: i64) -> bool {
    value.is_some_and(|value| (1..=max).contains(&value))
}

/// Whether a request can be made for `kind` (Android's `NativeQualityRequest`):
/// Auto, or a track of that kind with a named codec of that kind, a bitrate
/// of 1 b/s to 1 Gb/s if stated, a video size of 1 to 16384 on each side and
/// no audio properties, or 1 to 64 channels at 1 Hz to 768 kHz and no size.
#[export]
pub fn quality_request_valid(kind: QualityKind, request: QualityRequest) -> bool {
    let Some(track) = request.track else {
        return true;
    };
    if track.kind != kind
        || track
            .bitrate_bps
            .is_some_and(|bps| !(1..=1_000_000_000).contains(&bps))
    {
        return false;
    }
    match kind {
        QualityKind::Video => {
            track.codec.video()
                && within(track.width, 16_384)
                && within(track.height, 16_384)
                && track.channel_count.is_none()
                && track.sample_rate_hz.is_none()
        }
        QualityKind::Audio => {
            track.codec.audio()
                && within(track.channel_count, 64)
                && within(track.sample_rate_hz, 768_000)
                && track.width.is_none()
                && track.height.is_none()
        }
    }
}

/// What a request came to.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QualityOutcome {
    /// Auto selection.
    Auto,
    /// The player has no tracks yet; Auto until it has.
    Pending,
    /// The requested track is selected; the format actually played is
    /// reported separately.
    Requested,
    /// The requested track is not among the alternatives, or more than one
    /// match it; Auto until it is.
    Unavailable,
}

/// One kind's control: the request, its outcome and the alternatives
/// offered, of which `omitted` more were not.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct QualityControl {
    pub kind: QualityKind,
    pub requested: QualityRequest,
    pub outcome: QualityOutcome,
    pub options: Vec<QualityTrack>,
    pub omitted: i32,
}

/// One track the player could select for a kind: one of the currently
/// selected content group's supported tracks within the device's limits.
/// Other groups can be languages, roles or camera angles, which are not a
/// quality ladder. `selectable` is false when the host cannot select it now
/// (the web's audio-first choice keeps only variants with the chosen audio).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct QualityCandidate {
    pub track: QualityTrack,
    pub selectable: bool,
}

/// What the host knows of one kind's tracks.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualityResolveInput {
    pub kind: QualityKind,
    pub request: QualityRequest,
    /// The player has reported tracks of any kind.
    pub tracks_known: bool,
    /// The candidates in the player's order; none without a single selected
    /// group of this kind.
    pub candidates: Vec<QualityCandidate>,
}

/// A request resolved: its control, and the candidate (by index) the host
/// selects, when it was requested.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualityResolution {
    pub control: QualityControl,
    pub chosen: Option<i32>,
}

/// Resolves a request among the player's candidates, as Android's
/// `resolveNativeQuality`. Candidates that are not valid requests of the kind
/// are left out. Tracks that are numerically identical cannot be told apart,
/// so they are neither offered nor chosen. The first 24 alternatives are
/// offered.
#[export]
pub fn quality_resolve(input: QualityResolveInput) -> QualityResolution {
    let kind = input.kind;
    let choices: Vec<(usize, &QualityCandidate)> = input
        .candidates
        .iter()
        .enumerate()
        .filter(|(_, candidate)| {
            quality_request_valid(
                kind,
                QualityRequest {
                    track: Some(candidate.track.clone()),
                },
            )
        })
        .collect();
    let alone = |track: &QualityTrack| {
        choices
            .iter()
            .filter(|(_, other)| other.track == *track)
            .count()
            == 1
    };
    let matched = input.request.track.as_ref().and_then(|request| {
        choices
            .iter()
            .find(|(_, candidate)| candidate.track == *request && alone(request))
            .filter(|(_, candidate)| candidate.selectable)
            .map(|(index, _)| *index)
    });
    let outcome = if input.request.track.is_none() {
        QualityOutcome::Auto
    } else if !input.tracks_known {
        QualityOutcome::Pending
    } else if matched.is_none() {
        QualityOutcome::Unavailable
    } else {
        QualityOutcome::Requested
    };
    let options: Vec<QualityTrack> = choices
        .iter()
        .filter(|(_, candidate)| alone(&candidate.track))
        .map(|(_, candidate)| candidate.track.clone())
        .collect();
    let omitted = options.len().saturating_sub(QUALITY_OPTIONS_MAX) as i32;
    QualityResolution {
        control: QualityControl {
            kind,
            requested: input.request,
            outcome,
            options: options.into_iter().take(QUALITY_OPTIONS_MAX).collect(),
            omitted,
        },
        chosen: if outcome == QualityOutcome::Requested {
            matched.map(|index| index as i32)
        } else {
            None
        },
    }
}

/// Whether a video is no larger than the display, in pixels: only the
/// qualities that are can be chosen. `turns`: the display may also be turned.
/// A size that is not known (zero or less) is no larger.
#[export]
pub fn quality_fits_display(
    width: i64,
    height: i64,
    display_width: i64,
    display_height: i64,
    turns: bool,
) -> bool {
    (width <= display_width && height <= display_height)
        || (turns && width <= display_height && height <= display_width)
}

/// Which request applies to a feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QualityScope {
    /// The stream's saved default.
    StreamDefault,
    /// This session's override for the feed.
    FeedOverride,
}

/// One feed's request for one kind: the stream default, this session's
/// override if any, and the one that applies.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct QualityReadback {
    pub kind: QualityKind,
    pub stream_default: QualityRequest,
    pub feed_override: Option<QualityRequest>,
    pub effective: QualityRequest,
    pub scope: QualityScope,
}

/// The request that applies (Android's `ViewerQualityReadback`): the feed's
/// override for this session, else the stream's default. An override of
/// Auto still overrides.
#[export]
pub fn quality_readback(
    kind: QualityKind,
    stream_default: QualityRequest,
    feed_override: Option<QualityRequest>,
) -> QualityReadback {
    let (effective, scope) = match &feed_override {
        Some(request) => (request.clone(), QualityScope::FeedOverride),
        None => (stream_default.clone(), QualityScope::StreamDefault),
    };
    QualityReadback {
        kind,
        stream_default,
        feed_override,
        effective,
        scope,
    }
}

/// An entry of a feed's quality choices.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum QualityChoiceKind {
    /// "Use stream default (…)": no override.
    StreamDefault { request: QualityRequest },
    /// "Auto for this feed".
    Auto,
    /// One of the control's alternatives.
    Track { track: QualityTrack },
}

#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct QualityChoice {
    pub choice: QualityChoiceKind,
    /// The feed's current override is this entry.
    pub checked: bool,
}

/// A feed's quality choices (Android's `showQualityChoices`): the stream
/// default, Auto, then the control's alternatives, with the current override
/// checked. An override that is not among them checks none.
#[export]
pub fn quality_choices(
    readback: QualityReadback,
    control: Option<QualityControl>,
) -> Vec<QualityChoice> {
    let current = readback.feed_override;
    let mut choices = vec![
        QualityChoice {
            choice: QualityChoiceKind::StreamDefault {
                request: readback.stream_default,
            },
            checked: current.is_none(),
        },
        QualityChoice {
            choice: QualityChoiceKind::Auto,
            checked: current == Some(QualityRequest::default()),
        },
    ];
    choices.extend(
        control
            .into_iter()
            .flat_map(|control| control.options)
            .map(|track| QualityChoice {
                checked: current
                    .as_ref()
                    .is_some_and(|current| current.track.as_ref() == Some(&track)),
                choice: QualityChoiceKind::Track { track },
            }),
    );
    choices
}

/// The Quality panel's message about saving stream defaults and applying
/// requests.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QualityMessage {
    Saving,
    /// A stream default was saved; `refused` when a player then refused the
    /// new request.
    Saved {
        media: QualityKind,
        refused: bool,
    },
    /// A stream default was reset to Auto.
    Reset {
        media: QualityKind,
        refused: bool,
    },
    SaveFailed,
    /// A player refused the request.
    Refused,
}

/// What the host knows for one feed's kind in the Quality panel.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualityFieldInput {
    pub kind: QualityKind,
    /// The feed's request, while the viewer has a quality session.
    pub readback: Option<QualityReadback>,
    /// The format the player reports playing.
    pub actual: Option<QualityTrack>,
    /// The player's control for the kind, once it has one.
    pub control: Option<QualityControl>,
    pub message: Option<QualityMessage>,
    /// A save runs, or playback is busy.
    pub busy: bool,
}

/// One kind's field in the Quality panel (Android's `refreshControls`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualityField {
    pub kind: QualityKind,
    pub readback: Option<QualityReadback>,
    pub actual: Option<QualityTrack>,
    pub control: Option<QualityControl>,
    pub message: Option<QualityMessage>,
    /// Choosing, saving and resetting are allowed.
    pub enabled: bool,
}

#[export]
pub fn quality_field(input: QualityFieldInput) -> QualityField {
    QualityField {
        enabled: input.readback.is_some() && !input.busy,
        kind: input.kind,
        readback: input.readback,
        actual: input.actual,
        control: input.control,
        message: input.message,
    }
}

/// The last bandwidth sample a player measured.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct QualitySample {
    pub elapsed_ms: i64,
    pub bytes: i64,
}

/// A player's bandwidth estimate and whether it rests on samples.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QualityBandwidth {
    /// No estimate is available.
    Unavailable,
    /// The player's estimate, which it does not say how it measured.
    Estimate { estimate_bps: i64 },
    /// The player's initial estimate or one reset by a network change.
    Initial { estimate_bps: i64 },
    /// An estimate from observed samples, with the last one.
    Sampled {
        estimate_bps: i64,
        sample: QualitySample,
    },
}

/// A track the player reports, whether it can play it and whether it is
/// selected.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct QualityOption {
    pub track: QualityTrack,
    pub supported: bool,
    pub selected: bool,
}

/// One feed's quality as Status reads it (Android's `NativeQualitySnapshot`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualityDetailsInput {
    pub video: Option<QualityTrack>,
    pub audio: Option<QualityTrack>,
    pub bandwidth: QualityBandwidth,
    /// The video and audio tracks the player reports, in its order.
    pub available: Vec<QualityOption>,
    /// How many tracks the player reports, when it lists only some of them.
    pub available_count: i32,
    /// The video then audio control.
    pub controls: Vec<QualityControl>,
}

#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualityDetails {
    pub video: Option<QualityTrack>,
    pub audio: Option<QualityTrack>,
    pub bandwidth: QualityBandwidth,
    /// The first 24 reported tracks, of which `omitted` more were not listed.
    pub available: Vec<QualityOption>,
    pub omitted: i32,
    pub controls: Vec<QualityControl>,
}

/// Status's quality lines for a feed; the first 24 reported tracks are
/// listed, and the rest counted.
#[export]
pub fn quality_details(input: QualityDetailsInput) -> QualityDetails {
    let listed = input.available.len().min(QUALITY_OPTIONS_MAX);
    let reported = input
        .available
        .len()
        .max(input.available_count.max(0) as usize);
    let omitted = (reported - listed) as i32;
    QualityDetails {
        video: input.video,
        audio: input.audio,
        bandwidth: input.bandwidth,
        available: input
            .available
            .into_iter()
            .take(QUALITY_OPTIONS_MAX)
            .collect(),
        omitted,
        controls: input.controls,
    }
}
