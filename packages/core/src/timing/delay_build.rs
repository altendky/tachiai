//! Building delay (#618, user decision 5 of 2026-11-25).
//!
//! A Timing change or saved-offset restore that needs a live feed further
//! behind live than its recorded history reaches, but within the delay limit,
//! first moves that feed back as far as its history allows, then holds it on
//! that frame while the other feed plays on. Once the other feed has played on
//! by the shortfall, the held feed resumes.

use super::{
    DelayBuildAnchor, FeedSide, LIVE_REWIND_MARGIN_MS, TimingSample, delay_build_progress,
    delay_build_reanchor_target_ms, delay_build_resumed, live_delay_exceeded,
};
use crate::DelayBuildStop;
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

/// Each feed's own clock as a build begins (Android's `startDelayBuild`):
/// the held live feed's content time and the peer's content time (live) or
/// position (replay). `None`, so the build is refused as a clock being
/// unavailable, when a clock can't be read or the peer is not requested
/// playing.
#[export]
pub fn delay_build_anchor(
    held: Option<TimingSample>,
    peer: Option<TimingSample>,
) -> Option<DelayBuildAnchor> {
    let held_clock = held.filter(TimingSample::sliding)?.content_time_ms()?;
    let peer = peer?;
    let peer_live = peer.sliding();
    let peer_clock = if peer_live {
        peer.content_time_ms()
    } else {
        peer.position_ms
    }?;
    peer.play_requested.then_some(DelayBuildAnchor {
        held_clock_ms: held_clock,
        peer_clock_ms: peer_clock,
        peer_live,
    })
}

/// A held feed's resume in progress: the content clock it resumes at and
/// when its seek was dispatched.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBuildResuming {
    pub clock_ms: i64,
    pub started_ms: i64,
}

/// A build as the host holds it, with both feeds' samples now.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBuildPollInput {
    /// The held feed.
    pub side: FeedSide,
    pub anchor: DelayBuildAnchor,
    pub movement_ms: i64,
    /// When the build began and now, on one monotonic clock.
    pub started_ms: i64,
    pub now_ms: i64,
    pub resuming: Option<DelayBuildResuming>,
    /// How many times the held frame has moved back inside its window.
    pub reanchors: i64,
    pub held: Option<TimingSample>,
    pub peer: Option<TimingSample>,
}

/// What one look at a build does.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildPollStep {
    /// The build stops, pausing both.
    Stop { reason: DelayBuildStop },
    /// Nothing is judged now: a feed buffers or plays an advertisement, a
    /// clock can't be read, or a resume has not yet reached playback.
    Wait,
    /// Still building; `remaining_ms` is the countdown.
    Building { remaining_ms: i64 },
    /// The window slid past the held frame: seek the held feed to
    /// `target_ms`, then count the move. A refused seek stops the build as
    /// its history running out.
    Reanchor { target_ms: i64 },
    /// Enough is built: seek the held feed to `target_ms` and play it; it
    /// resumes at the content clock `resume_clock_ms`. A refused seek or
    /// play stops the build as its resume being refused.
    Resume {
        target_ms: i64,
        resume_clock_ms: i64,
    },
    /// The held feed resumed at its built delay.
    Complete,
}

pub(super) fn other(side: FeedSide) -> FeedSide {
    match side {
        FeedSide::A => FeedSide::B,
        FeedSide::B => FeedSide::A,
    }
}

fn requested_seek(sample: &TimingSample, target_ms: i64) -> bool {
    crate::plan_absolute_seek(Some(sample.seek_context()), target_ms)
        == crate::SeekPlan::Requested { target_ms }
}

/// One look at a building delay (Android's `pollDelayBuild`). The countdown
/// pauses while the other feed buffers; it gives up once the other feed has
/// stalled [`DELAY_BUILD_SLACK_MS`] beyond the requested amount, if either
/// feed changed, or when the held feed's history ran out. A resume must
/// reach playback within [`DELAY_BUILD_RESUME_LIMIT_MS`].
#[export]
pub fn delay_build_poll(input: DelayBuildPollInput) -> DelayBuildPollStep {
    use DelayBuildPollStep::*;
    let held_side = input.side;
    let peer_side = other(held_side);
    let stop = |reason| Stop { reason };
    let elapsed = input
        .now_ms
        .checked_sub(input.started_ms)
        .unwrap_or(i64::MAX);
    if elapsed < 0 {
        return stop(DelayBuildStop::ClockMovedBackward);
    }
    if let Some(resuming) = input.resuming {
        let since = input.now_ms.wrapping_sub(resuming.started_ms);
        if !(0..DELAY_BUILD_RESUME_LIMIT_MS).contains(&since) {
            return stop(DelayBuildStop::NotResumed { side: held_side });
        }
        return if delay_build_resumed(input.held, resuming.clock_ms) {
            Complete
        } else {
            Wait
        };
    }
    let limit = input
        .movement_ms
        .wrapping_neg()
        .max(0)
        .checked_add(DELAY_BUILD_SLACK_MS)
        .unwrap_or(i64::MAX);
    if elapsed >= limit {
        return stop(DelayBuildStop::PeerShort { side: peer_side });
    }
    let held = match input.held {
        Some(held) if !held.play_requested && !held.playing && held.sliding() => held,
        _ => return stop(DelayBuildStop::HeldChanged { side: held_side }),
    };
    let peer = match input.peer {
        Some(peer) if peer.play_requested && peer.sliding() == input.anchor.peer_live => peer,
        _ => return stop(DelayBuildStop::PeerStopped { side: peer_side }),
    };
    // Nothing is judged while the held feed buffers, as right after its jump
    // back into recorded history: its position may not be settled.
    if !held.ready || held.playing_ad || !peer.ready || peer.playing_ad {
        return Wait;
    }
    let position = held.position_ms;
    if position.is_some_and(|position| position < 0) {
        return match delay_build_reanchor_target_ms(held.duration_ms, input.reanchors) {
            Some(target_ms) if requested_seek(&held, target_ms) => Reanchor { target_ms },
            _ => stop(DelayBuildStop::HistoryRanOut { side: held_side }),
        };
    }
    let peer_clock = if input.anchor.peer_live {
        peer.content_time_ms()
    } else {
        peer.position_ms
    };
    if held.content_time_ms().is_none() || position.is_none() || peer_clock.is_none() {
        return Wait;
    }
    let Some(progress) = delay_build_progress(input.anchor, input.movement_ms, held, peer) else {
        return stop(DelayBuildStop::ClockUnavailable);
    };
    if progress.need_ms > 0 {
        return Building {
            remaining_ms: progress.need_ms,
        };
    }
    // Resume with a seek to where the held feed belongs now: the seek also
    // gives the player's live speed control the built delay as its target.
    let target_ms = progress.resume_target_ms;
    if !requested_seek(&held, target_ms) {
        return stop(DelayBuildStop::TargetLeftWindow { side: held_side });
    }
    Resume {
        target_ms,
        resume_clock_ms: progress.resume_clock_ms,
    }
}

/// A build being adjusted.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBuildAdjustInput {
    /// The held feed.
    pub side: FeedSide,
    pub anchor: DelayBuildAnchor,
    pub movement_ms: i64,
    /// The build's request (positive: A later relative to B) and what it
    /// adds to the requested total.
    pub delta_ms: i64,
    pub requested_ms: i64,
    /// The countdown as last seen.
    pub remaining_ms: i64,
    /// The held feed is already resuming.
    pub resuming: bool,
    /// The Timing step.
    pub step_ms: i64,
    pub held: Option<TimingSample>,
    pub peer: Option<TimingSample>,
}

/// How a Timing step changes a building delay.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildAdjustStep {
    Unavailable,
    /// Past the delay limit.
    DelayLimited,
    /// Nothing would be left to build, but the held feed can't move to its
    /// resume target: the delay is still building.
    CannotResume,
    /// The build's new movement, request and countdown. `added` when the
    /// step holds the feed further behind; `resume` when nothing is left to
    /// build and the held feed resumes now.
    Adjusted {
        added: bool,
        movement_ms: i64,
        delta_ms: i64,
        requested_ms: i64,
        remaining_ms: i64,
        resume: bool,
    },
}

/// A Timing step while a delay builds (user, 2026-11-25; Android's
/// `adjustDelayBuild`): a step that holds the feed further behind adds to
/// the build, up to the delay limit; an opposite step reduces it, and once
/// nothing is left to build the held feed resumes at the net requested
/// offset.
#[export]
pub fn delay_build_adjust(input: DelayBuildAdjustInput) -> DelayBuildAdjustStep {
    use DelayBuildAdjustStep::*;
    if input.resuming || input.step_ms == 0 {
        return Unavailable;
    }
    let (Some(total), Some(requested)) = (
        input.delta_ms.checked_add(input.step_ms),
        input.requested_ms.checked_add(input.step_ms),
    ) else {
        return Unavailable;
    };
    let movement = match input.side {
        FeedSide::A => Some(total),
        FeedSide::B => total.checked_neg(),
    };
    let Some(movement) = movement else {
        return Unavailable;
    };
    let progress = match (input.held, input.peer) {
        (Some(held), Some(peer)) => delay_build_progress(input.anchor, movement, held, peer),
        _ => None,
    };
    let need = match progress {
        Some(progress) => progress.need_ms,
        None => {
            let shift = match input.side {
                FeedSide::A => Some(input.step_ms),
                FeedSide::B => input.step_ms.checked_neg(),
            };
            match shift.and_then(|shift| input.remaining_ms.checked_sub(shift)) {
                Some(need) => need,
                None => return Unavailable,
            }
        }
    };
    let further = movement < input.movement_ms;
    if further
        && need > 0
        && input
            .held
            .is_some_and(|held| live_delay_exceeded(held, -need))
    {
        return DelayLimited;
    }
    if need <= 0 {
        // Resuming now: its target must be in the held feed's window.
        let resumable = match (input.held, progress) {
            (Some(held), Some(progress)) => requested_seek(&held, progress.resume_target_ms),
            _ => false,
        };
        if !resumable {
            return CannotResume;
        }
    }
    Adjusted {
        added: further,
        movement_ms: movement,
        delta_ms: total,
        requested_ms: requested,
        remaining_ms: need.max(0),
        resume: need <= 0,
    }
}
