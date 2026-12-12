//! Remembered replay positions and Start over (#655 part 2, #747, #961).

use super::sha256::{hex_digest, length_prefixed, valid_hex_key};
use super::{
    FeedSide, MAX_PAIR_OFFSET_MS, PairSkipPlan, SeekOutcome, SkipRefusal, TimingSample,
    skip_refusal,
};
use crate::export;

/// The most recently saved items kept; older ones are dropped.
pub const MAX_REPLAY_POSITION_RECORDS: i64 = 200;
/// Bounds a stored position; real replays are hours long.
pub const MAX_REPLAY_POSITION_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
/// Positions are written at most this often while they change.
pub const REPLAY_POSITION_SAVE_INTERVAL_MS: i64 = 10_000;
/// Start over moves every feed back by one shared amount, as far as the
/// earliest feed's start (`-i64::MAX`, beyond JavaScript's safe range: a web
/// host passes its own most negative safe delta).
pub const START_OVER_MS: i64 = -i64::MAX;
/// A resume making no loading progress for this long stops.
pub const REPLAY_RESUME_STALL_MS: i64 = 8_000;
/// The longest a resume may take.
pub const REPLAY_RESUME_LIMIT_MS: i64 = 30_000;
/// A resumed position this close to its target has arrived.
pub const REPLAY_RESUME_TARGET_TOLERANCE_MS: i64 = 1_000;

/// Whether a feed plays live or a replay (or other on-demand item).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaybackKind {
    Live,
    Replay,
}

/// An item's public catalog identity: its provider, the provider's resource
/// kind and identity (an ABEMA slot or episode, a Twitch video), and the
/// catalog intent's name (for example `REPLAY`). No titles, provider
/// instances, accounts, routes or signed sources.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogIdentity {
    pub provider_id: String,
    pub kind: String,
    pub identity: String,
    pub intent: String,
}

/// A selected feed for remembered positions.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaybackItem {
    pub playback: PlaybackKind,
    pub resource: CatalogIdentity,
}

/// The stored key of an item's remembered position: SHA-256 of its public
/// catalog identity, so two accounts share an item.
#[export]
pub fn replay_position_key(resource: CatalogIdentity) -> String {
    hex_digest(&length_prefixed([
        b"tachiai:replay-position:v1".as_slice(),
        resource.provider_id.as_bytes(),
        resource.kind.as_bytes(),
        resource.identity.as_bytes(),
        resource.intent.as_bytes(),
    ]))
}

/// Whether a stored key has the form of [`replay_position_key`].
#[export]
pub fn valid_replay_position_key(candidate: String) -> bool {
    valid_hex_key(&candidate)
}

/// Each slot's key: each replay feed remembers its own position, alone,
/// paired with another replay or paired with a live feed (user, 2026-12-02).
/// A live feed is never remembered.
#[export]
pub fn replay_position_keys(slots: Vec<Option<PlaybackItem>>) -> Vec<Option<String>> {
    slots
        .into_iter()
        .map(|slot| {
            slot.filter(|item| item.playback == PlaybackKind::Replay)
                .map(|item| replay_position_key(item.resource))
        })
        .collect()
}

/// A retry resumes this session's last position; otherwise a feed not yet
/// prepared in this session resumes its saved position.
#[export]
pub fn replay_resume_target_ms(
    retrying: bool,
    retry_position_ms: Option<i64>,
    saved_position_ms: Option<i64>,
) -> Option<i64> {
    match retry_position_ms {
        Some(position) if retrying => Some(position),
        _ => saved_position_ms,
    }
}

/// Where a ready replay seeks to resume `target_ms`: within the item, and a
/// position beyond its length just before its end. `None` while its length
/// is unknown or not positive.
#[export]
pub fn replay_resume_seek_ms(target_ms: i64, duration_ms: Option<i64>) -> Option<i64> {
    let duration = duration_ms.filter(|duration| *duration > 0)?;
    Some(target_ms.clamp(0, duration - 1))
}

/// A ready replay's position outside an advertisement; nothing else is remembered.
#[export]
pub fn remembered_replay_position_ms(sample: Option<TimingSample>) -> Option<i64> {
    sample
        .filter(|sample| sample.ready && !sample.sliding() && !sample.playing_ad)?
        .position_ms
        .filter(|position| *position >= 0)
}

/// A saved pair offset is relative to both feeds at their default starts
/// (a replay's start, a live feed's live position). When this session resumed
/// a feed, the first prepared pair already holds that displacement, which
/// becomes its applied offset (A relative to B), so the saved offset restores
/// only the remaining difference. `None` beyond the supported offset range.
#[export]
pub fn pair_offset_resume_baseline_ms(
    resumed: bool,
    a: Option<TimingSample>,
    b: Option<TimingSample>,
) -> Option<i64> {
    if !resumed {
        return Some(0);
    }
    let displacement = |value: Option<TimingSample>| {
        value
            .filter(|value| !value.sliding())
            .and_then(|value| value.position_ms)
            .map_or(0, |position| position.max(0))
    };
    Some(displacement(a).wrapping_sub(displacement(b)))
        .filter(|offset| (-MAX_PAIR_OFFSET_MS..=MAX_PAIR_OFFSET_MS).contains(offset))
}

/// Whether a saved pair offset is restored at startup after this session
/// resumed a feed. A replay paired with a live feed keeps its resumed
/// position (user, 2026-12-02); a pair of replays restores only the remaining
/// difference. `feeds` lists the selected feeds' kinds, `None` when unknown.
#[export]
pub fn pair_offset_restores_after_resume(resumed: bool, feeds: Option<Vec<PlaybackKind>>) -> bool {
    !resumed || feeds.is_none_or(|feeds| feeds.iter().all(|kind| *kind == PlaybackKind::Replay))
}

/// In a view pairing a replay with a live feed, Start over moves only the
/// replay back to 0:00 and the live feed stays where it is (user, 2026-12-02).
#[export]
pub fn start_over_moves_only_replays(feeds: Option<Vec<PlaybackKind>>) -> bool {
    feeds.is_some_and(|feeds| {
        feeds.contains(&PlaybackKind::Replay)
            && feeds.iter().any(|kind| *kind != PlaybackKind::Replay)
    })
}

/// Where one feed resumed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SideResumed {
    pub side: FeedSide,
    pub position_ms: i64,
    pub duration_ms: i64,
}

/// "Resumed at 2:14:05. Start over is in ⋯ More." or, when `named`,
/// "Resumed A at 2:14:05, B at 2:14:17. Start over is in ⋯ More."
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayResumeNotice {
    pub named: bool,
    pub feeds: Vec<SideResumed>,
}

/// The notice after feeds resumed remembered positions, in A, B order; a
/// single feed's view names only that feed's time.
#[export]
pub fn replay_resume_notice(resumed: Vec<SideResumed>, pair: bool) -> Option<ReplayResumeNotice> {
    let mut feeds: Vec<SideResumed> = Vec::with_capacity(2);
    for side in FeedSide::BOTH {
        // The last entry for a side wins, as a map would keep it.
        if let Some(entry) = resumed.iter().rev().find(|entry| entry.side == side) {
            feeds.push(*entry);
        }
    }
    if feeds.is_empty() {
        return None;
    }
    if !pair {
        feeds.truncate(1);
    }
    Some(ReplayResumeNotice { named: pair, feeds })
}

/// What Start over reports.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartOverNotice {
    /// "Started over · 0:00 / 4:45:00"
    StartedOver {
        position_ms: i64,
        duration_ms: i64,
    },
    Refused {
        refusal: SkipRefusal,
    },
}

/// Start over's notice: the new position, or why nothing moved.
#[export]
pub fn start_over_notice(
    plan: PairSkipPlan,
    target_ms: Option<i64>,
    duration_ms: i64,
    pair: bool,
) -> Option<StartOverNotice> {
    match plan.outcome {
        SeekOutcome::Requested | SeekOutcome::Clamped => Some(StartOverNotice::StartedOver {
            position_ms: target_ms.unwrap_or(0),
            duration_ms,
        }),
        _ => skip_refusal(plan, false, pair, false)
            .map(|refusal| StartOverNotice::Refused { refusal }),
    }
}

/// A stored position; `item` is the item's [`replay_position_key`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredPosition {
    pub item: String,
    pub position_ms: i64,
}

/// What a viewer has written, or read when it opened.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayPositionSaverState {
    pub interval_ms: i64,
    pub last_write_ms: i64,
    pub saved: Vec<StoredPosition>,
}

/// A new saver at `start_ms`, writing at most every `interval_ms`.
#[export]
pub fn replay_position_saver_start(start_ms: i64, interval_ms: i64) -> ReplayPositionSaverState {
    ReplayPositionSaverState {
        interval_ms,
        last_write_ms: start_ms,
        saved: Vec::new(),
    }
}

/// Something that happened to the saver.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayPositionSaverEvent {
    /// Positions already stored, read when the viewer opened.
    Seed { positions: Vec<StoredPosition> },
    /// The current positions; `force` writes changes at once (pause,
    /// leaving, background). The outcome lists what to write now.
    Due {
        now_ms: i64,
        current: Vec<StoredPosition>,
        force: bool,
    },
    /// Start over and Play again remove the stored position.
    Forget { items: Vec<String> },
}

/// The new saver state and, per event, the positions to write now.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayPositionSaverUpdate {
    pub state: ReplayPositionSaverState,
    pub outcomes: Vec<Vec<StoredPosition>>,
}

fn store(saved: &mut Vec<StoredPosition>, position: &StoredPosition) {
    match saved.iter_mut().find(|entry| entry.item == position.item) {
        Some(entry) => entry.position_ms = position.position_ms,
        None => saved.push(position.clone()),
    }
}

/// Positions are written every interval while they change, and at once when
/// forced. Unchanged positions, such as a paused feed's, are not written again.
#[export]
pub fn replay_position_saver_apply(
    state: ReplayPositionSaverState,
    events: Vec<ReplayPositionSaverEvent>,
) -> ReplayPositionSaverUpdate {
    let mut state = state;
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            ReplayPositionSaverEvent::Seed { positions } => {
                positions
                    .iter()
                    .for_each(|position| store(&mut state.saved, position));
                Vec::new()
            }
            ReplayPositionSaverEvent::Due {
                now_ms,
                current,
                force,
            } => {
                let changed: Vec<StoredPosition> = current
                    .into_iter()
                    .filter(|position| {
                        !state.saved.iter().any(|saved| {
                            saved.item == position.item && saved.position_ms == position.position_ms
                        })
                    })
                    .collect();
                if changed.is_empty()
                    || (!force && now_ms.wrapping_sub(state.last_write_ms) < state.interval_ms)
                {
                    return Vec::new();
                }
                changed
                    .iter()
                    .for_each(|position| store(&mut state.saved, position));
                state.last_write_ms = now_ms;
                changed
            }
            ReplayPositionSaverEvent::Forget { items } => {
                state.saved.retain(|saved| !items.contains(&saved.item));
                Vec::new()
            }
        })
        .collect();
    ReplayPositionSaverUpdate { state, outcomes }
}

/// How a replay's resume load stands.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayResumeStatus {
    Loading,
    AtTarget,
    Stalled,
    TimedOut,
}

/// A replay that sought to its resume position before it prepares (#655
/// part 2, #747). Each increase of the buffered position since the seek is
/// loading progress.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayResumeLoadState {
    pub target_ms: i64,
    pub started_at_ms: i64,
    pub buffered_ms: Option<i64>,
    pub progress_at_ms: i64,
    pub progress_count: i64,
}

/// A resume load that sought to `target_ms` at `started_at_ms`.
#[export]
pub fn replay_resume_load_start(target_ms: i64, started_at_ms: i64) -> ReplayResumeLoadState {
    ReplayResumeLoadState {
        target_ms,
        started_at_ms,
        buffered_ms: None,
        progress_at_ms: started_at_ms,
        progress_count: 0,
    }
}

/// One observation of the resuming feed; a missing sample is no progress.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayResumeObservation {
    pub now_ms: i64,
    pub sample: Option<TimingSample>,
}

/// The new load state and each observation's status.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayResumeLoadUpdate {
    pub state: ReplayResumeLoadState,
    pub outcomes: Vec<ReplayResumeStatus>,
}

/// A resume that makes no loading progress for [`REPLAY_RESUME_STALL_MS`]
/// stops, and [`REPLAY_RESUME_LIMIT_MS`] bounds one that never arrives; a
/// clock that ran backwards cannot extend the bound. The same applies to an
/// initial start, a Retry, an automatic recovery and a route switch.
#[export]
pub fn replay_resume_load_apply(
    state: ReplayResumeLoadState,
    events: Vec<ReplayResumeObservation>,
) -> ReplayResumeLoadUpdate {
    let mut state = state;
    let outcomes = events
        .into_iter()
        .map(|ReplayResumeObservation { now_ms, sample }| {
            if let Some(buffered) = sample
                .and_then(|sample| sample.buffered_ms)
                .filter(|buffered| *buffered >= 0)
            {
                // The first sample after the seek is only the baseline.
                if state
                    .buffered_ms
                    .is_some_and(|previous| buffered > previous)
                {
                    state.progress_at_ms = now_ms;
                    state.progress_count = state.progress_count.wrapping_add(1);
                }
                state.buffered_ms = Some(buffered);
            }
            if sample.is_some_and(|sample| {
                sample.ready
                    && sample.position_ms.is_some_and(|position| {
                        position.wrapping_sub(state.target_ms).wrapping_abs()
                            <= REPLAY_RESUME_TARGET_TOLERANCE_MS
                    })
            }) {
                return ReplayResumeStatus::AtTarget;
            }
            let elapsed = now_ms.wrapping_sub(state.started_at_ms);
            if !(0..REPLAY_RESUME_LIMIT_MS).contains(&elapsed) {
                return ReplayResumeStatus::TimedOut;
            }
            if now_ms.wrapping_sub(state.progress_at_ms) >= REPLAY_RESUME_STALL_MS {
                return ReplayResumeStatus::Stalled;
            }
            ReplayResumeStatus::Loading
        })
        .collect();
    ReplayResumeLoadUpdate { state, outcomes }
}
