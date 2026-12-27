//! The rules of a live feed's in-memory rewind buffer (#568, #618, #711),
//! from Android's `NativeLiveSegmentCache.kt` and
//! `NativeRecordedRenditionSelection.kt`. The host keeps the bodies (never
//! written, exported or logged), its declared-segment index and its
//! recording queue; these rules say which rendition is recorded, when a
//! segment is due for recording, how far back history is kept and which
//! bodies go first over the byte cap.

use crate::export;
use crate::timing::{LIVE_REWIND_MAX_BYTES, live_rewind_span_ms};

/// A segment this close to leaving the provider's window is fetched by the
/// cache if the player has not fetched it yet.
const RECORD_MARGIN_MS: i64 = 30_000;
/// Recordings at a time, so one slow response does not hold the queue past
/// a short window.
const RECORDING_THREADS: i32 = 2;
/// The player stays on the recorded rendition from this far inside the
/// start of the provider's window.
const RECORDED_RENDITION_MARGIN_MS: i64 = 10_000;

/// A DASH period's own ID as the rewind buffer keys it: 1 to 256 UTF-16
/// code units, or none.
#[export]
pub fn dash_period_id(id: Option<String>) -> Option<String> {
    id.filter(|id| (1..=256).contains(&id.encode_utf16().count()))
}

/// The key the rewind buffer files a DASH period's segments under: its own
/// ID ([`dash_period_id`]), or `start:` and its start in milliseconds.
#[export]
pub fn dash_period_key(id: Option<String>, start_ms: i64) -> String {
    dash_period_id(id).unwrap_or_else(|| format!("start:{start_ms}"))
}

/// The rewind buffer's fixed limits.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveCacheLimits {
    /// Bytes of bodies one feed keeps.
    pub max_bytes: i64,
    /// How close to leaving the provider's window a segment is recorded.
    pub record_margin_ms: i64,
    /// Recordings in flight at a time.
    pub recording_threads: i32,
}

/// The rewind buffer's fixed limits.
#[export]
pub fn live_cache_limits() -> LiveCacheLimits {
    LiveCacheLimits {
        max_bytes: LIVE_REWIND_MAX_BYTES,
        record_margin_ms: RECORD_MARGIN_MS,
        recording_threads: RECORDING_THREADS,
    }
}

/// The bytes of bodies one feed keeps on a device whose system ends an app
/// that uses too much memory (iOS): the usual [`LiveCacheLimits::max_bytes`],
/// but no more than a quarter of what the app may still use when the feed
/// starts, so that two feeds leave it half. `available_bytes` is none when it
/// is unknown.
#[export]
pub fn live_cache_available_bytes(available_bytes: Option<i64>) -> i64 {
    available_bytes.map_or(LIVE_REWIND_MAX_BYTES, |available| {
        (available.max(0) / 4).min(LIVE_REWIND_MAX_BYTES)
    })
}

/// A rendition by its representation (or media playlist) id and bandwidth.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveRendition {
    pub id: String,
    pub bandwidth: i32,
}

/// The rendition the cache records for one adaptation set of one period:
/// the one whose playlist the player refreshed last when it is among them
/// (HLS); else the one the player is using, or in another period the
/// closest bandwidth to it. `candidates` are the declared segments'
/// renditions in the host's order; a later bandwidth for the same id wins.
#[export]
pub fn live_cache_rendition(
    candidates: Vec<LiveRendition>,
    refreshed: Option<String>,
    active: Option<LiveRendition>,
) -> Option<String> {
    if candidates.is_empty() {
        return None;
    }
    if let Some(refreshed) = refreshed
        && candidates.iter().any(|candidate| candidate.id == refreshed)
    {
        return Some(refreshed);
    }
    let active = active?;
    // Distinct ids in first-seen order, each with its last bandwidth.
    let mut renditions: Vec<(String, i32)> = Vec::new();
    for candidate in candidates {
        match renditions.iter_mut().find(|(id, _)| *id == candidate.id) {
            Some(existing) => existing.1 = candidate.bandwidth,
            None => renditions.push((candidate.id, candidate.bandwidth)),
        }
    }
    if renditions.iter().any(|(id, _)| *id == active.id) {
        return Some(active.id);
    }
    closest(
        renditions.iter().map(|(_, bandwidth)| Some(*bandwidth)),
        active.bandwidth,
    )
    .map(|index| renditions[index].0.clone())
}

/// The first of the smallest bandwidth distances.
fn closest(bandwidths: impl Iterator<Item = Option<i32>>, target: i32) -> Option<usize> {
    bandwidths
        .enumerate()
        .filter_map(|(index, bandwidth)| {
            bandwidth.map(|bandwidth| (index, (i64::from(bandwidth) - i64::from(target)).abs()))
        })
        .min_by_key(|(_, distance)| *distance)
        .map(|(index, _)| index)
}

/// One format of a player's track group: its id, if any, and its bitrate
/// (negative when unknown).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LiveTrackFormat {
    pub id: Option<String>,
    pub bitrate: i32,
}

/// The one format of a group the player may use while pinned to the
/// recorded rendition (#711), by index: the recorded representation itself,
/// or in another period (an ad break) the closest bitrate, the rule the
/// cache records by.
#[export]
pub fn live_recorded_format(formats: Vec<LiveTrackFormat>, recorded: LiveRendition) -> Option<i32> {
    let index = formats
        .iter()
        .position(|format| format.id.as_deref() == Some(recorded.id.as_str()))
        .or_else(|| {
            closest(
                formats.iter().map(|format| Some(format.bitrate)),
                recorded.bandwidth,
            )
        })?;
    i32::try_from(index).ok()
}

/// Whether the player stays on the recorded rendition (#711): while the feed
/// plays older than, or within 10 s of, the start of the provider's window.
/// Near live, adaptive selection is free.
#[export]
pub fn live_recorded_rendition_pinned(provider_window_ms: i64, behind_live_ms: i64) -> bool {
    provider_window_ms > 0
        && behind_live_ms > provider_window_ms.saturating_sub(RECORDED_RENDITION_MARGIN_MS)
}

/// The newest end a declared media segment may have and still be recorded
/// now (#618): just before it would leave the provider's window, or a
/// quarter of a short window after it entered, so a player near live has
/// fetched it already and the queue has the rest of the window to catch up.
/// The provider's window behind the starting point is backfilled the same way.
#[export]
pub fn live_cache_record_due_ms(
    newest_end_ms: i64,
    provider_window_ms: i64,
    record_margin_ms: i64,
) -> i64 {
    let window = provider_window_ms.max(0);
    newest_end_ms
        .saturating_sub(window)
        .saturating_add(record_margin_ms.min(window * 3 / 4))
}

/// The content time before which media segments leave the buffer: the
/// newest declared media's end less the rewind span; none before any media
/// was declared.
#[export]
pub fn live_cache_horizon_ms(
    newest_end_ms: Option<i64>,
    provider_window_ms: i64,
    behind_live_ms: i64,
) -> Option<i64> {
    newest_end_ms.map(|newest| {
        newest.saturating_sub(live_rewind_span_ms(provider_window_ms, behind_live_ms))
    })
}

/// One cached body, for eviction over the byte cap: its size and, for a
/// media segment, its declared content start. Initialization segments
/// (none) are small and needed by every retained media segment of their
/// rendition, so they stay.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LiveCachedBody {
    pub bytes: i64,
    pub media_start_ms: Option<i64>,
}

/// The bodies to drop, by index, to bring `stored_bytes` within `max_bytes`:
/// the oldest media by content time first, not by arrival, since backfill
/// records older segments after newer ones (#618). Equal starts keep the
/// host's order.
#[export]
pub fn live_cache_byte_evictions(
    bodies: Vec<LiveCachedBody>,
    stored_bytes: i64,
    max_bytes: i64,
) -> Vec<i32> {
    let mut media: Vec<(usize, i64, i64)> = bodies
        .iter()
        .enumerate()
        .filter_map(|(index, body)| body.media_start_ms.map(|start| (index, start, body.bytes)))
        .collect();
    media.sort_by_key(|(_, start, _)| *start);
    let mut stored = stored_bytes;
    let mut evicted = Vec::new();
    for (index, _, bytes) in media {
        if stored <= max_bytes {
            break;
        }
        stored = stored.saturating_sub(bytes);
        evicted.push(index as i32);
    }
    evicted
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rendition(id: &str, bandwidth: i32) -> LiveRendition {
        LiveRendition {
            id: id.into(),
            bandwidth,
        }
    }

    #[test]
    fn the_refreshed_rendition_wins_then_the_active_then_the_closest() {
        let candidates = vec![rendition("a", 1_000), rendition("b", 3_000)];
        assert_eq!(
            live_cache_rendition(
                candidates.clone(),
                Some("b".into()),
                Some(rendition("a", 1_000))
            ),
            Some("b".into())
        );
        assert_eq!(
            live_cache_rendition(
                candidates.clone(),
                Some("c".into()),
                Some(rendition("a", 1_000))
            ),
            Some("a".into())
        );
        assert_eq!(
            live_cache_rendition(candidates.clone(), None, Some(rendition("x", 2_600))),
            Some("b".into())
        );
        assert_eq!(live_cache_rendition(candidates, None, None), None);
    }
}
