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
/// item's enabled tracks, the variants, the last access log event's bitrates,
/// which are negative while unknown, and what was requested.
#[export]
#[derive(Debug, Clone, PartialEq)]
pub struct AvPlayerQualityReading {
    pub playing: Vec<AvPlayerFormat>,
    pub variants: Vec<AvPlayerVariant>,
    /// What the playlist states for the variant that plays.
    pub indicated_bps: Option<f64>,
    pub observed_bps: Option<f64>,
    /// The qualities of the app's gateway
    /// ([`LiveGatewayPlaylist::Renditions`](crate::LiveGatewayPlaylist)), which
    /// serves exactly the one requested; empty without one, or when the stream
    /// has a single playlist.
    pub renditions: Vec<QualityCandidate>,
    pub video_request: QualityRequest,
    pub audio_request: QualityRequest,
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

/// The peak bitrate of the video that plays. AVPlayer names its own variant's,
/// whatever the gateway serves under it, so a requested quality's counts once
/// its picture plays, and until then the only one of the playing size.
fn playing_bps(
    playing: &AvPlayerFormat,
    stated: Option<f64>,
    chosen: Option<&QualityTrack>,
    videos: &[QualityTrack],
) -> Option<i64> {
    let shown = track(playing, stated);
    let Some(chosen) = chosen else {
        return shown.bitrate_bps;
    };
    let same = |other: &QualityTrack| (other.width, other.height) == (shown.width, shown.height);
    if same(chosen) {
        return chosen.bitrate_bps;
    }
    let mut alike = videos.iter().filter(|video| same(video));
    let only = alike.next()?;
    alike.next().is_none().then_some(only.bitrate_bps)?
}

/// An AVPlayer reading as the Quality panel's and Status's quality input.
///
/// The video alternatives are the gateway's, or else the variants, each with
/// its peak bitrate or else its average, as Media3 reads a playlist's; without
/// any, the one that plays. Variants without video are left out beside ones
/// with it, as Media3 does. AVPlayer lists only what the device plays, picks
/// among all of it by itself and takes no exact choice, so one among its own
/// variants cannot be selected. The audio is the one that plays: a variant
/// names no channels or sample rate. The bandwidth is what the player observed
/// over its current variant; it gives no single sample.
#[export]
pub fn av_player_quality(reading: AvPlayerQualityReading) -> QualityDetailsInput {
    let playing = |kind| reading.playing.iter().find(|format| format.kind == kind);
    let audio = playing(QualityKind::Audio).map(|format| track(format, None));
    let mut videos = reading.renditions;
    if videos.is_empty() {
        videos.extend(reading.variants.iter().filter_map(|variant| {
            let bitrate = variant.peak_bps.or(variant.average_bps);
            variant.video.as_ref().map(|format| QualityCandidate {
                track: track(format, bitrate),
                selectable: false,
            })
        }));
    }
    let picture = playing(QualityKind::Video);
    if videos.is_empty() {
        videos.extend(picture.map(|format| QualityCandidate {
            track: track(format, reading.indicated_bps),
            selectable: true,
        }));
    }
    let audios: Vec<QualityCandidate> = audio
        .iter()
        .map(|track| QualityCandidate {
            track: track.clone(),
            selectable: true,
        })
        .collect();
    let tracks_known = !(videos.is_empty() && audios.is_empty());
    let mut available = Vec::new();
    let mut controls = Vec::new();
    let mut resolve = |kind, request, candidates: Vec<QualityCandidate>| {
        let tracks: Vec<QualityTrack> = candidates.iter().map(|one| one.track.clone()).collect();
        let resolved = quality_resolve(QualityResolveInput {
            kind,
            request,
            tracks_known,
            candidates,
        });
        let chosen = resolved
            .chosen
            .and_then(|index| usize::try_from(index).ok());
        controls.push(resolved.control);
        available.extend(
            tracks
                .iter()
                .enumerate()
                .map(|(index, track)| QualityOption {
                    track: track.clone(),
                    supported: true,
                    selected: chosen.is_none_or(|chosen| chosen == index),
                }),
        );
        (chosen.map(|index| tracks[index].clone()), tracks)
    };
    let (chosen, tracks) = resolve(QualityKind::Video, reading.video_request, videos);
    resolve(QualityKind::Audio, reading.audio_request, audios);
    QualityDetailsInput {
        // The stated bitrate is the whole variant's, as Media3 gives it.
        video: picture.map(|format| QualityTrack {
            bitrate_bps: playing_bps(format, reading.indicated_bps, chosen.as_ref(), &tracks),
            ..track(format, None)
        }),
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
