//! Building delay (#618, user decision 5 of 2026-11-25).
//!
//! A Timing change or saved-offset restore that needs a live feed further
//! behind live than its recorded history reaches, but within the delay limit,
//! first moves that feed back as far as its history allows, then holds it on
//! that frame while the other feed plays on. Once the other feed has played on
//! by the shortfall, the held feed resumes.

use super::{FeedSide, LIVE_REWIND_MARGIN_MS, TimingSample, live_delay_exceeded};
use crate::export;

/// A held frame stays this far inside its window's oldest point (#707).
pub const DELAY_BUILD_HOLD_MARGIN_MS: i64 = LIVE_REWIND_MARGIN_MS;
/// How many times a held frame the window slid past may move back inside.
pub const DELAY_BUILD_REANCHOR_LIMIT: i64 = 3;
/// How long beyond the requested amount the other feed may stall before the
/// build gives up.
pub const DELAY_BUILD_SLACK_MS: i64 = 60_000;
/// A held feed's resume that has not reached playback by then fails.
pub const DELAY_BUILD_RESUME_LIMIT_MS: i64 = 8_000;

/// Whether a request with no full step can be built by holding a feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildOutcome {
    /// Hold `side` until the other feed has played on by `-movement_ms`.
    Build,
    /// The feed already has the history: the ordinary refusal stands.
    NotNeeded,
    /// A delay builds only while both feeds play.
    NotPlaying,
    /// Past the 6:00 delay limit.
    DelayLimited,
    Unavailable,
}

/// `side` is the feed held back; `movement_ms` how far it moves back relative
/// to the other feed (negative); `delta_ms` the request (positive: A later
/// relative to B).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBuildPlan {
    pub outcome: DelayBuildOutcome,
    pub side: Option<FeedSide>,
    pub movement_ms: i64,
    pub delta_ms: i64,
}

impl DelayBuildPlan {
    fn outcome(outcome: DelayBuildOutcome) -> Self {
        Self {
            outcome,
            side: None,
            movement_ms: 0,
            delta_ms: 0,
        }
    }
}

/// Whether a relative request that found no full step can be built by
/// holding the feed that moves back: B for a positive delta, A for a negative
/// one. Only a live feed can be held to build a delay; a replay already has
/// its whole history.
#[export]
pub fn delay_build_plan(
    a: Option<TimingSample>,
    b: Option<TimingSample>,
    delta_ms: i64,
) -> DelayBuildPlan {
    use DelayBuildOutcome::*;
    if delta_ms == 0 || delta_ms == i64::MIN {
        return DelayBuildPlan::outcome(Unavailable);
    }
    let (Some(a), Some(b)) = (a, b) else {
        return DelayBuildPlan::outcome(Unavailable);
    };
    if !a.ready || !b.ready || a.playing_ad || b.playing_ad {
        return DelayBuildPlan::outcome(Unavailable);
    }
    let side = if delta_ms > 0 {
        FeedSide::B
    } else {
        FeedSide::A
    };
    let (held, peer) = if side == FeedSide::A { (a, b) } else { (b, a) };
    let movement = -delta_ms.abs();
    if !held.sliding() || !held.seekable {
        return DelayBuildPlan::outcome(Unavailable);
    }
    let (Some(position), Some(duration)) = (held.position_ms, held.duration_ms) else {
        return DelayBuildPlan::outcome(Unavailable);
    };
    if duration <= 0 || !(0..=duration).contains(&position) || held.content_time_ms().is_none() {
        return DelayBuildPlan::outcome(Unavailable);
    }
    if peer.own_clock_ms().is_none() {
        return DelayBuildPlan::outcome(Unavailable);
    }
    // Recorded history already reaches the target: not a history shortfall.
    if position + movement >= 0 {
        return DelayBuildPlan::outcome(NotNeeded);
    }
    if live_delay_exceeded(held, movement) {
        return DelayBuildPlan::outcome(DelayLimited);
    }
    if !a.play_requested || !b.play_requested || !a.playing || !b.playing {
        return DelayBuildPlan::outcome(NotPlaying);
    }
    DelayBuildPlan {
        outcome: Build,
        side: Some(side),
        movement_ms: movement,
        delta_ms,
    }
}

/// How far back the feed to delay moves at once, using the history it already
/// has: back to [`DELAY_BUILD_HOLD_MARGIN_MS`] inside its oldest point, and
/// never the whole movement (that would be an ordinary shift).
#[export]
pub fn delay_build_recorded_ms(position_ms: Option<i64>, movement_ms: i64) -> i64 {
    let Some(position) = position_ms else {
        return 0;
    };
    if movement_ms >= 0 || movement_ms == i64::MIN {
        return 0;
    }
    position
        .wrapping_sub(DELAY_BUILD_HOLD_MARGIN_MS)
        .clamp(0, -movement_ms - 1)
}

/// How much further back the held feed still has to go: the requested
/// movement less how far the other feed has played on relative to the held
/// one since the build began. Negative once past the target; 0 on overflow.
#[export]
pub fn delay_build_need_ms(movement_ms: i64, peer_advance_ms: i64, held_advance_ms: i64) -> i64 {
    let Some(built) = peer_advance_ms.checked_sub(held_advance_ms) else {
        return 0;
    };
    let wanted = if movement_ms == i64::MIN {
        i64::MAX
    } else {
        -movement_ms
    };
    wanted.checked_sub(built).unwrap_or(0)
}

/// The countdown: what is still needed, never below zero.
#[export]
pub fn delay_build_remaining_ms(
    movement_ms: i64,
    peer_advance_ms: i64,
    held_advance_ms: i64,
) -> i64 {
    delay_build_need_ms(movement_ms, peer_advance_ms, held_advance_ms).max(0)
}

/// Minutes and seconds of a countdown, shown as `m:ss`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CountdownClock {
    pub minutes: i64,
    pub seconds: i64,
}

/// A build's countdown in whole seconds rounded up, so it reaches 0:00 only
/// as the feed resumes.
#[export]
pub fn delay_build_countdown(remaining_ms: i64) -> CountdownClock {
    let seconds = remaining_ms.max(0).wrapping_add(999) / 1_000;
    CountdownClock {
        minutes: seconds / 60,
        seconds: seconds % 60,
    }
}
