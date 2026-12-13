//! Playback timing decisions shared by every viewer (#991 phase 3, "Timing").
//!
//! The host samples each feed's player into a neutral [`TimingSample`] and
//! carries out the returned plans: seeks, holds and resumes stay native. Every
//! clock is signed 64-bit milliseconds. Arithmetic follows Android's rules,
//! which these were ported from: checked where Android refused on overflow and
//! wrapping where it relied on plain `Long` arithmetic. Unrelated feeds' clocks
//! are never subtracted from each other.
//!
//! Stateful rules are records applied to a list of events
//! (`*_apply(state, events)`, `None` for a new state), returning the new state
//! and one outcome per event. Identities the host compares (a pair, a timing
//! anchor) cross as host-unique ids.

use crate::{
    SeekContext, SeekPlan, content_time_ms, export, plan_absolute_seek, plan_relative_seek,
};

mod av_player;
mod delay_build;
mod delay_build_session;
mod mark_receipt;
mod marks;
mod nudge;
mod pair_move;
mod pair_offset;
mod play;
mod recovery;
mod rejoin;
mod replay;
mod resume;
mod settle;
pub(crate) mod sha256;
mod skip;
mod timing_step;
mod transport;

pub use av_player::*;
pub use delay_build::*;
pub use delay_build_session::*;
pub use mark_receipt::*;
pub use marks::*;
pub use nudge::*;
pub use pair_move::*;
pub use pair_offset::*;
pub use play::*;
pub use recovery::*;
pub use rejoin::*;
pub use replay::*;
pub use resume::*;
pub use settle::*;
pub use skip::*;
pub use timing_step::*;
pub use transport::*;

/// One of the two feeds of a view. A single feed is `A`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FeedSide {
    A,
    B,
}

impl FeedSide {
    pub(crate) const BOTH: [FeedSide; 2] = [FeedSide::A, FeedSide::B];
}

/// One feed's player, observed and normalized by its host.
///
/// Positions are relative to the current playback window and may lie outside
/// it on a sliding live window. `ready` means the player can play at its
/// position (not buffering, ended or idle); `play_requested` is the host's
/// intent to play and `playing` that the clock is advancing. `live` is a live
/// window (with a live offset); `dynamic` one that can still change. A live
/// offset is the continuous distance behind the live edge; the target live
/// offset is how far behind it the player aims to play.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimingSample {
    pub position_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub buffered_ms: Option<i64>,
    pub live_offset_ms: Option<i64>,
    pub target_live_offset_ms: Option<i64>,
    pub window_start_ms: Option<i64>,
    pub default_position_ms: Option<i64>,
    pub live: bool,
    pub dynamic: bool,
    pub seekable: bool,
    pub can_seek_default: bool,
    pub playing_ad: bool,
    pub ready: bool,
    pub play_requested: bool,
    pub playing: bool,
    pub speed: PlaybackSpeed,
}

impl TimingSample {
    /// A live or still-changing window: its position slides.
    pub(crate) fn sliding(&self) -> bool {
        self.live || self.dynamic
    }

    pub(crate) fn seek_context(&self) -> SeekContext {
        SeekContext {
            position_ms: self.position_ms,
            duration_ms: self.duration_ms,
            window_start_ms: self.window_start_ms,
            default_position_ms: self.default_position_ms,
            live: self.live,
            seekable: self.seekable,
            can_seek_default: self.can_seek_default,
            playing_ad: self.playing_ad,
        }
    }

    /// The stable content clock: a live window's start plus its position.
    pub(crate) fn content_time_ms(&self) -> Option<i64> {
        content_time_ms(self.seek_context())
    }

    /// The clock a feed's own progress is measured on: content time on a
    /// sliding window, the position on a replay.
    pub(crate) fn own_clock_ms(&self) -> Option<i64> {
        if self.sliding() {
            self.content_time_ms()
        } else {
            self.position_ms
        }
    }

    /// Held on a ready frame: not playing, not asked to, no advertisement.
    pub(crate) fn held_ready(&self) -> bool {
        self.ready && !self.playing && !self.play_requested && !self.playing_ad
    }
}

/// A player's playback rate, as [`playback_speed`] reads it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaybackSpeed {
    /// Exactly normal speed (1.0).
    Normal,
    /// Another finite, positive rate.
    Changed,
    /// Zero, negative or not a finite number.
    Stopped,
}

/// The neutral category of a player's playback rate (1.0 is normal).
#[export]
pub fn playback_speed(rate: f64) -> PlaybackSpeed {
    if rate == 1.0 {
        PlaybackSpeed::Normal
    } else if rate.is_finite() && rate > 0.0 {
        PlaybackSpeed::Changed
    } else {
        PlaybackSpeed::Stopped
    }
}

/// One side's sample in a view; a missing sample is a feed that could not be read.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FeedSample {
    pub side: FeedSide,
    pub sample: Option<TimingSample>,
}

/// A seek decision's outcome, without its target.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeekOutcome {
    Requested,
    Clamped,
    NoChange,
    Unavailable,
    Unsupported,
    AdBlocked,
    OutsideWindow,
}

/// A window position for one side.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SideTarget {
    pub side: FeedSide,
    pub target_ms: i64,
}

pub(crate) fn outcome_and_target(plan: SeekPlan) -> (SeekOutcome, Option<i64>) {
    match plan {
        SeekPlan::Requested { target_ms } => (SeekOutcome::Requested, Some(target_ms)),
        SeekPlan::Clamped { target_ms } => (SeekOutcome::Clamped, Some(target_ms)),
        SeekPlan::NoChange { target_ms } => (SeekOutcome::NoChange, Some(target_ms)),
        SeekPlan::Unavailable => (SeekOutcome::Unavailable, None),
        SeekPlan::Unsupported => (SeekOutcome::Unsupported, None),
        SeekPlan::AdBlocked => (SeekOutcome::AdBlocked, None),
        SeekPlan::OutsideWindow => (SeekOutcome::OutsideWindow, None),
    }
}

/// The absolute seek plan for this sample, as outcome and target.
pub(crate) fn seek_to(sample: &TimingSample, target_ms: i64) -> (SeekOutcome, Option<i64>) {
    outcome_and_target(plan_absolute_seek(Some(sample.seek_context()), target_ms))
}

/// The relative seek plan for this sample, as outcome and target.
pub(crate) fn seek_by(sample: &TimingSample, delta_ms: i64) -> (SeekOutcome, Option<i64>) {
    outcome_and_target(plan_relative_seek(Some(sample.seek_context()), delta_ms))
}

/// Whether the sample accepts exactly this absolute target unchanged.
pub(crate) fn requests_exactly(sample: &TimingSample, target_ms: i64) -> bool {
    seek_to(sample, target_ms) == (SeekOutcome::Requested, Some(target_ms))
}

/// The sample for a side, if that side is listed (first entry wins).
pub(crate) fn lookup(feeds: &[FeedSample], side: FeedSide) -> Option<Option<&TimingSample>> {
    feeds
        .iter()
        .find(|feed| feed.side == side)
        .map(|feed| feed.sample.as_ref())
}

/// Listed sides in A, B order.
pub(crate) fn listed_sides(feeds: &[FeedSample]) -> Vec<FeedSide> {
    FeedSide::BOTH
        .into_iter()
        .filter(|side| feeds.iter().any(|feed| feed.side == *side))
        .collect()
}

/// Feeds with at most one entry per side, in their given order.
pub(crate) fn distinct(feeds: &[FeedSample]) -> Vec<FeedSample> {
    let mut seen = Vec::with_capacity(2);
    let mut result = Vec::with_capacity(2);
    for feed in feeds {
        if !seen.contains(&feed.side) {
            seen.push(feed.side);
            result.push(*feed);
        }
    }
    result
}

// --- Live windows, rewind history and the delay limit (#618) ---------------

/// History kept beyond the provider's own window, so skipping back is instant.
pub const LIVE_REWIND_FLOOR_BEYOND_WINDOW_MS: i64 = 120_000;
/// Margin kept beyond a feed's distance behind live.
pub const LIVE_REWIND_MARGIN_MS: i64 = 30_000;
/// The furthest a live feed may be held behind its live point: 6:00.
pub const LIVE_DELAY_LIMIT_MS: i64 = 360_000;
/// The longest rewind history kept.
pub const LIVE_REWIND_MAX_SPAN_MS: i64 = LIVE_DELAY_LIMIT_MS + LIVE_REWIND_MARGIN_MS;
/// Per-feed rewind memory cap.
pub const LIVE_REWIND_MAX_BYTES: i64 = 256 * 1024 * 1024;
/// A paused live feed past its oldest point resumes this far inside its window.
pub const LIVE_OLDEST_RESUME_MARGIN_MS: i64 = 5_000;

/// How far behind the newest recorded media a live feed keeps history: the
/// provider's window plus 2 minutes, or its distance behind live plus a 30 s
/// margin, capped at the 6:00 delay plus that margin (never below the window).
#[export]
pub fn live_rewind_span_ms(provider_window_ms: i64, behind_live_ms: i64) -> i64 {
    let window = provider_window_ms.clamp(0, LIVE_REWIND_MAX_SPAN_MS * 16);
    let behind = behind_live_ms.clamp(0, LIVE_REWIND_MAX_SPAN_MS * 16);
    let wanted = (window + LIVE_REWIND_FLOOR_BEYOND_WINDOW_MS).max(behind + LIVE_REWIND_MARGIN_MS);
    window.max(wanted.min(LIVE_REWIND_MAX_SPAN_MS))
}

/// A feed's distance behind live: the player's continuous live offset when
/// known and nonnegative, else its distance behind the window's end.
#[export]
pub fn behind_live_ms(
    live_offset_ms: Option<i64>,
    duration_ms: Option<i64>,
    position_ms: Option<i64>,
) -> Option<i64> {
    if let Some(offset) = live_offset_ms.filter(|offset| *offset >= 0) {
        return Some(offset);
    }
    let (Some(duration), Some(position)) = (duration_ms, position_ms) else {
        return None;
    };
    if duration <= 0 {
        return None;
    }
    Some(duration.wrapping_sub(position)).filter(|behind| *behind >= 0)
}

/// How far a live feed is held behind its own live point: its distance behind
/// live less the player's normal live latency (window end to default position).
/// `None` for a replay or an unknown distance.
#[export]
pub fn live_delay_ms(sample: TimingSample) -> Option<i64> {
    if !sample.sliding() {
        return None;
    }
    let behind = behind_live_ms(
        sample.live_offset_ms,
        sample.duration_ms,
        sample.position_ms,
    )?;
    let latency = match (sample.duration_ms, sample.default_position_ms) {
        (Some(duration), Some(default)) => duration.wrapping_sub(default).max(0),
        _ => 0,
    };
    Some(behind.wrapping_sub(latency).max(0))
}

/// How much further back a live feed may move before passing the delay
/// limit; `None` for a replay, which has no limit.
#[export]
pub fn live_delay_room_ms(sample: TimingSample) -> Option<i64> {
    if !sample.sliding() {
        return None;
    }
    let delay = live_delay_ms(sample)?;
    Some(LIVE_DELAY_LIMIT_MS.wrapping_sub(delay).max(0))
}

/// Whether moving this live feed by `movement_ms` (negative is back) would
/// hold it further behind live than the delay limit.
#[export]
pub fn live_delay_exceeded(sample: TimingSample, movement_ms: i64) -> bool {
    if movement_ms >= 0 {
        return false;
    }
    let Some(room) = live_delay_room_ms(sample) else {
        return false;
    };
    movement_ms == i64::MIN || -movement_ms > room
}

/// #895: a live start replacing the player's default position when that
/// default lies more than one target further behind the window's end than
/// the configured target; `None` keeps the player's default.
#[export]
pub fn configured_live_start_ms(
    duration_ms: Option<i64>,
    default_position_ms: Option<i64>,
    target_offset_ms: Option<i64>,
) -> Option<i64> {
    let (Some(duration), Some(default), Some(target)) =
        (duration_ms, default_position_ms, target_offset_ms)
    else {
        return None;
    };
    if duration <= 0 || target <= 0 {
        return None;
    }
    let start = duration.wrapping_sub(target).max(0);
    (default < start.wrapping_sub(target)).then_some(start)
}

/// Where a playing live feed whose loaded media lies before its window resumes (#895).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StaleLiveResume {
    /// Just inside the oldest listed point.
    Oldest { target_ms: i64 },
    /// At its live start: it fell behind again before playing since its last seek.
    LiveDefault,
}

/// #895: a playing live feed whose position and buffer both lie before its
/// window start resumes inside the oldest point the first time, and at its
/// live start if it fell behind again before it played since its last seek.
#[export]
pub fn stale_live_resume(
    position_ms: i64,
    buffered_ms: Option<i64>,
    duration_ms: Option<i64>,
    play_requested: bool,
    playing_ad: bool,
    played_since_seek: bool,
) -> Option<StaleLiveResume> {
    let (Some(duration), Some(buffered)) = (duration_ms, buffered_ms) else {
        return None;
    };
    if !play_requested || playing_ad || duration <= 0 {
        return None;
    }
    if position_ms >= 0 || buffered > 0 {
        return None;
    }
    Some(if played_since_seek {
        StaleLiveResume::Oldest {
            target_ms: LIVE_OLDEST_RESUME_MARGIN_MS.min(duration / 2),
        }
    } else {
        StaleLiveResume::LiveDefault
    })
}

/// Play on paused live feeds that fell past their oldest recorded point.
/// `keeps_offset`: every feed moved by one amount. `stale` lists the feeds
/// that had fallen behind, in their given order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OldestResumePlan {
    pub targets: Vec<SideTarget>,
    pub keeps_offset: bool,
    pub stale: Vec<FeedSide>,
}

fn behind_oldest(sample: Option<&TimingSample>) -> bool {
    let Some(sample) = sample else {
        return false;
    };
    if !sample.sliding() || !sample.ready || sample.playing_ad || !sample.seekable {
        return false;
    }
    matches!((sample.position_ms, sample.duration_ms), (Some(position), Some(duration)) if duration > 0 && position < 0)
}

fn oldest_target(sample: &TimingSample) -> i64 {
    // Known: only stale feeds, which have a positive duration, reach here.
    LIVE_OLDEST_RESUME_MARGIN_MS.min(sample.duration_ms.unwrap_or(0) / 2)
}

/// Play's live window check (#618, Android's `NativeMixedPair.play` and
/// `PrototypePlaybackController.play`): whether a live or dynamic feed's
/// position is unknown or outside its current window (`0..=duration`, with a
/// positive duration). Play first resumes a feed past its oldest point with
/// `oldest_resume_plan`; a feed still outside its window then fails as
/// `LiveWindowExpired`. A replay is never outside.
#[export]
pub fn outside_live_window(sample: TimingSample) -> bool {
    sample.sliding()
        && !matches!(
            (sample.position_ms, sample.duration_ms),
            (Some(position), Some(duration)) if duration > 0 && (0..=duration).contains(&position)
        )
}

/// #618: Play on a paused live feed that fell past its oldest recorded point
/// resumes from that point instead of failing. Every listed feed moves forward
/// by the same amount when all of them can, so a pair keeps its offset;
/// otherwise only the stale feeds move. `None` when nothing is stale, or some
/// feed is outside its window in a way this cannot repair.
#[export]
pub fn oldest_resume_plan(feeds: Vec<FeedSample>) -> Option<OldestResumePlan> {
    let feeds = distinct(&feeds);
    let stale: Vec<FeedSide> = feeds
        .iter()
        .filter(|feed| behind_oldest(feed.sample.as_ref()))
        .map(|feed| feed.side)
        .collect();
    if stale.is_empty() {
        return None;
    }
    for feed in &feeds {
        let Some(sample) = feed.sample.as_ref() else {
            continue;
        };
        if stale.contains(&feed.side) || !sample.sliding() {
            continue;
        }
        let position = sample.position_ms?;
        let duration = sample.duration_ms?;
        if duration <= 0 || !(0..=duration).contains(&position) {
            return None;
        }
    }
    let stale_samples: Vec<&TimingSample> = stale
        .iter()
        .filter_map(|side| lookup(&feeds, *side).flatten())
        .collect();
    let movement = stale_samples
        .iter()
        .map(|sample| oldest_target(sample).wrapping_sub(sample.position_ms.unwrap_or(0)))
        .max()
        .unwrap_or(0);
    let together: Option<Vec<SideTarget>> = feeds
        .iter()
        .map(|feed| {
            let sample = feed.sample.as_ref()?;
            let position = sample.position_ms?;
            let duration = sample.duration_ms?;
            let target = position.checked_add(movement)?;
            ((0..=duration).contains(&target) && requests_exactly(sample, target)).then_some(
                SideTarget {
                    side: feed.side,
                    target_ms: target,
                },
            )
        })
        .collect();
    if let Some(targets) = together {
        return Some(OldestResumePlan {
            targets,
            keeps_offset: true,
            stale,
        });
    }
    let mut alone = Vec::with_capacity(stale.len());
    for side in &stale {
        let sample = lookup(&feeds, *side).flatten()?;
        let target = oldest_target(sample);
        if !requests_exactly(sample, target) {
            return None;
        }
        alone.push(SideTarget {
            side: *side,
            target_ms: target,
        });
    }
    Some(OldestResumePlan {
        targets: alone,
        keeps_offset: feeds.len() == 1,
        stale,
    })
}

/// Which feeds a notice is about.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeSubject {
    /// The view's only feed.
    TheFeed,
    /// Both feeds of a pair.
    BothFeeds,
    /// One named feed of a pair.
    Side { side: FeedSide },
}

/// "<subject> passed the oldest recorded point while paused, so playback
/// resumed there[; the offset was not kept]."
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OldestResumeNotice {
    pub subject: NoticeSubject,
    pub offset_not_kept: bool,
}

/// The notice for an oldest-point resume.
#[export]
pub fn oldest_resume_notice(plan: OldestResumePlan, pair: bool) -> OldestResumeNotice {
    let names: Vec<FeedSide> = FeedSide::BOTH
        .into_iter()
        .filter(|side| plan.stale.contains(side))
        .collect();
    let subject = if !pair {
        NoticeSubject::TheFeed
    } else if names.len() == 2 {
        NoticeSubject::BothFeeds
    } else {
        NoticeSubject::Side {
            side: names.first().copied().unwrap_or(FeedSide::A),
        }
    };
    OldestResumeNotice {
        subject,
        offset_not_kept: pair && !plan.keeps_offset,
    }
}

/// The timing constants hosts show or schedule by.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimingConstants {
    pub live_rewind_floor_beyond_window_ms: i64,
    pub live_rewind_margin_ms: i64,
    pub live_delay_limit_ms: i64,
    pub live_rewind_max_span_ms: i64,
    pub live_rewind_max_bytes: i64,
    pub live_oldest_resume_margin_ms: i64,
    pub comfortable_live_margin_ms: i64,
    pub delay_build_hold_margin_ms: i64,
    pub delay_build_reanchor_limit: i64,
    pub delay_build_slack_ms: i64,
    pub delay_build_resume_limit_ms: i64,
    pub hold_recheck_tolerance_ms: i64,
    pub skip_end_margin_ms: i64,
    pub live_skip_start_margin_ms: i64,
    pub skip_short_ms: i64,
    pub skip_long_ms: i64,
    pub scrub_commit_idle_ms: i64,
    pub scrub_accelerate_after_ms: i64,
    pub live_edge_ms: i64,
    pub settle_limit_ms: i64,
    pub settle_tolerance_ms: i64,
    pub max_pair_offset_ms: i64,
    pub max_replay_position_records: i64,
    pub max_replay_position_ms: i64,
    pub replay_position_save_interval_ms: i64,
    pub replay_resume_stall_ms: i64,
    pub replay_resume_limit_ms: i64,
    pub replay_resume_target_tolerance_ms: i64,
    pub max_timeline_samples: i64,
}

/// Every timing constant, for hosts that schedule or label by them.
#[export]
pub fn timing_constants() -> TimingConstants {
    TimingConstants {
        live_rewind_floor_beyond_window_ms: LIVE_REWIND_FLOOR_BEYOND_WINDOW_MS,
        live_rewind_margin_ms: LIVE_REWIND_MARGIN_MS,
        live_delay_limit_ms: LIVE_DELAY_LIMIT_MS,
        live_rewind_max_span_ms: LIVE_REWIND_MAX_SPAN_MS,
        live_rewind_max_bytes: LIVE_REWIND_MAX_BYTES,
        live_oldest_resume_margin_ms: LIVE_OLDEST_RESUME_MARGIN_MS,
        comfortable_live_margin_ms: COMFORTABLE_LIVE_MARGIN_MS,
        delay_build_hold_margin_ms: DELAY_BUILD_HOLD_MARGIN_MS,
        delay_build_reanchor_limit: DELAY_BUILD_REANCHOR_LIMIT,
        delay_build_slack_ms: DELAY_BUILD_SLACK_MS,
        delay_build_resume_limit_ms: DELAY_BUILD_RESUME_LIMIT_MS,
        hold_recheck_tolerance_ms: HOLD_RECHECK_TOLERANCE_MS,
        skip_end_margin_ms: SKIP_END_MARGIN_MS,
        live_skip_start_margin_ms: LIVE_SKIP_START_MARGIN_MS,
        skip_short_ms: SKIP_SHORT_MS,
        skip_long_ms: SKIP_LONG_MS,
        scrub_commit_idle_ms: SCRUB_COMMIT_IDLE_MS,
        scrub_accelerate_after_ms: SCRUB_ACCELERATE_AFTER_MS,
        live_edge_ms: LIVE_EDGE_MS,
        settle_limit_ms: SETTLE_LIMIT_MS,
        settle_tolerance_ms: SETTLE_TOLERANCE_MS,
        max_pair_offset_ms: MAX_PAIR_OFFSET_MS,
        max_replay_position_records: MAX_REPLAY_POSITION_RECORDS,
        max_replay_position_ms: MAX_REPLAY_POSITION_MS,
        replay_position_save_interval_ms: REPLAY_POSITION_SAVE_INTERVAL_MS,
        replay_resume_stall_ms: REPLAY_RESUME_STALL_MS,
        replay_resume_limit_ms: REPLAY_RESUME_LIMIT_MS,
        replay_resume_target_tolerance_ms: REPLAY_RESUME_TARGET_TOLERANCE_MS,
        max_timeline_samples: MAX_TIMELINE_SAMPLES,
    }
}
