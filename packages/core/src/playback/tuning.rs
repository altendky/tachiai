//! A native player's fixed tuning, from Android's `BoundedNativePlayer.kt`,
//! `BoundedNativeDashPlayer.kt`, `NativePlaybackBudget.kt` and
//! `BoundedMediaDataSource.kt`. Hosts configure their player from these.

use crate::export;
use crate::routes::routed_request_limits;
use crate::viewer::{QualityCodec, QualityKind, QualityTrack};

/// A native player's fixed tuning.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NativePlayerTuning {
    /// Media buffered ahead, at least and at most. Equal values keep loading
    /// continuously: with a 5 s minimum, a live feed held behind its window
    /// start stopped loading until 5 s remained, then asked for a segment
    /// already removed (1002).
    pub buffer_min_ms: i32,
    pub buffer_max_ms: i32,
    /// Media buffered before playback starts, and restarts after a rebuffer.
    pub buffer_for_playback_ms: i32,
    pub buffer_for_playback_after_rebuffer_ms: i32,
    /// The live target offset a feed may ask for.
    pub live_target_offset_min_ms: i64,
    pub live_target_offset_max_ms: i64,
    /// The playback speeds live catch-up may use (±3 %).
    pub live_min_playback_speed: f64,
    pub live_max_playback_speed: f64,
    /// The longest rewritten media playlist the player accepts, in UTF-16
    /// units (512 Ki).
    pub playlist_max_chars: i32,
    /// How long a DRM session is kept through clear periods when a
    /// comparison opts in.
    pub drm_session_keepalive_ms: i64,
    /// A time-bounded playback budget's default and greatest duration.
    pub budget_default_ms: i64,
    pub budget_max_ms: i64,
    /// How long a media request may take until its body is accepted.
    pub media_setup_ms: i64,
    /// How often a player checks its budget and its playlist's acceptance
    /// deadline, reports how far behind live it is (the rewind history
    /// follows it) and resumes a stale live position.
    pub tick_ms: i64,
}

/// How much media every player keeps buffered (#1497): Android's load
/// control, which web and desktop players follow.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PlayerBufferPolicy {
    /// Media kept buffered ahead of the playhead, loading continuously.
    pub ahead_ms: i32,
    /// Media buffered before playback first starts.
    pub start_ms: i32,
    /// Media buffered before playback resumes after it ran out (a
    /// rebuffer). A player with one goal for both (Shaka's
    /// `rebufferingGoal`) uses `start_ms` until playback has first started,
    /// then this.
    pub rebuffer_ms: i32,
}

/// How much media every player keeps buffered.
#[export]
pub fn player_buffer_policy() -> PlayerBufferPolicy {
    PlayerBufferPolicy {
        ahead_ms: 30_000,
        start_ms: 1_000,
        rebuffer_ms: 2_000,
    }
}

/// A native player's fixed tuning.
#[export]
pub fn native_player_tuning() -> NativePlayerTuning {
    let buffer = player_buffer_policy();
    NativePlayerTuning {
        buffer_min_ms: buffer.ahead_ms,
        buffer_max_ms: buffer.ahead_ms,
        buffer_for_playback_ms: buffer.start_ms,
        buffer_for_playback_after_rebuffer_ms: buffer.rebuffer_ms,
        live_target_offset_min_ms: 1_000,
        live_target_offset_max_ms: 60_000,
        live_min_playback_speed: 0.97,
        live_max_playback_speed: 1.03,
        playlist_max_chars: 512 * 1024,
        drm_session_keepalive_ms: 300_000,
        budget_default_ms: 120_000,
        budget_max_ms: 300_000,
        media_setup_ms: i64::from(routed_request_limits().media_setup_ms),
        tick_ms: 250,
    }
}

/// What a player reports of one track format: its sample MIME type and its
/// numbers, as the player gives them (zero or negative when unknown).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct QualityFormat {
    pub kind: QualityKind,
    pub sample_mime_type: Option<String>,
    pub bitrate: i32,
    pub width: i32,
    pub height: i32,
    pub channel_count: i32,
    pub sample_rate: i32,
}

/// A player's track format as a quality track: a closed codec name from its
/// MIME type and only the numbers within the quality bounds (a positive
/// bitrate; a video's size of 1 to 16384; an audio track's 1 to 64 channels
/// at 1 Hz to 768 kHz). Never a format's id, label, language or URL.
#[export]
pub fn quality_track_of_format(format: QualityFormat) -> QualityTrack {
    let codec = match format.sample_mime_type.as_deref() {
        Some("video/avc") => QualityCodec::Avc,
        Some("video/hevc") => QualityCodec::Hevc,
        Some("video/av01") => QualityCodec::Av1,
        Some("video/x-vnd.on2.vp8") => QualityCodec::Vp8,
        Some("video/x-vnd.on2.vp9") => QualityCodec::Vp9,
        Some("audio/mp4a-latm") => QualityCodec::Aac,
        Some("audio/opus") => QualityCodec::Opus,
        Some("audio/vorbis") => QualityCodec::Vorbis,
        Some("audio/ac3") => QualityCodec::Ac3,
        Some("audio/eac3" | "audio/eac3-joc") => QualityCodec::Eac3,
        Some("audio/mpeg") => QualityCodec::Mp3,
        _ => QualityCodec::Other,
    };
    let limits = quality_format_limits();
    let within = |value: i32, max: i64| {
        let value = i64::from(value);
        (1..=max).contains(&value).then_some(value)
    };
    let video = format.kind == QualityKind::Video;
    QualityTrack {
        kind: format.kind,
        codec,
        bitrate_bps: within(format.bitrate, limits.bitrate_max_bps),
        width: if video {
            within(format.width, limits.size_max)
        } else {
            None
        },
        height: if video {
            within(format.height, limits.size_max)
        } else {
            None
        },
        channel_count: if video {
            None
        } else {
            within(format.channel_count, limits.channels_max)
        },
        sample_rate_hz: if video {
            None
        } else {
            within(format.sample_rate, limits.sample_rate_max_hz)
        },
    }
}

/// The largest numbers a player's reported track format keeps; each is at
/// least 1, and a number outside its range is unknown.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct QualityFormatLimits {
    /// A declared bitrate, as Android's format reports it (a 32-bit count).
    pub bitrate_max_bps: i64,
    /// A video's width and height.
    pub size_max: i64,
    /// A video's frame rate, which only the web's format readout reports.
    pub frame_rate_max: f64,
    /// An audio track's channels and sample rate.
    pub channels_max: i64,
    pub sample_rate_max_hz: i64,
}

/// The largest numbers a player's reported track format keeps (Android's
/// `quality_track_of_format` and the web's `formats.ts`, #1495).
#[export]
pub fn quality_format_limits() -> QualityFormatLimits {
    QualityFormatLimits {
        bitrate_max_bps: i64::from(i32::MAX),
        size_max: 16_384,
        frame_rate_max: 1_000.0,
        channels_max: 64,
        sample_rate_max_hz: 768_000,
    }
}

const CODECS_MAX_UNITS: usize = 128;

fn dotted(rest: &str, allowed: impl Fn(char) -> bool) -> bool {
    !rest.is_empty() && rest.chars().all(allowed)
}

fn lower_alnum_dot(character: char) -> bool {
    character.is_ascii_lowercase() || character.is_ascii_digit() || character == '.'
}

fn digit_dot(character: char) -> bool {
    character.is_ascii_digit() || character == '.'
}

/// A stream's RFC 6381 `codecs` string as a closed codec name, for players
/// that report codecs rather than a MIME type (the web's Shaka streams;
/// Android's [`quality_track_of_format`] reads MIME types). Case is ignored;
/// anything else, longer than 128 UTF-16 units or of the other kind, is
/// `Other`.
#[export]
pub fn quality_codec_of_codecs(kind: QualityKind, codecs: String) -> QualityCodec {
    if codecs.encode_utf16().count() > CODECS_MAX_UNITS {
        return QualityCodec::Other;
    }
    let name = codecs.to_lowercase();
    let name = name.as_str();
    match kind {
        QualityKind::Video => {
            if name
                .strip_prefix("avc1.")
                .or_else(|| name.strip_prefix("avc3."))
                .is_some_and(|rest| {
                    rest.len() == 6
                        && rest
                            .chars()
                            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                })
            {
                return QualityCodec::Avc;
            }
            if name
                .strip_prefix("hev1.")
                .or_else(|| name.strip_prefix("hvc1."))
                .is_some_and(|rest| dotted(rest, lower_alnum_dot))
            {
                return QualityCodec::Hevc;
            }
            if name
                .strip_prefix("av01.")
                .is_some_and(|rest| dotted(rest, lower_alnum_dot))
            {
                return QualityCodec::Av1;
            }
            if matches!(name, "vp8" | "vp8.0")
                || name
                    .strip_prefix("vp08.")
                    .is_some_and(|rest| dotted(rest, digit_dot))
            {
                return QualityCodec::Vp8;
            }
            if matches!(name, "vp9" | "vp9.0")
                || name
                    .strip_prefix("vp09.")
                    .is_some_and(|rest| dotted(rest, digit_dot))
            {
                return QualityCodec::Vp9;
            }
            QualityCodec::Other
        }
        QualityKind::Audio => match name {
            "mp4a.40.2" | "mp4a.40.5" | "mp4a.40.29" => QualityCodec::Aac,
            "opus" => QualityCodec::Opus,
            "vorbis" => QualityCodec::Vorbis,
            "ac-3" => QualityCodec::Ac3,
            "ec-3" => QualityCodec::Eac3,
            "mp3" | "mp4a.40.34" | "mp4a.69" | "mp4a.6b" => QualityCodec::Mp3,
            _ => QualityCodec::Other,
        },
    }
}
