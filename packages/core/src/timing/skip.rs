//! Skip, scrub, Live and Start over for one feed or a pair (#655, #660, #961).

use super::{
    FeedSample, FeedSide, SeekOutcome, TimingSample, distinct, listed_sides, lookup, seek_by,
    seek_to,
};
use crate::export;

/// A plan rechecked after holding both feeds may differ from the one made
/// while they played by the few milliseconds between the reads; more is a
/// real change (#660).
pub const HOLD_RECHECK_TOLERANCE_MS: i64 = 1_000;
/// A forward skip stops this far before a replay's end, so skipping never ends it.
pub const SKIP_END_MARGIN_MS: i64 = 1_000;
/// A backward skip on a live feed stops this far after its window's oldest point.
pub const LIVE_SKIP_START_MARGIN_MS: i64 = 5_000;

/// One feed's move. `from_ms` and `target_ms` are window positions, dispatched
/// in the same call that planned them. A live feed's window slides, so its
/// target is also given on its content clock (`live_clock`), which
/// settlement compares instead (#660); a replay's clock target is its position.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SkipTarget {
    pub side: FeedSide,
    pub from_ms: i64,
    pub target_ms: i64,
    pub live_clock: bool,
    pub target_clock_ms: i64,
}

impl SkipTarget {
    fn replay(side: FeedSide, from_ms: i64, target_ms: i64) -> Self {
        Self {
            side,
            from_ms,
            target_ms,
            live_clock: false,
            target_clock_ms: target_ms,
        }
    }
}

/// One movement shared by every feed, so a pair keeps its relative offset
/// (#655). `blocked_by` names the feed that refused; `limited_by` the feed
/// whose start or end shortened (`Clamped`) or prevented (`NoChange`) the
/// movement, and `limited_at_live` that this limit was a live feed's live
/// point. `OutsideWindow` with `blocked_by`: that feed is outside its window
/// and this movement can't bring it back. Only Live and Start over can give
/// up the shared movement (`keeps_offset` false).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairSkipPlan {
    pub outcome: SeekOutcome,
    pub movement_ms: i64,
    pub targets: Vec<SkipTarget>,
    pub blocked_by: Option<FeedSide>,
    pub limited_by: Option<FeedSide>,
    pub limited_at_live: bool,
    pub keeps_offset: bool,
}

impl PairSkipPlan {
    fn refused(outcome: SeekOutcome, blocked_by: Option<FeedSide>) -> Self {
        Self {
            outcome,
            movement_ms: 0,
            targets: Vec::new(),
            blocked_by,
            limited_by: None,
            limited_at_live: false,
            keeps_offset: true,
        }
    }

    fn by(outcome: SeekOutcome, side: FeedSide) -> Self {
        Self::refused(outcome, Some(side))
    }

    fn no_change(limited_by: Option<FeedSide>, limited_at_live: bool) -> Self {
        Self {
            limited_by,
            limited_at_live,
            ..Self::refused(SeekOutcome::NoChange, None)
        }
    }
}

/// How far a live feed plays behind its live point: its live offset less the
/// target live offset, or without those, its window's default position less
/// its position (#660).
#[export]
pub fn behind_live_point_ms(sample: TimingSample) -> Option<i64> {
    if let (Some(offset), Some(target)) = (sample.live_offset_ms, sample.target_live_offset_ms) {
        return Some(offset.wrapping_sub(target));
    }
    let position = sample.position_ms?;
    let default = sample.default_position_ms?;
    Some(default.wrapping_sub(position))
}

/// A live feed's skip range within its current window, as window positions:
/// from just after the oldest point to the live point.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiveSkipRange {
    pub oldest_ms: i64,
    pub live_ms: i64,
    pub position_ms: i64,
}

/// A live feed's skip range; `None` when its window, live point or stable
/// content clock is unknown.
#[export]
pub fn live_skip_range(sample: TimingSample) -> Option<LiveSkipRange> {
    if !sample.sliding() {
        return None;
    }
    let position = sample.position_ms?;
    let duration = sample.duration_ms.filter(|duration| *duration > 0)?;
    let behind = behind_live_point_ms(sample)?;
    let live = position.wrapping_add(behind).min(duration);
    if live <= 0 {
        return None;
    }
    sample.content_time_ms()?;
    Some(LiveSkipRange {
        oldest_ms: LIVE_SKIP_START_MARGIN_MS.min(live),
        live_ms: live,
        position_ms: position,
    })
}

/// Skip and scrub for a single feed or a pair (#655 part 1), replays and live
/// feeds alike (#660). Every listed feed moves by the same amount: the
/// request is shortened so no feed leaves its range, and if any feed cannot
/// move none moves. A replay's range is its length less the end margin; a
/// live feed's is what its window holds, up to its live point. A live feed
/// behind its window can only move forward far enough to land back inside it.
#[export]
pub fn pair_skip_plan(feeds: Vec<FeedSample>, delta_ms: i64) -> PairSkipPlan {
    plan_together(&distinct(&feeds), delta_ms, false)
}

/// Live: to the right end, so a pair moves together until the nearer feed is
/// live, keeping its offset. When a live feed is outside its window and the
/// shared movement can't bring it back, each live feed moves to its own live
/// point and the offset is not kept (#660); replays stay where they are.
#[export]
pub fn live_plan(feeds: Vec<FeedSample>) -> PairSkipPlan {
    let feeds = distinct(&feeds);
    let together = plan_together(&feeds, i64::MAX, true);
    if together.outcome != SeekOutcome::OutsideWindow {
        return together;
    }
    let blocked = together
        .blocked_by
        .and_then(|side| lookup(&feeds, side))
        .flatten();
    if !blocked.is_some_and(TimingSample::sliding) {
        return together;
    }
    let mut targets = Vec::new();
    for side in listed_sides(&feeds) {
        let Some(sample) = lookup(&feeds, side).flatten().filter(|sample| sample.ready) else {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        };
        if sample.playing_ad {
            return PairSkipPlan::by(SeekOutcome::AdBlocked, side);
        }
        if !sample.sliding() {
            continue;
        }
        if !sample.seekable {
            return PairSkipPlan::by(SeekOutcome::Unsupported, side);
        }
        let (Some(position), Some(duration)) = (sample.position_ms, sample.duration_ms) else {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        };
        if position > duration {
            return PairSkipPlan::by(SeekOutcome::OutsideWindow, side);
        }
        let Some(range) = live_skip_range(*sample) else {
            return PairSkipPlan::by(SeekOutcome::Unsupported, side);
        };
        let movement = range.live_ms.wrapping_sub(position);
        if movement <= 0 {
            continue;
        }
        // Known: the range requires a content clock.
        let clock = sample.content_time_ms().unwrap_or(0).wrapping_add(movement);
        if seek_to(sample, range.live_ms) != (SeekOutcome::Requested, Some(range.live_ms))
            || clock < 0
        {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        }
        targets.push(SkipTarget {
            side,
            from_ms: position,
            target_ms: range.live_ms,
            live_clock: true,
            target_clock_ms: clock,
        });
    }
    if targets.is_empty() {
        return together;
    }
    let movement = targets
        .iter()
        .map(|target| target.target_ms.wrapping_sub(target.from_ms))
        .max()
        .unwrap_or(0);
    PairSkipPlan {
        outcome: SeekOutcome::Requested,
        movement_ms: movement,
        targets,
        blocked_by: None,
        limited_by: None,
        limited_at_live: false,
        keeps_offset: feeds.len() == 1,
    }
}

/// Start over in a view pairing a replay with a live feed (user, 2026-12-02):
/// each replay moves back to its start (0:00) and a live feed is not moved, so
/// the offset is not kept. If a feed is not ready or is in an advertisement,
/// or a replay can't seek, none moves. `NoChange` names a replay already at
/// its start.
#[export]
pub fn replay_start_plan(feeds: Vec<FeedSample>) -> PairSkipPlan {
    let feeds = distinct(&feeds);
    if feeds.is_empty() {
        return PairSkipPlan::refused(SeekOutcome::Unavailable, None);
    }
    let mut targets = Vec::new();
    let mut at_start = None;
    let mut live = false;
    for side in listed_sides(&feeds) {
        let Some(sample) = lookup(&feeds, side).flatten().filter(|sample| sample.ready) else {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        };
        if sample.playing_ad {
            return PairSkipPlan::by(SeekOutcome::AdBlocked, side);
        }
        if sample.sliding() {
            live = true;
            continue;
        }
        if !sample.seekable {
            return PairSkipPlan::by(SeekOutcome::Unsupported, side);
        }
        let (Some(position), Some(duration)) = (sample.position_ms, sample.duration_ms) else {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        };
        if duration <= 0 {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        }
        if position > duration || position < 0 {
            return PairSkipPlan::by(SeekOutcome::OutsideWindow, side);
        }
        if position == 0 {
            at_start = at_start.or(Some(side));
            continue;
        }
        match seek_to(sample, 0) {
            (SeekOutcome::Requested, Some(0)) => {}
            (SeekOutcome::Requested, _) => return PairSkipPlan::by(SeekOutcome::Unavailable, side),
            (outcome, _) => return PairSkipPlan::by(outcome, side),
        }
        targets.push(SkipTarget::replay(side, position, 0));
    }
    if targets.is_empty() {
        return PairSkipPlan::no_change(at_start, false);
    }
    let movement = targets
        .iter()
        .map(|target| target.target_ms.wrapping_sub(target.from_ms))
        .min()
        .unwrap_or(0);
    PairSkipPlan {
        outcome: SeekOutcome::Requested,
        movement_ms: movement,
        targets,
        blocked_by: None,
        limited_by: None,
        limited_at_live: false,
        keeps_offset: !live,
    }
}

struct Ready<'a> {
    side: FeedSide,
    sample: &'a TimingSample,
    position: i64,
    start: i64,
    end: i64,
    live: bool,
}

fn plan_together(feeds: &[FeedSample], delta_ms: i64, to_live: bool) -> PairSkipPlan {
    if feeds.is_empty() {
        return PairSkipPlan::refused(SeekOutcome::Unavailable, None);
    }
    let forward = delta_ms > 0;
    let mut ready = Vec::with_capacity(2);
    for side in listed_sides(feeds) {
        let Some(sample) = lookup(feeds, side).flatten().filter(|sample| sample.ready) else {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        };
        if sample.playing_ad {
            return PairSkipPlan::by(SeekOutcome::AdBlocked, side);
        }
        if !sample.seekable {
            return PairSkipPlan::by(SeekOutcome::Unsupported, side);
        }
        let (Some(position), Some(duration)) = (sample.position_ms, sample.duration_ms) else {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        };
        if duration <= 0 {
            return PairSkipPlan::by(SeekOutcome::Unavailable, side);
        }
        let live = sample.sliding();
        // Only a live feed behind its window, moving forward, can come back.
        if position > duration || (position < 0 && !(live && forward)) {
            return PairSkipPlan::by(SeekOutcome::OutsideWindow, side);
        }
        if live {
            let Some(range) = live_skip_range(*sample) else {
                return PairSkipPlan::by(SeekOutcome::Unsupported, side);
            };
            ready.push(Ready {
                side,
                sample,
                position,
                start: range.oldest_ms,
                end: range.live_ms,
                live: true,
            });
        } else {
            ready.push(Ready {
                side,
                sample,
                position,
                start: 0,
                end: duration.wrapping_sub(SKIP_END_MARGIN_MS),
                live: false,
            });
        }
    }
    if delta_ms == 0 {
        return PairSkipPlan::no_change(None, false);
    }
    let room = |feed: &Ready| -> i64 {
        if forward {
            feed.end.wrapping_sub(feed.position)
        } else {
            feed.position.wrapping_sub(feed.start)
        }
        .max(0)
    };
    // The first feed with the least room.
    let Some(tightest) = ready.iter().min_by_key(|feed| room(feed)) else {
        return PairSkipPlan::refused(SeekOutcome::Unavailable, None);
    };
    let available = room(tightest);
    let magnitude = if delta_ms == i64::MIN {
        i64::MAX
    } else {
        delta_ms.abs()
    };
    let amount = magnitude.min(available);
    // A feed behind its window must land at least at its oldest point.
    let mut behind: Option<&Ready> = None;
    for feed in ready
        .iter()
        .filter(|feed| feed.position < feed.start && feed.position < 0)
    {
        let gap = feed.start.wrapping_sub(feed.position);
        if behind.is_none_or(|current| gap > current.start.wrapping_sub(current.position)) {
            behind = Some(feed);
        }
    }
    if let Some(behind) = behind
        && amount < behind.start.wrapping_sub(behind.position)
    {
        return PairSkipPlan::by(SeekOutcome::OutsideWindow, behind.side);
    }
    let limited = (amount < magnitude).then_some(tightest.side);
    let at_live = limited.is_some() && forward && tightest.live;
    if amount == 0 {
        return PairSkipPlan::no_change(limited, at_live);
    }
    let movement = if forward { amount } else { -amount };
    let mut targets = Vec::with_capacity(ready.len());
    for feed in &ready {
        let target = feed.position.wrapping_add(movement);
        match seek_by(feed.sample, movement) {
            (SeekOutcome::Requested, Some(checked)) if checked == target => {}
            (SeekOutcome::Requested, _) => {
                return PairSkipPlan::by(SeekOutcome::Unavailable, feed.side);
            }
            (outcome, _) => return PairSkipPlan::by(outcome, feed.side),
        }
        if feed.live {
            let clock = feed
                .sample
                .content_time_ms()
                .unwrap_or(0)
                .wrapping_add(movement);
            if clock < 0 {
                return PairSkipPlan::by(SeekOutcome::OutsideWindow, feed.side);
            }
            targets.push(SkipTarget {
                side: feed.side,
                from_ms: feed.position,
                target_ms: target,
                live_clock: true,
                target_clock_ms: clock,
            });
        } else {
            targets.push(SkipTarget::replay(feed.side, feed.position, target));
        }
    }
    // Live reports the movement it planned, never its unbounded request.
    let outcome = if limited.is_none() || to_live {
        SeekOutcome::Requested
    } else {
        SeekOutcome::Clamped
    };
    PairSkipPlan {
        outcome,
        movement_ms: movement,
        targets,
        blocked_by: None,
        limited_by: limited,
        limited_at_live: at_live,
        keeps_offset: true,
    }
}

/// The feed whose planned move changed between the plan made before holding
/// and the held recheck: moved in one and not the other, by movements more
/// than the tolerance apart, or with the offset kept in one and not the
/// other. `None` when they agree.
#[export]
pub fn skip_plan_drift(initial: PairSkipPlan, fresh: PairSkipPlan) -> Option<FeedSide> {
    let moved = |plan: &PairSkipPlan, side: FeedSide| {
        plan.targets
            .iter()
            .rev()
            .find(|target| target.side == side)
            .map(|target| target.target_ms.wrapping_sub(target.from_ms))
    };
    for side in FeedSide::BOTH {
        match (moved(&initial, side), moved(&fresh, side)) {
            (None, None) => {}
            (Some(planned), Some(held))
                if planned.wrapping_sub(held).wrapping_abs() <= HOLD_RECHECK_TOLERANCE_MS => {}
            _ => return Some(side),
        }
    }
    if initial.keeps_offset != fresh.keeps_offset {
        return Some(
            fresh
                .blocked_by
                .or_else(|| fresh.targets.first().map(|target| target.side))
                .unwrap_or(FeedSide::A),
        );
    }
    None
}
