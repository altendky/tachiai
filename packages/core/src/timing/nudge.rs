//! Advance: one relative Timing step for a pair, choosing which feed moves.

use super::{
    FeedSide, SeekOutcome, TimingSample, behind_live_point_ms, live_delay_exceeded, seek_by,
};
use crate::export;

/// Live margins beyond this are equally comfortable; the moved feed's own
/// room then decides.
pub const COMFORTABLE_LIVE_MARGIN_MS: i64 = 10_000;

/// The result of choosing an Advance step.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelativeNudgeOutcome {
    /// `side` moves by `movement_ms`.
    Selected,
    NoChange,
    Unavailable,
    AdBlocked,
    /// Neither feed can make the whole step with one seek.
    NoFullStep,
}

/// Which feed an Advance moves, and by how much (in that feed's window).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RelativeNudgePlan {
    pub outcome: RelativeNudgeOutcome,
    pub side: Option<FeedSide>,
    pub movement_ms: Option<i64>,
}

impl RelativeNudgePlan {
    fn outcome(outcome: RelativeNudgeOutcome) -> Self {
        Self {
            outcome,
            side: None,
            movement_ms: None,
        }
    }
}

/// How far a live feed can move forward before passing its live point, where
/// a skip stops too (#660); `None` for a replay or an unknown live point.
/// Past it the feed only stalls, waiting for unpublished media (#707).
#[export]
pub fn live_forward_room_ms(sample: TimingSample) -> Option<i64> {
    if !sample.sliding() {
        return None;
    }
    behind_live_point_ms(sample).map(|behind| behind.max(0))
}

/// Whether moving a live feed forward by `movement_ms` passes its live point.
#[export]
pub fn live_forward_exceeded(sample: TimingSample, movement_ms: i64) -> bool {
    movement_ms > 0 && live_forward_room_ms(sample).is_some_and(|room| movement_ms > room)
}

/// The margin a feed keeps after moving the whole step, or `None` when it
/// can't: a live feed's distance from its window's nearer edge, unbounded on
/// a replay.
fn full_step_headroom(sample: &TimingSample, movement: i64) -> Option<i64> {
    let position = sample.position_ms?;
    let duration = sample.duration_ms?;
    let live = sample.sliding();
    // A live feed playing retained footage before its window start may still
    // move forward into the window; nothing else leaves it.
    let rescue = live && position < 0 && movement > 0;
    if position > duration || (position < 0 && !rescue) {
        return None;
    }
    let initial_clock = if live {
        sample.content_time_ms()
    } else {
        Some(position)
    }
    .filter(|clock| *clock >= 0)?;
    let target = position.checked_add(movement)?;
    let target_clock = initial_clock.checked_add(movement)?;
    if target_clock < 0 || (rescue && !(0..=duration).contains(&target)) {
        return None;
    }
    // #618: never hold a live feed further behind live than the delay limit.
    if live && (live_delay_exceeded(*sample, movement) || live_forward_exceeded(*sample, movement))
    {
        return None;
    }
    if seek_by(sample, movement) != (SeekOutcome::Requested, Some(target)) {
        return None;
    }
    Some(if live {
        target.min(duration.wrapping_sub(target))
    } else {
        i64::MAX
    })
}

/// The current margin of the feed that stays put: negative before a live window.
/// Whether a Timing step can move `selected` by exactly `movement_ms` now,
/// with both feeds ready: the check Android's shift repeats before it holds
/// (#1377). A live feed behind its window start may step forward into the
/// window, as `relative_nudge_plan` plans (user decision, 2026-12-09).
#[export]
pub fn full_step_available(
    selected: Option<TimingSample>,
    other: Option<TimingSample>,
    movement_ms: i64,
) -> bool {
    match (selected, other) {
        (Some(selected), Some(other)) => {
            selected.ready && other.ready && full_step_headroom(&selected, movement_ms).is_some()
        }
        _ => false,
    }
}

fn current_margin(sample: &TimingSample) -> Option<i64> {
    if !sample.sliding() {
        return Some(i64::MAX);
    }
    let position = sample.position_ms?;
    let duration = sample.duration_ms?;
    Some(position.min(duration.wrapping_sub(position)))
}

/// Advance (positive `delta_ms` selects later footage in A relative to B):
/// either A moves forward by the step or B moves back by it, each using only
/// its own window. Both deliver the same relative step with one seek. The
/// choice keeps the pair's tightest live margin away from a sliding window's
/// edge, counting the feed that does not move; margins beyond
/// [`COMFORTABLE_LIVE_MARGIN_MS`] are equal and the moved feed's own room
/// decides, A on a tie. A live feed never moves past its live point (#660,
/// #707) or further behind live than the 6:00 delay limit (#618).
#[export]
pub fn relative_nudge_plan(
    a: Option<TimingSample>,
    b: Option<TimingSample>,
    delta_ms: i64,
) -> RelativeNudgePlan {
    let (Some(a), Some(b)) = (a.filter(|a| a.ready), b.filter(|b| b.ready)) else {
        return RelativeNudgePlan::outcome(RelativeNudgeOutcome::Unavailable);
    };
    if a.playing_ad || b.playing_ad {
        return RelativeNudgePlan::outcome(RelativeNudgeOutcome::AdBlocked);
    }
    if delta_ms == 0 {
        return RelativeNudgePlan::outcome(RelativeNudgeOutcome::NoChange);
    }
    let Some(opposite) = delta_ms.checked_neg() else {
        return RelativeNudgePlan::outcome(RelativeNudgeOutcome::NoFullStep);
    };
    let room_a = full_step_headroom(&a, delta_ms);
    let room_b = full_step_headroom(&b, opposite);
    let pair_score = |moved: i64, untouched: Option<i64>| {
        moved
            .min(untouched.unwrap_or(i64::MIN))
            .min(COMFORTABLE_LIVE_MARGIN_MS)
    };
    let choose_a = match (room_a, room_b) {
        (None, _) => false,
        (Some(_), None) => true,
        (Some(room_a), Some(room_b)) => {
            let score_a = pair_score(room_a, current_margin(&b));
            let score_b = pair_score(room_b, current_margin(&a));
            score_a > score_b || (score_a == score_b && room_a >= room_b)
        }
    };
    if choose_a {
        RelativeNudgePlan {
            outcome: RelativeNudgeOutcome::Selected,
            side: Some(FeedSide::A),
            movement_ms: Some(delta_ms),
        }
    } else if room_b.is_some() {
        RelativeNudgePlan {
            outcome: RelativeNudgeOutcome::Selected,
            side: Some(FeedSide::B),
            movement_ms: Some(opposite),
        }
    } else {
        RelativeNudgePlan::outcome(RelativeNudgeOutcome::NoFullStep)
    }
}

/// Whether the step's backward option (A back for a negative delta, B back
/// for a positive one) is refused by the live delay limit (#618).
#[export]
pub fn nudge_delay_limited(
    a: Option<TimingSample>,
    b: Option<TimingSample>,
    delta_ms: i64,
) -> bool {
    if delta_ms == 0 || delta_ms == i64::MIN {
        return false;
    }
    let (sample, movement) = if delta_ms > 0 {
        (b, -delta_ms)
    } else {
        (a, delta_ms)
    };
    sample.is_some_and(|sample| live_delay_exceeded(sample, movement))
}
