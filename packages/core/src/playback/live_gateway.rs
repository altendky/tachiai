//! The rules of an app's own gateway (#1630): a server inside the app between
//! a system player and one feed, live or a replay (#1623). AVPlayer gives its host
//! no say in the requests it makes, so on the iPhone the gateway makes them
//! instead, with Android's admission, limits, retries and failures, and serves
//! the rewind buffer's recorded history ([`super::hls_recorder_rewrite`]).
//! The host moves bytes and resolves references; what it serves, what it asks
//! for again and when the feed fails is decided here.
//!
//! Addresses and references are the provider's: never log them.

use super::hls_admission::{HlsPlaylistAdmission, hls_lines, hls_playlist_admission};
use super::hls_gateway::{
    HlsAddress, HlsKeys, HlsLine, HlsReferenceKind, attributes, hls_line, hls_playlist_references,
    hls_replace_references, unquoted,
};
use super::hls_recorder::{
    HlsRecorderInput, HlsRecorderPublish, HlsRecorderRefresh, HlsRecorderState,
    hls_recorder_references, hls_recorder_rewrite,
};
use super::tuning::native_player_tuning;
use super::tuning::{quality_codec_of_codecs, quality_format_limits};
use crate::export;
use crate::feed::{
    FeedFailure, FeedFailureLatchEvent, FeedFailureLatchSlot, FeedFailureReason,
    MediaAttemptOutcome, MediaRetryRequest, PlayerFailure, PlayerFailureCategory,
    ProviderMediaEvent, feed_failure_http_status, feed_failure_latch_apply, live_stream_missing,
    media_retry_delay_ms, media_retry_gave_up_reason, provider_media_failure_reason,
};
use crate::provider::time::rfc3339_epoch_ms;
use crate::timing::{AvPlayerControlStatus, HlsTimelineSample, MAX_TIMELINE_SAMPLES};
use crate::twitch_low_latency_playlist;
use crate::viewer::{QualityCodec, QualityKind, QualityTrack};

const TARGET_DURATION: &str = "#EXT-X-TARGETDURATION:";
const MEDIA_SEQUENCE: &str = "#EXT-X-MEDIA-SEQUENCE:";
const STREAM_INFO: &str = "#EXT-X-STREAM-INF:";
const SEGMENT_INFO: &str = "#EXTINF:";
const PROGRAM_DATE_TIME: &str = "#EXT-X-PROGRAM-DATE-TIME:";
const DISCONTINUITY_SEQUENCE: &str = "#EXT-X-DISCONTINUITY-SEQUENCE:";
const DISCONTINUITY: &str = "#EXT-X-DISCONTINUITY";

/// One of a `#EXT-X-STREAM-INF`'s attributes, without its quotes.
fn attribute<'a>(list: &'a str, name: &str) -> Option<&'a str> {
    attributes(list)?
        .into_iter()
        .find(|(found, _)| *found == name)
        .map(|(_, value)| unquoted(value).unwrap_or(value))
}

/// Whether the feed's [`HlsKeys`] cover the playlist's encryption.
fn keys_served(text: &str, keys: HlsKeys) -> bool {
    keys == HlsKeys::Aes128
        && hls_lines(text).iter().all(|line| {
            let key = line.replacen("#EXT-X-SESSION-KEY:", "#EXT-X-KEY:", 1);
            !key.starts_with("#EXT-X-KEY:") || hls_line(&key).is_some()
        })
}

/// Whether a rendition has video, as Media3 tells it: by its height, else by a
/// video codec.
fn video(attributes: &str) -> bool {
    attribute(attributes, "RESOLUTION")
        .and_then(|size| size.split_once('x')?.1.parse::<i64>().ok())
        .is_some_and(|height| height > 0)
        || attribute(attributes, "CODECS").is_some_and(|codecs| {
            codecs.split(',').any(|codec| {
                quality_codec_of_codecs(QualityKind::Video, codec.trim().to_owned())
                    != QualityCodec::Other
            })
        })
}

/// The renditions Media3 plays: when any has video, only those that have.
/// AVPlayer would go on without a picture on a slow connection, and Twitch
/// offers sound alone.
fn with_video(lines: Vec<String>) -> Vec<String> {
    let sound_only = |line: &str| {
        line.strip_prefix(STREAM_INFO)
            .map(|attributes| !video(attributes))
    };
    if !lines.iter().any(|line| sound_only(line) == Some(false)) {
        return lines;
    }
    let mut dropping = false;
    lines
        .into_iter()
        .filter(|line| {
            if let Some(sound_only) = sound_only(line) {
                dropping = sound_only;
                return !sound_only;
            }
            // A rendition's address is the next line that is no tag.
            let keep = !dropping || line.starts_with('#');
            dropping &= keep;
            keep
        })
        .collect()
}

/// Why one of the gateway's requests for the player did not give it what it
/// asked for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LiveGatewayFailure {
    /// The provider answered with this HTTP status instead of the media.
    Answered { http_status: i32 },
    /// The connection, TLS or a time limit failed before any of the body
    /// arrived, or the answer was a redirect, which is never followed.
    NoAnswer,
    /// The same after part of the body had arrived.
    PartialBody,
    /// The response was over its kind's size limit.
    TooLarge,
    /// The feed may not ask for this address.
    NotAdmitted,
    /// The playlist asks for decryption.
    Encrypted,
    /// It is no playlist, or one the gateway cannot serve.
    Unsupported,
}

/// What a gateway asks a provider for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LiveGatewayRequest {
    Playlist,
    /// A segment or its initialization.
    Segment,
    /// The key of encrypted segments: never log, count or keep it.
    Key,
}

/// How long until the request is made again after its `failed_attempts`th
/// failure in a row, as for Android's players ([`media_retry_delay_ms`]); none
/// when the feed fails with [`live_gateway_feed_failure`].
#[export]
pub fn live_gateway_retry_ms(
    request: MediaRetryRequest,
    failure: LiveGatewayFailure,
    failed_attempts: i32,
) -> Option<i32> {
    media_retry_delay_ms(request, outcome(failure), failed_attempts)
}

fn outcome(failure: LiveGatewayFailure) -> MediaAttemptOutcome {
    use LiveGatewayFailure as F;
    match failure {
        F::Answered { http_status } => MediaAttemptOutcome::Answered { http_status },
        F::NoAnswer => MediaAttemptOutcome::NoAnswer,
        F::PartialBody => MediaAttemptOutcome::PartialBody,
        F::TooLarge | F::NotAdmitted | F::Encrypted | F::Unsupported => {
            MediaAttemptOutcome::Refused
        }
    }
}

/// The failure a feed shows when its gateway gives up on a request: what
/// Android's feed remembers of the same events, from the request's own
/// observation to its player's failure. What is too large for a key is none
/// ([`super::hls_key_bytes`]), and a key that is missing does not say that its
/// live channel is.
#[export]
pub fn live_gateway_feed_failure(
    request: LiveGatewayRequest,
    failure: LiveGatewayFailure,
    live: bool,
) -> FeedFailure {
    use LiveGatewayFailure as F;
    let key = request == LiveGatewayRequest::Key;
    let failure = match failure {
        F::TooLarge if key => F::Unsupported,
        failure => failure,
    };
    let (event, http_status) = match failure {
        F::Answered { http_status } => (ProviderMediaEvent::HttpRejected, Some(http_status)),
        F::NoAnswer | F::PartialBody => (ProviderMediaEvent::RequestFailed, None),
        F::TooLarge => (ProviderMediaEvent::LimitReached, None),
        F::NotAdmitted => (ProviderMediaEvent::SourceNotAllowed, None),
        F::Encrypted => (ProviderMediaEvent::EncryptionUnsupported, None),
        F::Unsupported => (ProviderMediaEvent::PlaylistUnsupported, None),
    };
    let failed = |reason: FeedFailureReason| FeedFailure {
        http_status: feed_failure_http_status(reason, http_status),
        ..FeedFailure::new(reason)
    };
    let first = failed(provider_media_failure_reason(event, http_status));
    let mut events = vec![FeedFailureLatchEvent::Remember {
        failure: first.clone(),
    }];
    if let Some(reason) = media_retry_gave_up_reason(outcome(failure)) {
        events.push(FeedFailureLatchEvent::RememberMediaGaveUp {
            failure: failed(reason),
        });
    }
    events.push(FeedFailureLatchEvent::RememberPlayerFailure {
        player: Some(PlayerFailure {
            category: if live_stream_missing(outcome(failure), live && !key) {
                PlayerFailureCategory::LiveStreamMissing
            } else {
                PlayerFailureCategory::IoUnspecified
            },
            code: None,
        }),
    });
    let latch = feed_failure_latch_apply(None, events);
    match latch.reported {
        Some(FeedFailureLatchSlot::Terminal) => latch.terminal,
        Some(FeedFailureLatchSlot::Specific) => latch.specific,
        Some(FeedFailureLatchSlot::First) | None => latch.first,
    }
    .unwrap_or(first)
}

/// What a media playlist is to its feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LiveGatewayRole {
    /// Picture and sound together, or the feed's only playlist.
    Whole,
    /// A variant beside separate sound or another picture.
    Variant,
    /// That separate sound or other picture.
    Alternate,
    Subtitles,
}

/// What the gateway does with a playlist the provider sent.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum LiveGatewayPlaylist {
    /// It is not served, and the feed fails.
    Refused { failure: LiveGatewayFailure },
    /// The renditions' playlists: serve `text` with each of `references`
    /// replaced ([`hls_replace_references`]). `roles` says what each of them
    /// is, for [`live_gateway_listing`], and `pictures` a variant's video, as
    /// Media3 reads it: the qualities the gateway can serve.
    Renditions {
        text: String,
        references: Vec<String>,
        roles: Vec<LiveGatewayRole>,
        pictures: Vec<Option<QualityTrack>>,
    },
    /// One rendition's segments, for [`live_gateway_listing`]. The last
    /// `producing` references are segments still being produced, which arrive
    /// no faster than they are.
    Segments {
        text: String,
        references: Vec<String>,
        producing: i32,
    },
}

/// What the gateway does with a feed's playlist: unsupported ones are refused
/// as on Android, and so are encrypted ones that `keys` does not cover. Twitch's
/// low-latency hints become segments ([`twitch_low_latency_playlist`]). The
/// player gets only the tags it needs ([`hls_replace_references`]), and no
/// renditions without video beside those with it, which Media3 does not play
/// either. Advertisements in the stream stay. One that the player would have to
/// load itself is not shown, as on Android (#1722).
#[export]
pub fn live_gateway_playlist(text: String, keys: HlsKeys) -> LiveGatewayPlaylist {
    let refused = |failure| LiveGatewayPlaylist::Refused { failure };
    match hls_playlist_admission(text.clone()) {
        HlsPlaylistAdmission::Accepted => {}
        HlsPlaylistAdmission::Encrypted if keys_served(&text, keys) => {}
        HlsPlaylistAdmission::NotPlaylist => return refused(LiveGatewayFailure::Unsupported),
        HlsPlaylistAdmission::Encrypted => return refused(LiveGatewayFailure::Encrypted),
    }
    // As Android does, before anything else reads or leaves out a line.
    let Some(ready) = hls_playlist_references(text.clone()) else {
        return refused(LiveGatewayFailure::Unsupported);
    };
    let text = twitch_low_latency_playlist(text);
    let Some(lines) = hls_lines(&text)
        .into_iter()
        .map(hls_line)
        .collect::<Option<Vec<HlsLine>>>()
    else {
        return refused(LiveGatewayFailure::Unsupported);
    };
    // Without a key, a key line only says so.
    let encrypted = lines
        .iter()
        .any(|line| line.address_of() == Some(HlsAddress::Key));
    let kept: Vec<String> = lines
        .iter()
        .filter_map(|line| line.written(None))
        .filter(|line| encrypted || !line.starts_with("#EXT-X-KEY:"))
        .collect();
    let kept = with_video(kept).join("\n") + "\n";
    let Some(found) = hls_playlist_references(kept.clone()) else {
        return refused(LiveGatewayFailure::Unsupported);
    };
    match found.kind {
        HlsReferenceKind::Playlists => LiveGatewayPlaylist::Renditions {
            roles: roles(&kept),
            pictures: pictures(&kept),
            text: kept,
            references: found.references,
        },
        HlsReferenceKind::Segments => LiveGatewayPlaylist::Segments {
            producing: i32::try_from(found.references.len() - ready.references.len())
                .unwrap_or(i32::MAX),
            text: kept,
            references: found.references,
        },
    }
}

/// What each address of a multivariant playlist leads to.
fn roles(text: &str) -> Vec<LiveGatewayRole> {
    let addresses: Vec<HlsAddress> = hls_lines(text)
        .into_iter()
        .filter_map(|line| hls_line(line)?.address_of())
        .collect();
    let separate = addresses.contains(&HlsAddress::Rendition);
    addresses
        .into_iter()
        .map(|address| match address {
            HlsAddress::Subtitles => LiveGatewayRole::Subtitles,
            HlsAddress::Rendition => LiveGatewayRole::Alternate,
            _ if separate => LiveGatewayRole::Variant,
            _ => LiveGatewayRole::Whole,
        })
        .collect()
}

/// What each address of a multivariant playlist shows: a variant's video by its
/// size, codec and bitrate, unless the playlist says nothing of it. The bitrate
/// is its average one where it states it: the gateway's own DASH variants state
/// their peak with room for later periods (#1743), and their average is the
/// representation's bandwidth.
fn pictures(text: &str) -> Vec<Option<QualityTrack>> {
    let mut variant = None;
    hls_lines(text)
        .into_iter()
        .filter_map(|line| {
            if let Some(attributes) = line.strip_prefix(STREAM_INFO) {
                variant = picture(attributes);
            }
            let address = hls_line(line)?.address_of()?;
            Some(if address == HlsAddress::Own {
                variant.take()
            } else {
                None
            })
        })
        .collect()
}

fn picture(attributes: &str) -> Option<QualityTrack> {
    if !video(attributes) {
        return None;
    }
    let limits = quality_format_limits();
    let within =
        |value: &str, max: i64| value.parse().ok().filter(|value| (1..=max).contains(value));
    let size = attribute(attributes, "RESOLUTION").and_then(|size| size.split_once('x'));
    Some(QualityTrack {
        kind: QualityKind::Video,
        codec: attribute(attributes, "CODECS")
            .into_iter()
            .flat_map(|codecs| codecs.split(','))
            .map(|codec| quality_codec_of_codecs(QualityKind::Video, codec.trim().to_owned()))
            .find(|codec| *codec != QualityCodec::Other)
            .unwrap_or(QualityCodec::Other),
        bitrate_bps: attribute(attributes, "AVERAGE-BANDWIDTH")
            .or_else(|| attribute(attributes, "BANDWIDTH"))
            .and_then(|bps| within(bps, limits.bitrate_max_bps)),
        width: size.and_then(|(width, _)| within(width, limits.size_max)),
        height: size.and_then(|(_, height)| within(height, limits.size_max)),
        channel_count: None,
        sample_rate_hz: None,
    })
}

/// What one feed's gateway remembers between playlists. Start with the empty
/// state and pass each listing's state into the next.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct LiveGatewayState {
    pub recorder: HlsRecorderState,
    /// The target duration stated to the player, in seconds; 0 before the
    /// first listing.
    pub target_duration_s: i32,
}

/// One refresh of a rendition's playlist.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveGatewayListingInput {
    pub state: LiveGatewayState,
    /// The gateway's own number for this playlist, which names its segments.
    pub playlist: i32,
    /// The playlist's address, which the recorder keys it by.
    pub address: String,
    pub role: LiveGatewayRole,
    /// [`LiveGatewayPlaylist::Segments`]' text.
    pub text: String,
    /// Its references, resolved by the host to absolute URLs, in order.
    pub uris: Vec<String>,
    /// The declared URLs whose bodies the cache holds.
    pub cached: Vec<String>,
    /// How much history the cache keeps behind its newest media.
    pub retention_span_ms: i64,
    /// What precedes each name in the served addresses.
    pub base: String,
}

/// A name the gateway gives the player for a segment, its initialization or its
/// key, and the address it stands for now. A name ending in `.mp4` is
/// fragmented MP4, one in `.ts` MPEG-TS, one in `.aac` sound alone, one in
/// `.vtt` WebVTT, and one in `.key` a key of
/// [`hls_key_bytes`](super::hls_key_bytes), to be asked for each time the
/// player does and never kept.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveGatewaySegment {
    pub name: String,
    pub uri: String,
}

/// What the gateway serves for a refresh. The state always carries on.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveGatewayListing {
    pub state: LiveGatewayState,
    /// The playlist for the player; none when it cannot be served
    /// ([`LiveGatewayFailure::Unsupported`]).
    pub text: Option<String>,
    /// Every listed segment, initialization and key, in order.
    pub segments: Vec<LiveGatewaySegment>,
    /// What to publish to the cache, if the recorder took the playlist.
    pub publish: Option<HlsRecorderPublish>,
    pub refresh: Option<HlsRecorderRefresh>,
    /// The newest listed segments, which tell whether a marked live timeline
    /// goes on ([`crate::TimelineEvidence::Hls`]), as Android reads them from
    /// its player's playlist; empty without a date, and none when this is not
    /// the picture's playlist. Never log them.
    pub timeline: Option<Vec<HlsTimelineSample>>,
}

/// The playlist the gateway serves for a rendition's refresh: the provider's
/// with the recorded history before it, under the gateway's own addresses.
///
/// - A segment's name follows its rendition and media sequence number, not its
///   address. A recording in another quality stands in for a segment once the
///   provider drops it, and AVPlayer refuses a playlist in which a sequence
///   number changes its address (-12312, #1624): far seeks then fail or the
///   item ends.
/// - The target duration is the longest segment's, where Twitch states 6 s for
///   segments of 2 s: AVPlayer stays at least three target durations behind
///   the live edge. It never falls, as a playlist's may not change.
/// - A playlist of another shape, such as a replay's, an encrypted one or
///   one of fragmented MP4, has no recorded history and is the provider's, as
///   on Android. Only what the recorder wrote is limited in length.
/// - Only a [`LiveGatewayRole::Whole`] playlist gets history and another
///   target duration. Separate sound would not reach as far back as the
///   picture, and to the recorder it would be one more quality, whose segments
///   can stand in for the others'. Beside it a variant stays as delivered too,
///   and subtitles always do.
#[export]
pub fn live_gateway_listing(input: LiveGatewayListingInput) -> LiveGatewayListing {
    let LiveGatewayState {
        mut recorder,
        mut target_duration_s,
    } = input.state;
    let mut text = input.text;
    let mut publish = None;
    let mut refresh = None;
    let whole = input.role == LiveGatewayRole::Whole;
    if whole && hls_recorder_references(text.clone()).is_some() {
        let rewritten = hls_recorder_rewrite(HlsRecorderInput {
            state: recorder,
            rendition: input.address,
            text: text.clone(),
            uris: input.uris.clone(),
            cached: input.cached,
            retention_span_ms: input.retention_span_ms,
        });
        recorder = rewritten.state;
        if let (Some(listed), Some(published)) = (rewritten.text, rewritten.publish) {
            text = listed;
            publish = Some(published);
            refresh = rewritten.refresh;
        }
    }
    let segments: Vec<LiveGatewaySegment> = match &publish {
        Some(publish) => publish
            .segments
            .iter()
            .map(|segment| LiveGatewaySegment {
                name: format!("s{}-{}.ts", input.playlist, segment.sequence),
                uri: segment.uri.clone(),
            })
            .collect(),
        None => named(&text, input.playlist, input.role, input.uris),
    };
    if whole {
        target_duration_s = target_duration_s.max(longest_segment_s(&text));
        text = with_target_duration(&text, target_duration_s);
    }
    let timeline = matches!(
        input.role,
        LiveGatewayRole::Whole | LiveGatewayRole::Variant
    )
    .then(|| timeline(&text));
    let served = hls_replace_references(
        text,
        segments
            .iter()
            .map(|segment| format!("{}{}", input.base, segment.name))
            .collect(),
    )
    .filter(|served| {
        publish.is_none()
            || served.encode_utf16().count() <= native_player_tuning().playlist_max_chars as usize
    });
    LiveGatewayListing {
        state: LiveGatewayState {
            recorder,
            target_duration_s,
        },
        text: served,
        segments,
        publish,
        refresh,
        timeline,
    }
}

/// The names of the provider's own playlist. An initialization's or a key's
/// follows its address, since it says nothing else about itself: it must keep
/// its name while the playlist moves past the segments it came with. A segment
/// is fragmented MP4 when an initialization stands before it, whatever follows
/// later in the playlist, so that it keeps its name too.
fn named(
    text: &str,
    playlist: i32,
    role: LiveGatewayRole,
    uris: Vec<String>,
) -> Vec<LiveGatewaySegment> {
    let mut sequence = first_sequence(text);
    let mut fragmented = false;
    hls_lines(text)
        .into_iter()
        .filter_map(|line| hls_line(line)?.address_of())
        .zip(uris)
        .map(|(of, uri)| {
            let name = match of {
                HlsAddress::Key => format!("k{playlist}-{:x}.key", fnv1a(&uri)),
                HlsAddress::Map => {
                    fragmented = true;
                    format!("i{playlist}-{:x}.mp4", fnv1a(&uri))
                }
                HlsAddress::Own | HlsAddress::Rendition | HlsAddress::Subtitles => {
                    sequence += 1;
                    let kind = if fragmented {
                        "mp4"
                    } else {
                        plain_kind(role, &uri)
                    };
                    format!("s{playlist}-{}.{kind}", sequence - 1)
                }
            };
            LiveGatewaySegment { name, uri }
        })
        .collect()
}

/// The format of a segment without an initialization. Only its address tells
/// sound alone from MPEG-TS.
fn plain_kind(role: LiveGatewayRole, uri: &str) -> &'static str {
    let path = uri.split(['?', '#']).next().unwrap_or(uri);
    if role == LiveGatewayRole::Subtitles {
        "vtt"
    } else if path.to_ascii_lowercase().ends_with(".aac") {
        "aac"
    } else {
        "ts"
    }
}

/// FNV-1a, which tells a playlist's few initializations and keys apart.
pub(super) fn fnv1a(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The newest segments of a playlist, timed as Media3 times them: from its
/// first date, on through the segments' durations.
pub(super) fn timeline(text: &str) -> Vec<HlsTimelineSample> {
    let mut sequence = first_sequence(text);
    let (mut discontinuity, mut elapsed_us, mut duration_us) = (0_i64, 0_i64, 0_i64);
    let mut began_us = None;
    let mut segments = Vec::new();
    for line in hls_lines(text) {
        if let Some(value) = line.strip_prefix(DISCONTINUITY_SEQUENCE) {
            discontinuity = value.parse().unwrap_or(0);
        } else if line == DISCONTINUITY {
            discontinuity = discontinuity.saturating_add(1);
        } else if let Some(value) = line.strip_prefix(PROGRAM_DATE_TIME) {
            began_us = began_us.or_else(|| {
                rfc3339_epoch_ms(value)?
                    .checked_mul(1_000)?
                    .checked_sub(elapsed_us)
            });
        } else if let Some(info) = line.strip_prefix(SEGMENT_INFO) {
            duration_us = segment_s(info).map_or(0, |seconds| {
                #[expect(clippy::cast_possible_truncation, reason = "at most an hour")]
                let us = (seconds * 1_000_000.0).round() as i64;
                us
            });
        } else if !line.starts_with('#') {
            segments.push((sequence, elapsed_us, duration_us, discontinuity));
            sequence += 1;
            elapsed_us = elapsed_us.saturating_add(duration_us);
        }
    }
    let Some(began_us) = began_us else {
        return Vec::new();
    };
    let newest = segments.len().saturating_sub(MAX_TIMELINE_SAMPLES as usize);
    let samples: Option<Vec<HlsTimelineSample>> = segments[newest..]
        .iter()
        .map(|&(sequence, start_us, duration_us, discontinuity)| {
            let start_us = began_us.checked_add(start_us).filter(|start| *start >= 0)?;
            (duration_us >= 1_000 && discontinuity >= 0).then_some(HlsTimelineSample {
                sequence,
                start_time_ms: start_us / 1_000,
                duration_ms: duration_us / 1_000,
                discontinuity,
            })
        })
        .collect();
    samples.unwrap_or_default()
}

/// An `#EXTINF`'s duration, of at most an hour.
fn segment_s(info: &str) -> Option<f64> {
    info.split(',')
        .next()?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|seconds| (0.0..=3_600.0).contains(seconds))
}

fn first_sequence(text: &str) -> i64 {
    hls_lines(text)
        .into_iter()
        .find_map(|line| line.strip_prefix(MEDIA_SEQUENCE))
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|sequence| (0..=i64::MAX / 2).contains(sequence))
        .unwrap_or(0)
}

/// The longest segment's duration rounded to whole seconds, as a target
/// duration is compared, and at least 1; 0 when none can be read.
fn longest_segment_s(text: &str) -> i32 {
    hls_lines(text)
        .into_iter()
        .filter_map(|line| line.strip_prefix(SEGMENT_INFO))
        .filter_map(segment_s)
        .map(|seconds| {
            #[expect(
                clippy::cast_possible_truncation,
                reason = "a whole number of at most 3600"
            )]
            let whole = seconds.round() as i32;
            whole.max(1)
        })
        .max()
        .unwrap_or(0)
}

fn with_target_duration(text: &str, seconds: i32) -> String {
    let mut out = String::with_capacity(text.len());
    for line in hls_lines(text) {
        if seconds > 0 && line.starts_with(TARGET_DURATION) {
            out.push_str(TARGET_DURATION);
            out.push_str(&seconds.to_string());
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

/// One transfer a gateway's network speed was measured by.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveGatewayTransfer {
    pub weight: i32,
    pub bytes: i64,
    pub elapsed_ms: i64,
    /// When it ended, on the host's clock.
    pub ended_ms: i64,
}

/// The speed a feed's provider requests were measured at. Start with the
/// empty one.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct LiveGatewaySpeed {
    /// Oldest first.
    pub transfers: Vec<LiveGatewayTransfer>,
}

// Media3's `DefaultBandwidthMeter` and `AdaptiveTrackSelection`, by which
// Android's player picks a quality: the median of recent transfers weighted by
// the square root of their size, and the part of it a quality may use.
const SPEED_WEIGHT: i32 = 2_000;
const SPEED_BYTES: i64 = 512 * 1024;
const SPEED_ELAPSED_MS: i64 = 2_000;
const SPEED_PERCENT: i64 = 70;

/// How long a transfer tells the network's speed for sure. Near live the
/// player asks only for segments still being produced, so no other may follow
/// it for long; behind live the gateway records one every few seconds.
const SPEED_AGE_MS: i64 = 30_000;

/// How long after the player last read recorded segments its choice of quality
/// stays limited. On an iPhone its choices follow about the last 20 s (#1624).
const MEMORY_READ_LIMIT_MS: i64 = 60_000;

/// How long a limit stays before another takes its place.
const PEAK_HELD_MS: i64 = 5_000;

/// Adds one transfer from the provider: `bytes` in `elapsed_ms`, over every
/// request that ran meanwhile, ended at `now_ms`. Leave out segments still
/// being produced ([`LiveGatewayPlaylist::Segments`]), which arrive at their
/// own bitrate. Without any time passed, they belong to the transfer that ended
/// at `now_ms`; when none did, they are not added, and the caller adds them
/// with the next.
#[export]
pub fn live_gateway_speed_add(
    speed: LiveGatewaySpeed,
    bytes: i64,
    elapsed_ms: i64,
    now_ms: i64,
) -> LiveGatewaySpeed {
    let mut transfers = speed.transfers;
    let (mut bytes, mut elapsed_ms) = (bytes, elapsed_ms);
    if bytes > 0
        && elapsed_ms == 0
        && let Some(last) = transfers.pop_if(|last| last.ended_ms == now_ms)
    {
        bytes = bytes.saturating_add(last.bytes);
        elapsed_ms = last.elapsed_ms;
    }
    if bytes <= 0 || elapsed_ms <= 0 {
        return LiveGatewaySpeed { transfers };
    }
    #[expect(
        clippy::cast_possible_truncation,
        reason = "at most the greatest weight"
    )]
    let weight = bytes.isqrt().clamp(1, i64::from(SPEED_WEIGHT)) as i32;
    transfers.push(LiveGatewayTransfer {
        weight,
        bytes,
        elapsed_ms,
        ended_ms: now_ms,
    });
    let mut excess = transfers
        .iter()
        .map(|transfer| transfer.weight)
        .sum::<i32>()
        - SPEED_WEIGHT;
    while excess > 0 {
        let oldest = &mut transfers[0];
        if oldest.weight <= excess {
            excess -= oldest.weight;
            transfers.remove(0);
        } else {
            oldest.weight -= excess;
            excess = 0;
        }
    }
    LiveGatewaySpeed { transfers }
}

/// The weighted median of the transfers' speeds; none when they are too few to
/// judge by.
fn median(mut transfers: Vec<LiveGatewayTransfer>) -> Option<i64> {
    let sum = |of: fn(&LiveGatewayTransfer) -> i64| transfers.iter().map(of).sum::<i64>();
    if sum(|transfer| transfer.bytes) < SPEED_BYTES
        && sum(|transfer| transfer.elapsed_ms) < SPEED_ELAPSED_MS
    {
        return None;
    }
    let rate = |transfer: &LiveGatewayTransfer| {
        transfer.bytes.saturating_mul(8_000) / transfer.elapsed_ms.max(1)
    };
    transfers.sort_by_key(rate);
    let total: i32 = transfers.iter().map(|transfer| transfer.weight).sum();
    let mut weight = 0;
    transfers
        .iter()
        .find(|transfer| {
            weight += transfer.weight;
            weight * 2 >= total
        })
        .map(rate)
}

/// A limit on the player's choice of quality.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveGatewayPeak {
    pub bits_per_second: i64,
    /// Since when it is this, on the host's clock.
    pub since_ms: i64,
    /// It comes from older transfers, for want of recent ones.
    pub dated: bool,
}

/// What [`live_gateway_peak_bit_rate`] goes by. Times are on the host's clock.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveGatewayPeakInput {
    pub speed: LiveGatewaySpeed,
    pub now_ms: i64,
    /// When the player last read a recorded segment; none if it never did.
    pub memory_read_ms: Option<i64>,
    /// When it last asked for a segment still being produced, which it does
    /// only near live; none if it never did.
    pub live_read_ms: Option<i64>,
    /// The last answer.
    pub peak: Option<LiveGatewayPeak>,
    /// The measured transfers still under way, if any (#1649).
    pub under_way: Option<LiveGatewayUnderWay>,
}

/// What the measured transfers still under way brought since the last one
/// ended, and over how long (#1649).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveGatewayUnderWay {
    pub bytes: i64,
    pub elapsed_ms: i64,
}

/// The peak bitrate the player may choose, or none for no limit. Segments
/// served from memory arrive far faster than the network brings new ones; the
/// player would take that for its connection, pick a quality the network does
/// not carry, and fall to the lowest once it is back near live (#1624).
/// Android's player does not count such reads. So while the player reads
/// recorded segments, and for at most a minute after, it is limited to what the
/// provider's own recent transfers carry.
///
/// Transfers still under way count once they have taken as long as the
/// speed needs ([`SPEED_ELAPSED_MS`]): on a slow connection a segment of a
/// high quality may take a minute, and the player would choose freely
/// meanwhile (#1649).
///
/// After steady playback near live there are none of those, so the last known
/// speed stands in. It may long be wrong, so it gives way as soon as enough was
/// measured anew, and once the player is back near live. Otherwise a limit
/// stays for at least 5 s before another replaces it.
#[export]
pub fn live_gateway_peak_bit_rate(input: LiveGatewayPeakInput) -> Option<LiveGatewayPeak> {
    let now_ms = input.now_ms;
    let read_ms = input
        .memory_read_ms
        .filter(|read| now_ms.saturating_sub(*read) < MEMORY_READ_LIMIT_MS)?;
    let transfers = input.speed.transfers;
    let mut recent = LiveGatewaySpeed {
        transfers: transfers
            .iter()
            .copied()
            .filter(|transfer| now_ms.saturating_sub(transfer.ended_ms) < SPEED_AGE_MS)
            .collect(),
    };
    if let Some(under_way) = input
        .under_way
        .filter(|under_way| under_way.elapsed_ms >= SPEED_ELAPSED_MS)
    {
        recent = live_gateway_speed_add(recent, under_way.bytes, under_way.elapsed_ms, now_ms);
    }
    let (speed, dated) = match median(recent.transfers) {
        Some(speed) => (speed, false),
        None if input.live_read_ms.is_none_or(|live| live <= read_ms) => (median(transfers)?, true),
        None => return None,
    };
    let held = input
        .peak
        .filter(|peak| peak.dated == dated && now_ms.saturating_sub(peak.since_ms) < PEAK_HELD_MS);
    Some(held.unwrap_or(LiveGatewayPeak {
        bits_per_second: (speed / 100 * SPEED_PERCENT).max(1),
        since_ms: now_ms,
        dated,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_speed_is_the_weighted_median_of_recent_transfers() {
        let peak = |speed: &LiveGatewaySpeed, now_ms, live_read_ms, peak| {
            live_gateway_peak_bit_rate(LiveGatewayPeakInput {
                speed: speed.clone(),
                now_ms,
                memory_read_ms: Some(now_ms),
                live_read_ms,
                peak,
                under_way: None,
            })
        };
        let bits = |peak: Option<LiveGatewayPeak>| peak.map(|peak| peak.bits_per_second);
        // Too little to judge by.
        let mut speed = live_gateway_speed_add(LiveGatewaySpeed::default(), 100_000, 100, 100);
        assert_eq!(peak(&speed, 100, None, None), None);
        speed = live_gateway_speed_add(speed, 1_000_000, 1_000, 1_100);
        assert_eq!(bits(peak(&speed, 1_100, None, None)), Some(5_600_000));
        // Old transfers make way for new ones.
        for at in 1..=4 {
            speed = live_gateway_speed_add(speed, 1_000_000, 4_000, 1_100 + at * 4_000);
        }
        let weight = |speed: &LiveGatewaySpeed| -> i32 {
            speed.transfers.iter().map(|transfer| transfer.weight).sum()
        };
        assert!(weight(&speed) <= SPEED_WEIGHT);
        assert_eq!(bits(peak(&speed, 17_100, None, None)), Some(1_400_000));
        // After steady playback near live the last known speed stands in, until
        // the player is back there or enough was measured anew.
        let now = 600_000;
        let dated = peak(&speed, now, Some(now - 1), None);
        assert!(dated.is_some_and(|peak| peak.dated && peak.bits_per_second == 1_400_000));
        assert_eq!(peak(&speed, now, Some(now + 1), dated), None);
        let little = live_gateway_speed_add(speed, 100_000, 10, now + 100);
        assert_eq!(peak(&little, now + 100, None, dated), dated);
        let fresh = live_gateway_speed_add(little, 1_000_000, 100, now + 200);
        let limit = peak(&fresh, now + 200, None, dated);
        assert!(limit.is_some_and(|peak| !peak.dated && peak.bits_per_second == 56_000_000));
        // It then stays a while.
        let slow = live_gateway_speed_add(fresh, 4_000_000, 8_000, now + 5_199);
        assert_eq!(peak(&slow, now + 5_199, None, limit), limit);
        assert_eq!(bits(peak(&slow, now + 5_200, None, limit)), Some(2_800_000));
    }

    #[test]
    fn a_long_transfer_under_way_counts_once_it_took_long_enough() {
        let peak = |under_way| {
            live_gateway_peak_bit_rate(LiveGatewayPeakInput {
                speed: LiveGatewaySpeed::default(),
                now_ms: 10_000,
                memory_read_ms: Some(10_000),
                live_read_ms: None,
                peak: None,
                under_way,
            })
        };
        assert_eq!(peak(None), None);
        let early = LiveGatewayUnderWay {
            bytes: 60_000,
            elapsed_ms: 1_999,
        };
        assert_eq!(peak(Some(early)), None);
        // About 260 kb/s, of which a quality may use 70 %.
        let slow = LiveGatewayUnderWay {
            bytes: 65_000,
            elapsed_ms: 2_000,
        };
        assert_eq!(
            peak(Some(slow)).map(|peak| peak.bits_per_second),
            Some(182_000)
        );
        assert!(peak(Some(slow)).is_some_and(|peak| !peak.dated));
    }

    #[test]
    fn only_a_request_that_may_still_succeed_is_made_again() {
        use LiveGatewayFailure as F;
        let retry = |failure, attempts| {
            live_gateway_retry_ms(MediaRetryRequest::Manifest, failure, attempts)
        };
        assert_eq!(retry(F::NoAnswer, 1), Some(0));
        assert_eq!(retry(F::Answered { http_status: 503 }, 6), Some(5_000));
        assert_eq!(retry(F::NoAnswer, 7), None);
        for failure in [
            F::Answered { http_status: 403 },
            F::Answered { http_status: 404 },
            F::PartialBody,
            F::TooLarge,
            F::NotAdmitted,
            F::Encrypted,
            F::Unsupported,
        ] {
            assert_eq!(retry(failure, 1), None, "{failure:?}");
        }
    }
}

/// How long a request must have gone unanswered, and how recently the player
/// left it, for the player's failure to name the provider (#1649).
const SILENT_WAITED_MS: i64 = 5_000;
const SILENT_LEFT_MS: i64 = 10_000;

/// A provider request without any of its answer yet: still waiting, or left by
/// the player.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveGatewaySilentRequest {
    pub request: LiveGatewayRequest,
    /// How long it had waited for an answer, until now or until the player
    /// left it.
    pub waited_ms: i64,
    /// How long ago the player left it; 0 while it still waits.
    pub left_ms_ago: i64,
}

/// What a feed whose player failed should name, when the gateway counted no
/// failure itself. A player that gives up on a provider that does not answer
/// leaves the gateway's request before the gateway's own time limit, so no
/// failure is counted for it. When one of the provider requests still waiting,
/// or left by the player shortly before, had waited a while without any of its
/// answer, the provider is named as Android's player names it (#1649), by the
/// one that waited longest; otherwise none, and the player's own error is used.
/// Requests the player leaves after a seek don't end a feed by themselves: this
/// only names a failure once the player failed.
#[export]
pub fn live_gateway_silent_failure(
    silent: Vec<LiveGatewaySilentRequest>,
    live: bool,
) -> Option<FeedFailure> {
    silent
        .into_iter()
        .filter(|silent| {
            silent.waited_ms >= SILENT_WAITED_MS && silent.left_ms_ago <= SILENT_LEFT_MS
        })
        .max_by_key(|silent| silent.waited_ms)
        .map(|silent| live_gateway_feed_failure(silent.request, LiveGatewayFailure::NoAnswer, live))
}

/// Target durations without a request for media after which a waiting player
/// has given up (#1743).
const STALL_TARGET_DURATIONS: i64 = 3;

/// What a gateway knows of its player for [`live_gateway_stalled`]: times on
/// one elapsed clock.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveGatewayStallInput {
    pub control: AvPlayerControlStatus,
    pub now_ms: i64,
    /// When the player last asked for an initialization or a segment; none
    /// before it did.
    pub media_asked_ms: Option<i64>,
    /// When the gateway last listed a newer segment; none when it does not
    /// follow the stream by itself.
    pub grew_ms: Option<i64>,
    pub target_duration_s: i32,
}

/// Whether a live player gave up without failing: it is asked to play and
/// waits for media (AVPlayer's `waitingToPlayAtSpecifiedRate`), yet has asked
/// for none for three target durations while newer segments were listed.
/// AVPlayer may do so once it dropped every variant (#1743); Android's player
/// fails instead, and the feed is retried. Then the feed ends with
/// [`live_gateway_stall_failure`].
#[export]
pub fn live_gateway_stalled(input: LiveGatewayStallInput) -> bool {
    let (Some(asked), Some(grew)) = (input.media_asked_ms, input.grew_ms) else {
        return false;
    };
    let wait_ms = i64::from(input.target_duration_s.max(1))
        .saturating_mul(1000)
        .saturating_mul(STALL_TARGET_DURATIONS);
    input.control == AvPlayerControlStatus::WaitingToPlay
        && grew > asked
        && input.now_ms.saturating_sub(asked) >= wait_ms
}

/// The failure of a live feed whose player gave up ([`live_gateway_stalled`]):
/// its live position could not be played, which a live feed retries.
#[export]
pub fn live_gateway_stall_failure() -> FeedFailure {
    FeedFailure::new(FeedFailureReason::LivePositionFailed)
}

#[cfg(test)]
mod stall_tests {
    use super::*;

    #[test]
    fn a_player_that_gave_up_on_a_silent_provider_names_it() {
        let silent = |request, waited_ms, left_ms_ago| LiveGatewaySilentRequest {
            request,
            waited_ms,
            left_ms_ago,
        };
        let segment = LiveGatewayRequest::Segment;
        let playlist = LiveGatewayRequest::Playlist;
        let named = |request| {
            Some(live_gateway_feed_failure(
                request,
                LiveGatewayFailure::NoAnswer,
                true,
            ))
        };
        assert_eq!(live_gateway_silent_failure(vec![], true), None);
        assert_eq!(
            live_gateway_silent_failure(vec![silent(segment, 4_999, 0)], true),
            None
        );
        assert_eq!(
            live_gateway_silent_failure(vec![silent(segment, 5_000, 10_001)], true),
            None
        );
        assert_eq!(
            live_gateway_silent_failure(vec![silent(segment, 5_000, 10_000)], true),
            named(segment)
        );
        // The one that waited longest, whichever was left last.
        assert_eq!(
            live_gateway_silent_failure(
                vec![silent(segment, 20_000, 3_000), silent(playlist, 6_000, 0)],
                true
            ),
            named(segment)
        );
    }

    fn waiting(asked: Option<i64>, grew: Option<i64>, now_ms: i64) -> LiveGatewayStallInput {
        LiveGatewayStallInput {
            control: AvPlayerControlStatus::WaitingToPlay,
            now_ms,
            media_asked_ms: asked,
            grew_ms: grew,
            target_duration_s: 2,
        }
    }

    #[test]
    fn a_player_that_waits_without_asking_while_the_stream_grows_gave_up() {
        assert!(live_gateway_stalled(waiting(
            Some(10_000),
            Some(12_000),
            16_000
        )));
        assert!(!live_gateway_stalled(waiting(
            Some(10_000),
            Some(12_000),
            15_999
        )));
        // The stream did not grow since it asked: the provider is late.
        assert!(!live_gateway_stalled(waiting(
            Some(10_000),
            Some(10_000),
            60_000
        )));
        // Before it asked for any, or without a gateway that follows the stream.
        assert!(!live_gateway_stalled(waiting(None, Some(12_000), 60_000)));
        assert!(!live_gateway_stalled(waiting(Some(10_000), None, 60_000)));
        for control in [
            AvPlayerControlStatus::Paused,
            AvPlayerControlStatus::Playing,
        ] {
            assert!(!live_gateway_stalled(LiveGatewayStallInput {
                control,
                ..waiting(Some(10_000), Some(12_000), 60_000)
            }));
        }
        // A target duration of at least 1 s.
        assert!(live_gateway_stalled(LiveGatewayStallInput {
            target_duration_s: 0,
            ..waiting(Some(10_000), Some(12_000), 13_000)
        }));
    }

    #[test]
    fn a_player_that_gave_up_is_retried_as_live() {
        let failure = live_gateway_stall_failure();
        assert_eq!(failure.reason, FeedFailureReason::LivePositionFailed);
        assert_eq!(failure.http_status, None);
    }
}
