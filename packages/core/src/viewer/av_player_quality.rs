//! AVPlayer's formats, variants and measured bandwidth as a feed's quality
//! (#1623), as Android reads Media3's tracks (`NativePlayerQuality.kt`).
//!
//! Evidence: Apple's documentation of `AVAssetVariant`, `AVPlayerItemTrack`
//! and `AVPlayerItemAccessLogEvent`. No device has been observed.

use super::{
    QualityBandwidth, QualityCandidate, QualityCodec, QualityDetailsInput, QualityKind,
    QualityOption, QualityRequest, QualityResolveInput, QualityTrack, quality_resolve,
};
use crate::export;
use crate::playback::quality_format_limits;

/// A format as AVFoundation gives it. `codec` is its four-character code,
/// such as `avc1` or `aac `.
#[export]
#[derive(Debug, Clone, PartialEq)]
pub struct AvPlayerFormat {
    pub kind: QualityKind,
    pub codec: String,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub channel_count: Option<i64>,
    pub sample_rate_hz: Option<f64>,
}

/// A variant of the stream's multivariant playlist (`AVAssetVariant`): its
/// video, unless it has none, and its peak and average bitrates.
#[export]
#[derive(Debug, Clone, PartialEq)]
pub struct AvPlayerVariant {
    pub video: Option<AvPlayerFormat>,
    pub peak_bps: Option<f64>,
    pub average_bps: Option<f64>,
}

/// One reading of what an AVPlayer plays and could play: the formats of its
/// item's enabled tracks, the variants, and the last access log event's
/// bitrates, which are negative while unknown.
#[export]
#[derive(Debug, Clone, PartialEq)]
pub struct AvPlayerQualityReading {
    pub playing: Vec<AvPlayerFormat>,
    pub variants: Vec<AvPlayerVariant>,
    /// What the playlist states for the variant that plays.
    pub indicated_bps: Option<f64>,
    pub observed_bps: Option<f64>,
}

/// A whole number from 1 to `max`.
fn within(value: Option<f64>, max: i64) -> Option<i64> {
    let value = value?.round();
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_precision_loss,
        reason = "the limits are small whole numbers"
    )]
    (value >= 1.0 && value <= max as f64).then_some(value as i64)
}

fn track(format: &AvPlayerFormat, bitrate_bps: Option<f64>) -> QualityTrack {
    let limits = quality_format_limits();
    let video = format.kind == QualityKind::Video;
    let codec = match (format.kind, format.codec.as_str()) {
        (QualityKind::Video, "avc1" | "avc3") => QualityCodec::Avc,
        // Dolby Vision's are HEVC too.
        (QualityKind::Video, "hvc1" | "hev1" | "dvh1" | "dvhe") => QualityCodec::Hevc,
        (QualityKind::Video, "av01") => QualityCodec::Av1,
        (QualityKind::Video, "vp08") => QualityCodec::Vp8,
        (QualityKind::Video, "vp09") => QualityCodec::Vp9,
        (QualityKind::Audio, "aac " | "aach" | "aacp" | "mp4a") => QualityCodec::Aac,
        (QualityKind::Audio, "opus") => QualityCodec::Opus,
        (QualityKind::Audio, "ac-3") => QualityCodec::Ac3,
        (QualityKind::Audio, "ec-3") => QualityCodec::Eac3,
        (QualityKind::Audio, ".mp3") => QualityCodec::Mp3,
        _ => QualityCodec::Other,
    };
    QualityTrack {
        kind: format.kind,
        codec,
        bitrate_bps: within(bitrate_bps, limits.bitrate_max_bps),
        width: within(format.width, limits.size_max).filter(|_| video),
        height: within(format.height, limits.size_max).filter(|_| video),
        channel_count: format
            .channel_count
            .filter(|count| !video && (1..=limits.channels_max).contains(count)),
        sample_rate_hz: within(format.sample_rate_hz, limits.sample_rate_max_hz).filter(|_| !video),
    }
}

/// An AVPlayer reading as Status's quality input, with Auto requested.
///
/// The video alternatives are the variants, each with its peak bitrate or
/// else its average, as Media3 reads a playlist's; without any, the one that
/// plays. Variants without video are left out beside ones with it, as Media3
/// does. AVPlayer lists only what the device plays, and picks among all of it
/// by itself. The audio is the one that plays: a variant names no channels or
/// sample rate. The bandwidth is what the player observed over its current
/// variant; it gives no single sample.
#[export]
pub fn av_player_quality(reading: AvPlayerQualityReading) -> QualityDetailsInput {
    let playing = |kind, bitrate| {
        reading
            .playing
            .iter()
            .find(|format| format.kind == kind)
            .map(|format| track(format, bitrate))
    };
    // The stated bitrate is the whole variant's, as Media3 gives it.
    let video = playing(QualityKind::Video, reading.indicated_bps);
    let audio = playing(QualityKind::Audio, None);
    let mut videos: Vec<QualityTrack> = reading
        .variants
        .iter()
        .filter_map(|variant| {
            let bitrate = variant.peak_bps.or(variant.average_bps);
            variant.video.as_ref().map(|format| track(format, bitrate))
        })
        .collect();
    if videos.is_empty() {
        videos.extend(video.clone());
    }
    let audios: Vec<QualityTrack> = audio.iter().cloned().collect();
    let tracks_known = !(videos.is_empty() && audios.is_empty());
    let controls = [(QualityKind::Video, &videos), (QualityKind::Audio, &audios)]
        .into_iter()
        .map(|(kind, tracks)| {
            quality_resolve(QualityResolveInput {
                kind,
                request: QualityRequest::default(),
                tracks_known,
                candidates: tracks
                    .iter()
                    .map(|track| QualityCandidate {
                        track: track.clone(),
                        selectable: true,
                    })
                    .collect(),
            })
            .control
        })
        .collect();
    let available: Vec<QualityOption> = videos
        .into_iter()
        .chain(audios)
        .map(|track| QualityOption {
            track,
            supported: true,
            selected: true,
        })
        .collect();
    QualityDetailsInput {
        video,
        audio,
        bandwidth: within(reading.observed_bps, i64::from(i32::MAX))
            .map_or(QualityBandwidth::Unavailable, |estimate_bps| {
                QualityBandwidth::Estimate { estimate_bps }
            }),
        available_count: i32::try_from(available.len()).unwrap_or(i32::MAX),
        available,
        controls,
    }
}
