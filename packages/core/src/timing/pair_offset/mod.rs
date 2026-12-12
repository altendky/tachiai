//! Remembered pair offsets (#897): the saved preference and its identity,
//! timeline continuity witnesses, clock points and the observers that keep an
//! applied offset honest.

use super::sha256::{hex_digest, length_prefixed, valid_hex_key};
use super::{CatalogIdentity, PlaybackKind, PlaybackSpeed, TimingSample};
use crate::export;

mod observers;
mod restore;
mod run;
mod session;
mod timeline;

pub use observers::*;
pub use restore::*;
pub use run::*;
pub use session::*;
pub use timeline::*;

/// A bounded user preference, not a measured synchronization result: one day
/// covers live latency and replay alignment.
pub const MAX_PAIR_OFFSET_MS: i64 = 24 * 60 * 60 * 1_000;

pub(crate) fn in_offset_range(value: i64) -> bool {
    (-MAX_PAIR_OFFSET_MS..=MAX_PAIR_OFFSET_MS).contains(&value)
}

/// The most samples an HLS continuity witness keeps.
pub const MAX_TIMELINE_SAMPLES: i64 = 8;

/// One HLS media segment's manifest scalars: media sequence, program start
/// time, duration and discontinuity sequence. Private continuity inputs:
/// hosts must not log them.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HlsTimelineSample {
    pub sequence: i64,
    pub start_time_ms: i64,
    pub duration_ms: i64,
    pub discontinuity: i64,
}

/// Bounded manifest evidence that a feed's timeline continued, never provider
/// identity or playback authority. Hosts must not log it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TimelineEvidence {
    Dash {
        availability_start_time_ms: i64,
        period_start_ms: i64,
    },
    /// Up to [`MAX_TIMELINE_SAMPLES`] samples in increasing sequence order.
    Hls {
        samples: Vec<HlsTimelineSample>,
    },
    Replay {
        duration_ms: i64,
    },
}

/// Whether two witnesses seem to describe one continuing timeline.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimelineConsistency {
    Consistent,
    Changed,
    Unknown,
}

fn valid_samples(samples: &[HlsTimelineSample]) -> bool {
    (1..=MAX_TIMELINE_SAMPLES as usize).contains(&samples.len())
        && samples
            .windows(2)
            .all(|pair| pair[0].sequence < pair[1].sequence)
}

/// `Consistent` means "seems consistent", not a verified stream or content
/// version; the host separately binds the configured public resource. HLS
/// witnesses must overlap: without a shared segment the answer is unknown,
/// even if independent timestamps appear continuous.
#[export]
pub fn compare_timeline_evidence(
    saved: Option<TimelineEvidence>,
    current: Option<TimelineEvidence>,
) -> TimelineConsistency {
    use TimelineConsistency::*;
    use TimelineEvidence::*;
    let changed_unless = |same: bool| if same { Consistent } else { Changed };
    match (saved, current) {
        (Some(saved @ Dash { .. }), Some(current @ Dash { .. })) => {
            changed_unless(saved == current)
        }
        (
            Some(Replay { duration_ms: saved }),
            Some(Replay {
                duration_ms: current,
            }),
        ) => changed_unless(saved == current),
        (Some(Hls { samples: saved }), Some(Hls { samples: current })) => {
            if !valid_samples(&saved) || !valid_samples(&current) {
                return Unknown;
            }
            let (Some(last_saved), Some(last_current)) = (saved.last(), current.last()) else {
                return Unknown;
            };
            if last_current.sequence < last_saved.sequence
                || last_current.discontinuity != last_saved.discontinuity
            {
                return Changed;
            }
            let overlap: Vec<(&HlsTimelineSample, &HlsTimelineSample)> = current
                .iter()
                .filter_map(|sample| {
                    saved
                        .iter()
                        .find(|before| before.sequence == sample.sequence)
                        .map(|before| (before, sample))
                })
                .collect();
            if overlap.iter().any(|(before, after)| before != after) {
                Changed
            } else if overlap.is_empty() {
                Unknown
            } else {
                Consistent
            }
        }
        _ => Unknown,
    }
}

/// A user-marked event in each feed, on each feed's own clock (`a_ms`,
/// `b_ms`, nonnegative), with each feed's continuity witness, and the manual
/// adjustment since (`residual_ms`, within [`MAX_PAIR_OFFSET_MS`]).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetCorrespondence {
    pub a_ms: i64,
    pub b_ms: i64,
    pub a_live: bool,
    pub b_live: bool,
    pub a_timeline: Option<TimelineEvidence>,
    pub b_timeline: Option<TimelineEvidence>,
    pub residual_ms: i64,
}

impl PairOffsetCorrespondence {
    /// With a new residual, if it stays within range.
    pub(crate) fn with_residual(&self, residual_ms: i64) -> Option<Self> {
        in_offset_range(residual_ms).then(|| Self {
            residual_ms,
            ..self.clone()
        })
    }
}

/// A pair's saved offset (A relative to B, positive: A later), whether it is
/// applied, and an optional marked correspondence.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetPreference {
    pub offset_ms: i64,
    pub enabled: bool,
    pub correspondence: Option<PairOffsetCorrespondence>,
}

/// One selected feed of a pair, for its durable offset identity.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairFeedIdentity {
    pub instance_id: String,
    pub resource: CatalogIdentity,
    pub playback: PlaybackKind,
}

/// A pair's durable offset key (`digest`, a hash only) and whether its feeds
/// are stored in reversed order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetIdentity {
    pub digest: String,
    pub reversed: bool,
}

fn feed_bytes(feed: &PairFeedIdentity) -> Vec<u8> {
    let playback: &[u8] = match feed.playback {
        PlaybackKind::Live => b"LIVE",
        PlaybackKind::Replay => b"REPLAY",
    };
    length_prefixed([
        feed.instance_id.as_bytes(),
        feed.resource.provider_id.as_bytes(),
        feed.resource.kind.as_bytes(),
        feed.resource.identity.as_bytes(),
        feed.resource.intent.as_bytes(),
        playback,
    ])
}

/// The identity of a pair's saved offset: a hash of both feeds in a canonical
/// order, so swapping A and B finds the same record (reversed). Identical
/// feeds keep A/B order. Titles, local item ids, routes, authorization and
/// signed sources never contribute.
#[export]
pub fn pair_offset_identity(a: PairFeedIdentity, b: PairFeedIdentity) -> PairOffsetIdentity {
    let a = feed_bytes(&a);
    let b = feed_bytes(&b);
    // Unsigned bytes, then length: slice ordering.
    let reversed = a > b;
    let (first, second) = if reversed { (&b, &a) } else { (&a, &b) };
    PairOffsetIdentity {
        digest: hex_digest(&length_prefixed([
            b"tachiai:pair-offset:v1".as_slice(),
            first,
            second,
        ])),
        reversed,
    }
}

/// Whether a stored key has the form of a pair offset key.
#[export]
pub fn valid_pair_offset_key(candidate: String) -> bool {
    valid_hex_key(&candidate)
}

/// An offset between display (A/B) and stored orientation; the same both ways.
#[export]
pub fn pair_offset_orient_offset(offset_ms: i64, reversed: bool) -> Option<i64> {
    if reversed {
        offset_ms.checked_neg()
    } else {
        Some(offset_ms)
    }
}

/// A preference between display and stored orientation: a reversed pair
/// negates the offset and residual and swaps the marked feeds.
#[export]
pub fn pair_offset_orient(
    preference: PairOffsetPreference,
    reversed: bool,
) -> Option<PairOffsetPreference> {
    let offset_ms = pair_offset_orient_offset(preference.offset_ms, reversed)?;
    let correspondence = match preference.correspondence {
        Some(saved) if reversed => Some(PairOffsetCorrespondence {
            a_ms: saved.b_ms,
            b_ms: saved.a_ms,
            a_live: saved.b_live,
            b_live: saved.a_live,
            a_timeline: saved.b_timeline,
            b_timeline: saved.a_timeline,
            residual_ms: pair_offset_orient_offset(saved.residual_ms, true)?,
        }),
        other => other,
    };
    Some(PairOffsetPreference {
        offset_ms,
        enabled: preference.enabled,
        correspondence,
    })
}

/// One feed's playing clock on a monotonic sample timeline: a live feed's
/// distance behind live (`live_offset`: from the player's continuous live
/// offset rather than its window's end), a replay's position.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairOffsetClockPoint {
    pub clock_ms: i64,
    pub sliding: bool,
    pub live_offset: bool,
}

/// A feed's clock point at `now_ms`, only while it plainly plays: ready,
/// playing as requested, at normal speed, outside advertisements, at a
/// nonnegative position. A live window prefers the continuous live offset;
/// otherwise its distance behind the window's end, which saws by up to one
/// refresh interval.
#[export]
pub fn pair_offset_clock_point(
    sample: Option<TimingSample>,
    now_ms: i64,
) -> Option<PairOffsetClockPoint> {
    let sample = sample?;
    if now_ms < 0
        || !sample.ready
        || sample.playing_ad
        || !sample.playing
        || !sample.play_requested
        || sample.speed != PlaybackSpeed::Normal
    {
        return None;
    }
    let position = sample.position_ms.filter(|position| *position >= 0)?;
    let sliding = sample.sliding();
    let live_offset = sample.live_offset_ms.filter(|_| sample.live);
    let clock_ms = if let Some(offset) = live_offset {
        now_ms.checked_sub(offset)?
    } else if sliding {
        let duration = sample
            .duration_ms
            .filter(|duration| *duration > 0 && position <= *duration)?;
        now_ms.checked_sub(duration.checked_sub(position)?)?
    } else {
        position
    };
    Some(PairOffsetClockPoint {
        clock_ms,
        sliding,
        live_offset: live_offset.is_some(),
    })
}

/// The movement that restores a saved A/B relationship (positive advances A
/// relative to B), when both feeds' clock kinds are unchanged and the result
/// is within [`MAX_PAIR_OFFSET_MS`].
#[export]
pub fn pair_offset_restore_delta_ms(
    saved_a: PairOffsetClockPoint,
    saved_b: PairOffsetClockPoint,
    a: PairOffsetClockPoint,
    b: PairOffsetClockPoint,
) -> Option<i64> {
    if a.sliding != saved_a.sliding
        || b.sliding != saved_b.sliding
        || a.live_offset != saved_a.live_offset
        || b.live_offset != saved_b.live_offset
    {
        return None;
    }
    let progress_b = b.clock_ms.checked_sub(saved_b.clock_ms)?;
    let progress_a = a.clock_ms.checked_sub(saved_a.clock_ms)?;
    progress_b
        .checked_sub(progress_a)
        .filter(|delta| in_offset_range(*delta))
}

/// The last playing relationship of both feeds, a session-only fallback when
/// timeline continuity cannot be verified.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairOffsetRetryReference {
    pub a: PairOffsetClockPoint,
    pub b: PairOffsetClockPoint,
    pub sampled_ms: i64,
}

/// Something that happened to the retry estimate.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetRetryEvent {
    /// An accepted timing edit supersedes the remembered relationship.
    Clear,
    /// Remember both feeds' relationship, if both plainly play.
    Remember {
        a: Option<TimingSample>,
        b: Option<TimingSample>,
        now_ms: i64,
    },
    /// The movement restoring the remembered relationship (the outcome).
    Correction {
        a: Option<TimingSample>,
        b: Option<TimingSample>,
        now_ms: i64,
    },
}

/// The new reference and each event's correction (`None` but for corrections).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetRetryUpdate {
    pub state: Option<PairOffsetRetryReference>,
    pub outcomes: Vec<Option<i64>>,
}

/// Remember a settled, enabled relationship while both feeds play, and later
/// give the movement restoring it. Live clocks use distance behind live and a
/// monotonic sample time; unrelated provider timestamps are never subtracted.
#[export]
pub fn pair_offset_retry_apply(
    state: Option<PairOffsetRetryReference>,
    events: Vec<PairOffsetRetryEvent>,
) -> PairOffsetRetryUpdate {
    let mut state = state;
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            PairOffsetRetryEvent::Clear => {
                state = None;
                None
            }
            PairOffsetRetryEvent::Remember { a, b, now_ms } => {
                if let (Some(a), Some(b)) = (
                    pair_offset_clock_point(a, now_ms),
                    pair_offset_clock_point(b, now_ms),
                ) {
                    state = Some(PairOffsetRetryReference {
                        a,
                        b,
                        sampled_ms: now_ms,
                    });
                }
                None
            }
            PairOffsetRetryEvent::Correction { a, b, now_ms } => {
                let saved = state.filter(|saved| now_ms >= saved.sampled_ms)?;
                let a = pair_offset_clock_point(a, now_ms)?;
                let b = pair_offset_clock_point(b, now_ms)?;
                pair_offset_restore_delta_ms(saved.a, saved.b, a, b)
            }
        })
        .collect();
    PairOffsetRetryUpdate { state, outcomes }
}
