//! Settling a pair's timing move: both feeds are held while the moved feed
//! reaches its target, then resume together. The host owns the transaction
//! (dispatch, admission, its session identity and the 8 s deadline's clock);
//! these are the rules it judges each poll by, ported from Android's
//! `NativeMixedPair`.

use super::{
    DELAY_BUILD_HOLD_MARGIN_MS, DELAY_BUILD_REANCHOR_LIMIT, SkipTarget, TimingSample,
    delay_build_need_ms,
};
use crate::export;

/// A pending timing move that has not settled by then fails.
pub const SETTLE_LIMIT_MS: i64 = 8_000;
/// The most a settled clock may differ from its target.
pub const SETTLE_TOLERANCE_MS: i64 = 100;

/// How closely a moved feed's clock must reach its target: 100 ms, or half
/// the movement when smaller, so a small step cannot settle at its unchanged
/// starting point.
#[export]
pub fn settle_tolerance_ms(movement_ms: i64) -> i64 {
    SETTLE_TOLERANCE_MS.min(movement_ms.wrapping_abs() / 2)
}

/// A pair skip's tolerance: from the smallest move among its targets.
#[export]
pub fn skip_settle_tolerance_ms(targets: Vec<SkipTarget>) -> i64 {
    targets
        .iter()
        .map(|target| target.target_ms.wrapping_sub(target.from_ms).wrapping_abs())
        .min()
        .map_or(SETTLE_TOLERANCE_MS, |smallest| {
            SETTLE_TOLERANCE_MS.min(smallest / 2)
        })
}

/// Whether a pending move has run out of time, or its clock moved backward.
#[export]
pub fn settle_expired(elapsed_ms: i64) -> bool {
    !(0..SETTLE_LIMIT_MS).contains(&elapsed_ms)
}

/// Held on a ready frame: not playing, not asked to, outside advertisements.
#[export]
pub fn held_ready(sample: Option<TimingSample>) -> bool {
    sample.is_some_and(|sample| sample.held_ready())
}

fn target_difference(sample: &TimingSample, target_clock_ms: i64, live_clock: bool) -> Option<i64> {
    if sample.sliding() != live_clock {
        return None;
    }
    let clock = if live_clock {
        sample.content_time_ms()
    } else {
        sample.position_ms
    };
    clock
        .filter(|clock| *clock >= 0)?
        .checked_sub(target_clock_ms)
}

/// Whether a moved feed's clock (content time for a live target, else its
/// position) is within `tolerance_ms` of its target, with its clock kind
/// unchanged.
#[export]
pub fn target_settled(
    sample: TimingSample,
    target_clock_ms: i64,
    live_clock: bool,
    tolerance_ms: i64,
) -> bool {
    target_difference(&sample, target_clock_ms, live_clock)
        .is_some_and(|difference| (-tolerance_ms..=tolerance_ms).contains(&difference))
}

/// A skip target's settlement: the same, comparing any known clock.
#[export]
pub fn skip_target_settled(
    sample: Option<TimingSample>,
    target: SkipTarget,
    tolerance_ms: i64,
) -> bool {
    let Some(sample) = sample.filter(|sample| sample.sliding() == target.live_clock) else {
        return false;
    };
    let clock = if target.live_clock {
        sample.content_time_ms()
    } else {
        sample.position_ms
    };
    clock.is_some_and(|clock| {
        clock.wrapping_sub(target.target_clock_ms).wrapping_abs() <= tolerance_ms
    })
}

/// Why a confirmed target can't resume. Hosts name the move ("Timing
/// target", "Marked target", "Skip target") before each.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimingTargetProblem {
    /// "is no longer held READY outside advertisements"
    NotHeld,
    /// "clock kind changed"
    ClockKindChanged,
    /// "clock moved after confirmation"
    ClockMoved,
    /// "position is unavailable"
    PositionUnavailable,
    /// "playback window is unavailable"
    WindowUnavailable,
    /// "expired while playback was paused"
    ExpiredWhilePaused,
    /// "expired and its buffered continuation is unavailable"
    ContinuationUnavailable,
    /// "is beyond its playback window"
    BeyondWindow,
}

/// Whether a confirmed target can still resume: held, at its clock, inside its
/// window, or (a live target, when allowed) before the window with buffered
/// media to continue from.
#[export]
pub fn timing_target_problem(
    sample: Option<TimingSample>,
    target_clock_ms: i64,
    live_clock: bool,
    tolerance_ms: i64,
    allow_buffered_expired: bool,
) -> Option<TimingTargetProblem> {
    use TimingTargetProblem::*;
    let Some(sample) = sample.filter(TimingSample::held_ready) else {
        return Some(NotHeld);
    };
    if sample.sliding() != live_clock {
        return Some(ClockKindChanged);
    }
    if !target_settled(sample, target_clock_ms, live_clock, tolerance_ms) {
        return Some(ClockMoved);
    }
    let Some(position) = sample.position_ms else {
        return Some(PositionUnavailable);
    };
    let Some(duration) = sample.duration_ms.filter(|duration| *duration > 0) else {
        return Some(WindowUnavailable);
    };
    if (0..=duration).contains(&position) {
        return None;
    }
    if position < 0 && live_clock {
        if !allow_buffered_expired {
            return Some(ExpiredWhilePaused);
        }
        if sample
            .buffered_ms
            .is_some_and(|buffered| buffered > position)
        {
            return None;
        }
        return Some(ContinuationUnavailable);
    }
    Some(BeyondWindow)
}

/// The held clock from which an untouched live peer may continue its
/// existing buffered point after a hold: it was plainly playing, is now held
/// with media buffered past its position, and its clock stayed within the
/// settle tolerance. `None` when it can't.
#[export]
pub fn buffered_continuation_clock(
    original: Option<TimingSample>,
    held: Option<TimingSample>,
) -> Option<i64> {
    let original = original.filter(|original| {
        original.ready
            && original.playing
            && original.play_requested
            && !original.playing_ad
            && original.sliding()
    })?;
    let held = held.filter(|held| held.held_ready() && held.sliding())?;
    let original_clock = original.content_time_ms()?;
    let position = held.position_ms?;
    let buffered = held.buffered_ms?;
    let clock = held.content_time_ms()?;
    if buffered <= position {
        return None;
    }
    let difference = clock.checked_sub(original_clock)?;
    (-SETTLE_TOLERANCE_MS..=SETTLE_TOLERANCE_MS)
        .contains(&difference)
        .then_some(clock)
}

/// Whether a held live peer before its window may still continue from the
/// buffered point recorded at `held_clock_ms`.
#[export]
pub fn can_continue_buffered(held_clock_ms: i64, sample: TimingSample) -> bool {
    if !sample.sliding() || !sample.held_ready() {
        return false;
    }
    let (Some(position), Some(buffered), Some(clock)) = (
        sample.position_ms,
        sample.buffered_ms,
        sample.content_time_ms(),
    ) else {
        return false;
    };
    if position >= 0 || buffered <= position {
        return false;
    }
    clock.checked_sub(held_clock_ms).is_some_and(|difference| {
        (-SETTLE_TOLERANCE_MS..=SETTLE_TOLERANCE_MS).contains(&difference)
    })
}

/// Each feed's own clock as a delay build began: the held live feed's content
/// time, and the peer's content time (live) or position (replay).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBuildAnchor {
    pub held_clock_ms: i64,
    pub peer_clock_ms: i64,
    pub peer_live: bool,
}

/// Where a build stands: how much further back the held feed still has to go
/// (negative once past its target) and the window position and content clock
/// it belongs at now.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBuildProgress {
    pub need_ms: i64,
    pub resume_target_ms: i64,
    pub resume_clock_ms: i64,
}

fn peer_clock(anchor: &DelayBuildAnchor, peer: &TimingSample) -> Option<i64> {
    if anchor.peer_live {
        peer.content_time_ms()
    } else {
        peer.position_ms
    }
}

/// A build's progress from both feeds' samples, `None` while a clock can't
/// be read. A resume that would land on the frame the held feed is on moves
/// 1 ms on: the player drops a seek to its own frame, and it is the seek that
/// resets the player's live target offset to the built delay.
#[export]
pub fn delay_build_progress(
    anchor: DelayBuildAnchor,
    movement_ms: i64,
    held: TimingSample,
    peer: TimingSample,
) -> Option<DelayBuildProgress> {
    let position = held.position_ms?;
    let held_clock = held.content_time_ms()?;
    let peer_clock = peer_clock(&anchor, &peer)?;
    let peer_advance = peer_clock.checked_sub(anchor.peer_clock_ms)?;
    let held_advance = held_clock.checked_sub(anchor.held_clock_ms)?;
    let required = anchor
        .held_clock_ms
        .checked_add(movement_ms)?
        .checked_add(peer_advance)?;
    let movement = required.checked_sub(held_clock)?;
    let step = if movement == 0 { 1 } else { movement };
    Some(DelayBuildProgress {
        need_ms: delay_build_need_ms(movement_ms, peer_advance, held_advance),
        resume_target_ms: position.checked_add(step)?,
        resume_clock_ms: held_clock.checked_add(step)?,
    })
}

/// How far the held feed has fallen behind its previous relationship with
/// the other feed (never negative): moving it forward by this restores it.
#[export]
pub fn delay_build_restore_shift_ms(
    anchor: DelayBuildAnchor,
    held: Option<TimingSample>,
    peer: Option<TimingSample>,
) -> Option<i64> {
    let held_clock = held?.content_time_ms()?;
    let peer_clock = peer_clock(&anchor, &peer?)?;
    let peer_advance = peer_clock.checked_sub(anchor.peer_clock_ms)?;
    let held_advance = held_clock.checked_sub(anchor.held_clock_ms)?;
    Some(peer_advance.checked_sub(held_advance)?.max(0))
}

/// Where a held frame the window slid past moves back inside, `None` once
/// [`DELAY_BUILD_REANCHOR_LIMIT`] moves were used or the window is unknown.
#[export]
pub fn delay_build_reanchor_target_ms(duration_ms: Option<i64>, reanchors: i64) -> Option<i64> {
    let duration = duration_ms.filter(|duration| *duration > 0)?;
    (reanchors < DELAY_BUILD_REANCHOR_LIMIT).then(|| DELAY_BUILD_HOLD_MARGIN_MS.min(duration / 2))
}

/// Whether a held feed resumed at its built delay: plainly playing at or
/// past its resume clock (within the settle tolerance).
#[export]
pub fn delay_build_resumed(held: Option<TimingSample>, resume_clock_ms: i64) -> bool {
    held.is_some_and(|held| {
        held.ready
            && held.playing
            && held.play_requested
            && !held.playing_ad
            && held
                .content_time_ms()
                .is_some_and(|clock| clock >= resume_clock_ms.wrapping_sub(SETTLE_TOLERANCE_MS))
    })
}
