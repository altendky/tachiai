//! A saved marked correspondence checked against the feeds now playing
//! (#1377, Android's `checkPairOffsetTimeline`). This compares clock mappings,
//! never video or audio content or a displayed frame. The saved event can be
//! outside the current seek window: only the correction's own targets are
//! checked later, by the ordinary seek transaction.

use super::{
    PairOffsetCorrespondence, TimelineConsistency, TimelineEvidence, compare_timeline_evidence,
    in_offset_range,
};
use crate::{TimingSample, event_mark_offset_ms, export};

/// Whether the saved correspondence still describes these feeds and, when it
/// seems to, the correction that restores it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairOffsetTimelineCheck {
    pub consistency: TimelineConsistency,
    /// Only when consistent: how much to move A relative to B (positive
    /// advances A), within the pair offset range.
    pub correction_ms: Option<i64>,
}

const fn check(consistency: TimelineConsistency) -> PairOffsetTimelineCheck {
    PairOffsetTimelineCheck {
        consistency,
        correction_ms: None,
    }
}

/// A feed whose clock kind (live or replay) differs from the saved one has
/// changed; either feed's changed witness wins over an unknown one. Feeds that
/// are not ready, or in an advertisement, or whose own clocks can't be read,
/// leave it unknown.
#[export]
pub fn pair_offset_timeline_check(
    saved: Option<PairOffsetCorrespondence>,
    a: Option<TimingSample>,
    b: Option<TimingSample>,
    a_timeline: Option<TimelineEvidence>,
    b_timeline: Option<TimelineEvidence>,
) -> PairOffsetTimelineCheck {
    let (Some(saved), Some(a), Some(b)) = (saved, a, b) else {
        return check(TimelineConsistency::Unknown);
    };
    if saved.a_live != a.sliding() || saved.b_live != b.sliding() {
        return check(TimelineConsistency::Changed);
    }
    let comparisons = [
        compare_timeline_evidence(saved.a_timeline.clone(), a_timeline),
        compare_timeline_evidence(saved.b_timeline.clone(), b_timeline),
    ];
    if comparisons.contains(&TimelineConsistency::Changed) {
        return check(TimelineConsistency::Changed);
    }
    if comparisons
        .iter()
        .any(|value| *value != TimelineConsistency::Consistent)
        || !a.ready
        || !b.ready
        || a.playing_ad
        || b.playing_ad
    {
        return check(TimelineConsistency::Unknown);
    }
    let clock = |sample: &TimingSample, live: bool| {
        if live {
            sample.content_time_ms()
        } else {
            sample.position_ms
        }
        .filter(|value| *value >= 0)
    };
    let correction = clock(&a, saved.a_live)
        .zip(clock(&b, saved.b_live))
        .and_then(|(current_a, current_b)| {
            event_mark_offset_ms(saved.a_ms, current_a, saved.b_ms, current_b)
        })
        .and_then(|gap| saved.residual_ms.checked_sub(gap))
        .filter(|value| in_offset_range(*value));
    match correction {
        Some(correction_ms) => PairOffsetTimelineCheck {
            consistency: TimelineConsistency::Consistent,
            correction_ms: Some(correction_ms),
        },
        None => check(TimelineConsistency::Unknown),
    }
}
