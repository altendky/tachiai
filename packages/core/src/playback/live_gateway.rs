//! The rules of an app's own live gateway (#1630): a server inside the app
//! between a system player and one live Twitch feed. AVPlayer gives its host
//! no say in the requests it makes, so on the iPhone the gateway makes them
//! instead, with Android's admission, limits, retries and failures, and serves
//! the rewind buffer's recorded history ([`super::hls_recorder_rewrite`]).
//! The host moves bytes and resolves references; what it serves, what it asks
//! for again and when the feed fails is decided here.
//!
//! Addresses and references are the provider's: never log them.

use super::hls_admission::{HlsPlaylistAdmission, hls_lines, hls_playlist_admission};
use super::hls_gateway::{HlsReferenceKind, hls_playlist_references, hls_replace_references};
use super::hls_recorder::{
    HlsRecorderInput, HlsRecorderPublish, HlsRecorderRefresh, HlsRecorderState,
    hls_recorder_references, hls_recorder_rewrite,
};
use super::tuning::native_player_tuning;
use crate::export;
use crate::feed::{
    FeedFailure, FeedFailureLatchEvent, FeedFailureLatchSlot, FeedFailureReason,
    MediaAttemptOutcome, MediaRetryRequest, PlayerFailure, PlayerFailureCategory,
    ProviderMediaEvent, feed_failure_http_status, feed_failure_latch_apply, media_retry_delay_ms,
    media_retry_gave_up_reason, provider_media_failure_reason,
};
use crate::twitch_low_latency_playlist;

const TARGET_DURATION: &str = "#EXT-X-TARGETDURATION:";
const MEDIA_SEQUENCE: &str = "#EXT-X-MEDIA-SEQUENCE:";
const SEGMENT_INFO: &str = "#EXTINF:";

/// Tags playback does not need, whose addresses the player would ask for
/// itself: trick-play renditions, session data, steering and other renditions'
/// reports. `#EXT-X-KEY:` is only `METHOD=NONE` once the playlist was
/// admitted.
const DROPPED: [&str; 5] = [
    "#EXT-X-KEY:",
    "#EXT-X-I-FRAME-STREAM-INF:",
    "#EXT-X-SESSION-DATA:",
    "#EXT-X-CONTENT-STEERING:",
    "#EXT-X-RENDITION-REPORT:",
];
/// `#EXT-X-DATERANGE` attributes that name an interstitial to load. Android's
/// player loads none.
const INTERSTITIAL: [&str; 2] = ["X-ASSET-URI=", "X-ASSET-LIST="];

fn dropped(line: &str) -> bool {
    DROPPED.iter().any(|tag| line.starts_with(tag))
        || (line.starts_with("#EXT-X-DATERANGE:")
            && INTERSTITIAL.iter().any(|name| line.contains(name)))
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

/// The failure a live feed shows when its gateway gives up on a request: what
/// Android's feed remembers of the same events, from the request's own
/// observation to its player's failure.
#[export]
pub fn live_gateway_feed_failure(failure: LiveGatewayFailure) -> FeedFailure {
    use LiveGatewayFailure as F;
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
            category: PlayerFailureCategory::IoUnspecified,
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

/// What the gateway does with a playlist the provider sent.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum LiveGatewayPlaylist {
    /// It is not served, and the feed fails.
    Refused { failure: LiveGatewayFailure },
    /// The renditions' playlists: serve `text` with each of `references`
    /// replaced ([`hls_replace_references`]).
    Renditions {
        text: String,
        references: Vec<String>,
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

/// What the gateway does with a live Twitch playlist: encrypted and
/// unsupported ones are refused as on Android, and Twitch's low-latency hints
/// become segments ([`twitch_low_latency_playlist`]). Tags the player would
/// load more from and does not need are dropped.
#[export]
pub fn live_gateway_playlist(text: String) -> LiveGatewayPlaylist {
    let refused = |failure| LiveGatewayPlaylist::Refused { failure };
    match hls_playlist_admission(text.clone()) {
        HlsPlaylistAdmission::Accepted => {}
        HlsPlaylistAdmission::NotPlaylist => return refused(LiveGatewayFailure::Unsupported),
        HlsPlaylistAdmission::Encrypted => return refused(LiveGatewayFailure::Encrypted),
    }
    let kept: Vec<&str> = hls_lines(&text)
        .into_iter()
        .filter(|line| !dropped(line))
        .collect();
    let mut kept = kept.join("\n");
    kept.push('\n');
    let Some(provided) = hls_playlist_references(kept.clone()) else {
        return refused(LiveGatewayFailure::Unsupported);
    };
    if provided.kind == HlsReferenceKind::Playlists {
        return LiveGatewayPlaylist::Renditions {
            text: kept,
            references: provided.references,
        };
    }
    let text = twitch_low_latency_playlist(kept);
    let Some(found) = hls_playlist_references(text.clone()) else {
        return refused(LiveGatewayFailure::Unsupported);
    };
    let producing = found.references.len() - provided.references.len();
    LiveGatewayPlaylist::Segments {
        text,
        references: found.references,
        producing: i32::try_from(producing).unwrap_or(i32::MAX),
    }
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

/// A name the gateway gives the player for a segment, and the address it
/// stands for now.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveGatewaySegment {
    pub name: String,
    pub uri: String,
}

/// What the gateway serves for a refresh. The state always carries on.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveGatewayListing {
    pub state: LiveGatewayState,
    /// The playlist for the player; none when it cannot be served
    /// ([`LiveGatewayFailure::Unsupported`]).
    pub text: Option<String>,
    /// Every listed segment, in order.
    pub segments: Vec<LiveGatewaySegment>,
    /// What to publish to the cache, if the recorder took the playlist.
    pub publish: Option<HlsRecorderPublish>,
    pub refresh: Option<HlsRecorderRefresh>,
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
/// - A playlist of another shape, such as one that ended, has no recorded
///   history and is the provider's, as on Android.
#[export]
pub fn live_gateway_listing(input: LiveGatewayListingInput) -> LiveGatewayListing {
    let LiveGatewayState {
        mut recorder,
        mut target_duration_s,
    } = input.state;
    let mut text = input.text;
    let mut publish = None;
    let mut refresh = None;
    if hls_recorder_references(text.clone()).is_some() {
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
    let numbered: Vec<(i64, String)> = match &publish {
        Some(publish) => publish
            .segments
            .iter()
            .map(|segment| (segment.sequence, segment.uri.clone()))
            .collect(),
        None => (first_sequence(&text)..).zip(input.uris).collect(),
    };
    let segments: Vec<LiveGatewaySegment> = numbered
        .into_iter()
        .map(|(sequence, uri)| LiveGatewaySegment {
            name: format!("s{}-{sequence}.ts", input.playlist),
            uri,
        })
        .collect();
    target_duration_s = target_duration_s.max(longest_segment_s(&text));
    let served = hls_replace_references(
        with_target_duration(&text, target_duration_s),
        segments
            .iter()
            .map(|segment| format!("{}{}", input.base, segment.name))
            .collect(),
    )
    .filter(|served| {
        served.encode_utf16().count() <= native_player_tuning().playlist_max_chars as usize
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
    }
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
        .filter_map(|info| {
            info.split(',')
                .next()
                .and_then(|value| value.trim().parse::<f64>().ok())
        })
        .filter(|seconds| (0.0..=3_600.0).contains(seconds))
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
    pub bits_per_second: i64,
}

/// The speed a feed's provider requests were measured at. Start with the
/// empty one.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct LiveGatewaySpeed {
    /// Oldest first.
    pub transfers: Vec<LiveGatewayTransfer>,
    pub bytes: i64,
    pub elapsed_ms: i64,
}

// Media3's `DefaultBandwidthMeter` and `AdaptiveTrackSelection`, by which
// Android's player picks a quality: the median of recent transfers weighted by
// the square root of their size, and the part of it a quality may use.
const SPEED_WEIGHT: i32 = 2_000;
const SPEED_BYTES: i64 = 512 * 1024;
const SPEED_ELAPSED_MS: i64 = 2_000;
const SPEED_PERCENT: i64 = 70;

/// How long after the player last read recorded segments its choice of quality
/// stays limited. On an iPhone its choices follow about the last 20 s (#1624).
const MEMORY_READ_LIMIT_MS: i64 = 60_000;

/// Adds one transfer from the provider: `bytes` in `elapsed_ms`, over every
/// request that ran meanwhile. Leave out segments still being produced
/// ([`LiveGatewayPlaylist::Segments`]), which arrive at their own bitrate.
#[export]
pub fn live_gateway_speed_add(
    speed: LiveGatewaySpeed,
    bytes: i64,
    elapsed_ms: i64,
) -> LiveGatewaySpeed {
    let mut speed = speed;
    if bytes <= 0 || elapsed_ms <= 0 {
        return speed;
    }
    speed.bytes = speed.bytes.saturating_add(bytes);
    speed.elapsed_ms = speed.elapsed_ms.saturating_add(elapsed_ms);
    #[expect(
        clippy::cast_possible_truncation,
        reason = "at most the greatest weight"
    )]
    let weight = bytes.isqrt().clamp(1, i64::from(SPEED_WEIGHT)) as i32;
    speed.transfers.push(LiveGatewayTransfer {
        weight,
        bits_per_second: bytes.saturating_mul(8_000) / elapsed_ms,
    });
    let mut excess = speed
        .transfers
        .iter()
        .map(|transfer| transfer.weight)
        .sum::<i32>()
        - SPEED_WEIGHT;
    while excess > 0 {
        let oldest = &mut speed.transfers[0];
        if oldest.weight <= excess {
            excess -= oldest.weight;
            speed.transfers.remove(0);
        } else {
            oldest.weight -= excess;
            excess = 0;
        }
    }
    speed
}

/// The peak bitrate the player may choose, or none for no limit. Segments
/// served from memory arrive far faster than the network brings new ones; the
/// player would take that for its connection, pick a quality the network does
/// not carry, and fall to the lowest once it is back near live (#1624).
/// Android's player does not count such reads. So while the player reads
/// recorded segments, and for a minute after (`since_memory_read_ms`; none if
/// it never did), it is limited to what the provider's own transfers carry.
#[export]
pub fn live_gateway_peak_bit_rate(
    speed: LiveGatewaySpeed,
    since_memory_read_ms: Option<i64>,
) -> Option<i64> {
    since_memory_read_ms.filter(|since| *since < MEMORY_READ_LIMIT_MS)?;
    if speed.bytes < SPEED_BYTES && speed.elapsed_ms < SPEED_ELAPSED_MS {
        return None;
    }
    let mut transfers = speed.transfers;
    transfers.sort_by_key(|transfer| transfer.bits_per_second);
    let total: i32 = transfers.iter().map(|transfer| transfer.weight).sum();
    let mut weight = 0;
    transfers
        .iter()
        .find(|transfer| {
            weight += transfer.weight;
            weight * 2 >= total
        })
        .map(|transfer| (transfer.bits_per_second / 100 * SPEED_PERCENT).max(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_speed_is_the_weighted_median_of_recent_transfers() {
        let add = |speed, bytes, elapsed| live_gateway_speed_add(speed, bytes, elapsed);
        let mut speed = LiveGatewaySpeed::default();
        // Too little to judge by.
        speed = add(speed, 100_000, 100);
        assert_eq!(live_gateway_peak_bit_rate(speed.clone(), Some(0)), None);
        speed = add(speed, 1_000_000, 1_000);
        assert_eq!(
            live_gateway_peak_bit_rate(speed.clone(), Some(0)),
            Some(5_600_000)
        );
        // Old transfers make way for new ones.
        for _ in 0..4 {
            speed = add(speed, 1_000_000, 4_000);
        }
        assert!(
            speed
                .transfers
                .iter()
                .map(|transfer| transfer.weight)
                .sum::<i32>()
                <= SPEED_WEIGHT
        );
        assert_eq!(
            live_gateway_peak_bit_rate(speed.clone(), Some(59_999)),
            Some(1_400_000)
        );
        assert_eq!(
            live_gateway_peak_bit_rate(speed.clone(), Some(60_000)),
            None
        );
        assert_eq!(live_gateway_peak_bit_rate(speed, None), None);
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
