//! The viewer's transport controller (#655, #660): what a skip, Live or Start
//! over press does while an earlier skip settles or an adjustment runs, and
//! which queued press runs once the skip has settled. Ported from Android's
//! `NativePairViewer`, whose rules are the shared rule.
//!
//! A sans-IO reducer: the host keeps a `ViewerTransportState`, sends each
//! press and observation with what it read from its players, and carries out
//! the returned action (dispatching the move, a notice, a position flash).

use crate::{
    FeedSample, FeedSide, LIVE_EDGE_MS, SETTLE_LIMIT_MS, SKIP_END_MARGIN_MS, TimingSample,
    ViewerStatus, ViewerStatusScope, behind_live_point_ms, export, live_plan, live_skip_range,
    viewer_scrub_step_ms,
};

/// What the transport bar follows: its feed's position and span, whether it
/// is live, and whether any selected feed is live.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerTransportTarget {
    pub position_ms: i64,
    pub duration_ms: i64,
    pub live: bool,
    pub any_live: bool,
}

/// The controller's memory between presses.
#[export]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ViewerTransportState {
    /// This viewer dispatched a skip, Live or Start over that has not settled.
    pub skip_in_flight: bool,
    /// Where that move put the transport target, when known.
    pub expected_position_ms: Option<i64>,
    /// Skips pressed while it settled, to run as one skip.
    pub queued_skip_ms: i64,
    /// Live was pressed while it settled; it runs first.
    pub live_queued: bool,
}

/// A press or an observation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTransportEvent {
    /// A skip by `delta_ms` (keys, taps, buttons, the media session).
    /// `flash`: show where it lands. `settling`: the dispatched move still
    /// settles (a pair's hold, or a moved feed still buffering). `busy`: a
    /// Timing adjustment or Mark holds the pair (a building delay does not).
    Skip {
        delta_ms: i64,
        flash: bool,
        target: Option<ViewerTransportTarget>,
        settling: bool,
        busy: bool,
    },
    /// Live. `at_live`: already within the LIVE margin of the nearer live
    /// point, with no delay building. `back_to_live`: a single-feed viewer's
    /// live feed without a transport target (no stable live point), which
    /// Live returns with Back to live.
    Live {
        target: Option<ViewerTransportTarget>,
        at_live: bool,
        settling: bool,
        busy: bool,
        back_to_live: Option<FeedSide>,
    },
    /// Start over (⋯ More). `available`: there is a feed to start over.
    /// `busy`: the pair is held (a Timing adjustment, Mark, a pair skip or a
    /// building delay).
    StartOver { available: bool, busy: bool },
    /// The dispatched skip, Live or Start over moved; `position_ms` is the
    /// transport target's new position, when known.
    Moved { position_ms: Option<i64> },
    /// The host refreshed: `holding` is whether its pair still holds both
    /// feeds for the move.
    Observed { holding: bool },
    /// Play or Pause was pressed, or the controls were suspended: queued
    /// presses are dropped.
    Reset,
}

/// A brief notice the controller shows.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTransportNotice {
    /// "Wait for the current adjustment to finish."
    WaitForAdjustment,
    /// "Already live."
    AlreadyLive,
}

/// A skip amount and where it lands, for the position flash.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerTransportFlash {
    pub delta_ms: i64,
    pub position_ms: i64,
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTransportAction {
    /// The press was queued behind the settling move; flash where it would land.
    Flash {
        flash: ViewerTransportFlash,
    },
    /// Skip now; flash where it lands if `flash`.
    Skip {
        delta_ms: i64,
        flash: bool,
    },
    Live,
    /// Back to live for a single live feed.
    BackToLive {
        side: FeedSide,
    },
    /// Start over now (the host also abandons a pending scrub).
    StartOver,
    /// Nothing moves; refresh the controls.
    Refresh,
    /// The move settled: run the queued Live next, once the host again has a
    /// target with a live feed and the pair is not busy.
    RunQueuedLive,
    /// The move settled: run the queued skips as one, once the host again has
    /// a target and the pair is not busy.
    RunQueuedSkip {
        delta_ms: i64,
    },
}

/// The new state, the action and the notice to show, if any.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerTransportUpdate {
    pub state: ViewerTransportState,
    pub action: Option<ViewerTransportAction>,
    pub notice: Option<ViewerTransportNotice>,
}

/// One press or observation (`None` for a new controller).
#[export]
pub fn viewer_transport_next(
    state: Option<ViewerTransportState>,
    event: ViewerTransportEvent,
) -> ViewerTransportUpdate {
    let mut state = state.unwrap_or_default();
    let mut notice = None;
    let action = match event {
        ViewerTransportEvent::Skip {
            delta_ms,
            flash,
            target: Some(target),
            settling,
            busy,
        } => {
            if state.skip_in_flight && settling {
                // Presses add up; one that would overflow is dropped.
                state.queued_skip_ms = state
                    .queued_skip_ms
                    .checked_add(delta_ms)
                    .unwrap_or(state.queued_skip_ms);
                let end = if target.live {
                    target.duration_ms
                } else {
                    target.duration_ms.saturating_sub(SKIP_END_MARGIN_MS)
                };
                let position_ms = state
                    .expected_position_ms
                    .unwrap_or(target.position_ms)
                    .saturating_add(state.queued_skip_ms)
                    .clamp(0, end.max(0));
                flash.then_some(ViewerTransportAction::Flash {
                    flash: ViewerTransportFlash {
                        delta_ms,
                        position_ms,
                    },
                })
            } else if busy {
                notice = Some(ViewerTransportNotice::WaitForAdjustment);
                None
            } else {
                Some(ViewerTransportAction::Skip { delta_ms, flash })
            }
        }
        ViewerTransportEvent::Skip { target: None, .. } => None,
        ViewerTransportEvent::Live {
            target,
            at_live,
            settling,
            busy,
            back_to_live,
        } => {
            if at_live {
                notice = Some(ViewerTransportNotice::AlreadyLive);
                None
            } else if target.is_some_and(|target| target.any_live) {
                if state.skip_in_flight && settling {
                    state.live_queued = true;
                    state.queued_skip_ms = 0;
                    None
                } else if busy {
                    notice = Some(ViewerTransportNotice::WaitForAdjustment);
                    None
                } else {
                    state.live_queued = false;
                    Some(ViewerTransportAction::Live)
                }
            } else {
                Some(back_to_live.map_or(ViewerTransportAction::Refresh, |side| {
                    ViewerTransportAction::BackToLive { side }
                }))
            }
        }
        ViewerTransportEvent::StartOver {
            available: false, ..
        } => None,
        ViewerTransportEvent::StartOver { busy: true, .. } => {
            notice = Some(ViewerTransportNotice::WaitForAdjustment);
            None
        }
        ViewerTransportEvent::StartOver { .. } => {
            state.queued_skip_ms = 0;
            state.live_queued = false;
            Some(ViewerTransportAction::StartOver)
        }
        ViewerTransportEvent::Moved { position_ms } => {
            state.skip_in_flight = true;
            state.expected_position_ms = position_ms;
            None
        }
        ViewerTransportEvent::Observed { holding } => {
            if state.skip_in_flight && !holding {
                state.skip_in_flight = false;
                state.expected_position_ms = None;
                if state.live_queued {
                    // Later presses stay queued behind Live.
                    state.live_queued = false;
                    Some(ViewerTransportAction::RunQueuedLive)
                } else {
                    let queued = std::mem::take(&mut state.queued_skip_ms);
                    (queued != 0)
                        .then_some(ViewerTransportAction::RunQueuedSkip { delta_ms: queued })
                }
            } else {
                None
            }
        }
        ViewerTransportEvent::Reset => {
            state.queued_skip_ms = 0;
            state.live_queued = false;
            None
        }
    };
    ViewerTransportUpdate {
        state,
        action,
        notice,
    }
}

/// Whether the dispatched move still settles (#660): while the pair is held
/// for it (`busy`), or a feed waits for media where it was moved
/// (`buffering`), since a single feed moves without a hold. At most
/// `settle_limit_ms`, like a pair's hold; `elapsed_ms` is since it moved.
#[export]
pub fn viewer_transport_settling(
    state: ViewerTransportState,
    elapsed_ms: i64,
    busy: bool,
    buffering: bool,
) -> bool {
    state.skip_in_flight && elapsed_ms < SETTLE_LIMIT_MS && (busy || buffering)
}

/// The position the transport bar shows: a pending scrub, else where a move
/// the pair still holds for will land, else the target's own.
#[export]
pub fn viewer_transport_shown_ms(
    state: ViewerTransportState,
    holding: bool,
    scrubbing_ms: Option<i64>,
    position_ms: i64,
) -> i64 {
    scrubbing_ms
        .or(state
            .expected_position_ms
            .filter(|_| state.skip_in_flight && holding))
        .unwrap_or(position_ms)
}

/// Which controller runs the viewer's transport (UX-027; user decision
/// 2026-12-05, "match android"): a pair's while both of a pair's feeds are
/// ready, otherwise the single-feed controller over the one ready feed.
/// Ported from Android's `PrototypePlaybackController`, which holds a
/// `NativeMixedPair` only while both of its members are attached. A feed is
/// ready once it has prepared, until it fails, waits or is replaced.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTransportMode {
    /// No feed is ready.
    NoFeed,
    /// Both of a pair's feeds are ready.
    Pair,
    /// One feed is ready. `single`: the viewer shows one feed; otherwise the
    /// pair's other feed is unavailable.
    Feed { single: bool },
}

/// The transport's mode: `paired` is a viewer of two feeds, and `ready_a`
/// and `ready_b` which of them are ready.
#[export]
pub fn viewer_transport_mode(paired: bool, ready_a: bool, ready_b: bool) -> ViewerTransportMode {
    match (ready_a, ready_b) {
        (false, false) => ViewerTransportMode::NoFeed,
        (true, true) if paired => ViewerTransportMode::Pair,
        _ => ViewerTransportMode::Feed { single: !paired },
    }
}

/// What the transport offers in a mode.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerTransportOffer {
    /// Whose transport its statuses word: the pair's, or the one feed's.
    pub scope: ViewerStatusScope,
    /// Timing's steps and Mark, and a requested adjustment: a pair's only.
    /// Without them the adjustment line reads that relative timing needs two
    /// playable feeds. Skips, Live and Start over stay; a pair missing a feed
    /// refuses them, naming that feed, rather than move one feed alone.
    pub timing: bool,
}

/// What the transport offers in `mode`.
#[export]
pub fn viewer_transport_offer(mode: ViewerTransportMode) -> ViewerTransportOffer {
    let pair = mode == ViewerTransportMode::Pair;
    ViewerTransportOffer {
        scope: if pair {
            ViewerStatusScope::Pair
        } else {
            ViewerStatusScope::Feed
        },
        timing: pair,
    }
}

/// The status that stands when the transport's mode becomes `mode`
/// (Android's `PrototypePlaybackController.setMember`). `playing`: a ready
/// feed's play is requested. A pair that forms while its first feed plays
/// keeps that feed's words until Play runs for both.
#[export]
pub fn viewer_transport_mode_status(mode: ViewerTransportMode, playing: bool) -> ViewerStatus {
    match mode {
        ViewerTransportMode::NoFeed => ViewerStatus::NoPlayableFeeds,
        ViewerTransportMode::Pair if playing => ViewerStatus::FeedPlaying { single: false },
        ViewerTransportMode::Pair => ViewerStatus::Prepared,
        ViewerTransportMode::Feed { single } if playing => ViewerStatus::FeedPlaying { single },
        ViewerTransportMode::Feed { single } => ViewerStatus::FeedPrepared { single },
    }
}

/// The status once Play ran for the transport's ready feeds: the pair's
/// "Play requested", or the one feed's playing.
#[export]
pub fn viewer_transport_playing(mode: ViewerTransportMode) -> ViewerStatus {
    match mode {
        ViewerTransportMode::NoFeed => ViewerStatus::NoPlayableFeeds,
        ViewerTransportMode::Pair => ViewerStatus::PlayRequested,
        ViewerTransportMode::Feed { single } => ViewerStatus::FeedPlaying { single },
    }
}

/// The feed the transport bar follows, and its target.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerTransportBar {
    pub side: FeedSide,
    pub target: ViewerTransportTarget,
}

/// One selected feed, for the transport bar: whether it can show its
/// position (ready, with no failure, wait, retry or preparation), and its
/// player's timing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerTransportFeed {
    pub side: FeedSide,
    pub available: bool,
    pub sample: Option<TimingSample>,
}

/// What the transport bar, Live and Start over follow.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerNavigationInput {
    /// The selected feeds, A before B.
    pub feeds: Vec<ViewerTransportFeed>,
    /// A pair's primary feed; `None` for a single-feed view, which follows
    /// its first selected feed.
    pub primary: Option<FeedSide>,
    /// Start over moves only the replays of a replay-and-live view
    /// (`start_over_moves_only_replays`).
    pub replay_moves_alone: bool,
}

/// What the transport bar, Live and Start over follow.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerNavigation {
    /// The transport bar's feed and target; `None` hides the bar and skips.
    pub transport: Option<ViewerTransportBar>,
    /// Start over's replay; `None` when there is nothing to start over.
    pub start_over: Option<ViewerTransportBar>,
    /// Live shows.
    pub live_view: bool,
    /// Live would move nothing: it shows dimmed and reads "At live".
    pub at_live: bool,
}

// A replay's bar: its position within its duration. A replay its player
// cannot seek has none (#1376).
fn replay_bar(side: FeedSide, sample: &TimingSample) -> Option<ViewerTransportBar> {
    if sample.sliding() || !sample.seekable {
        return None;
    }
    let duration = sample.duration_ms.filter(|duration| *duration > 0)?;
    let position = sample.position_ms?;
    Some(ViewerTransportBar {
        side,
        target: ViewerTransportTarget {
            position_ms: position.clamp(0, duration),
            duration_ms: duration,
            live: false,
            any_live: false,
        },
    })
}

/// The transport bar's feed (#660): a pair's primary feed, otherwise the
/// other one; a single view's first selected feed. A live feed's bar spans
/// what its window holds, up to its live point. While a selected live feed
/// cannot skip (not seekable, or no live point or content clock), there is no
/// transport and the view keeps only Live and Back to live.
fn transport_bar(input: &ViewerNavigationInput) -> Option<ViewerTransportBar> {
    let mut bars: Vec<ViewerTransportBar> = Vec::new();
    let mut any_live = false;
    for feed in input.feeds.iter().filter(|feed| feed.available) {
        let Some(sample) = feed.sample else { continue };
        if sample.sliding() {
            any_live = true;
            let range = live_skip_range(sample).filter(|_| sample.seekable)?;
            bars.push(ViewerTransportBar {
                side: feed.side,
                target: ViewerTransportTarget {
                    position_ms: range.position_ms.clamp(0, range.live_ms.max(0)),
                    duration_ms: range.live_ms,
                    live: true,
                    any_live: false,
                },
            });
        } else if let Some(bar) = replay_bar(feed.side, &sample) {
            bars.push(bar);
        }
    }
    let primary = input
        .primary
        .or_else(|| input.feeds.first().map(|feed| feed.side))?;
    let bar = [primary, FeedSide::A, FeedSide::B]
        .into_iter()
        .find_map(|side| bars.iter().find(|bar| bar.side == side))?;
    Some(ViewerTransportBar {
        target: ViewerTransportTarget {
            any_live,
            ..bar.target
        },
        ..*bar
    })
}

/// What the transport bar, Live and Start over follow (#660, #1376).
///
/// Start over follows the transport bar of a view with no live feed; in a
/// replay-and-live view it moves the first replay alone, even while the live
/// feed cannot skip (user, 2026-12-02). Live shows in a view with a live
/// transport bar, and in a single-feed view whose live feed has none, which
/// Live returns with Back to live. It is at live when a move to live would
/// keep the pair's offset and move at most `LIVE_EDGE_MS`; without a
/// transport bar, when the first live feed is within `LIVE_EDGE_MS` of its
/// live point.
#[export]
pub fn viewer_navigation(input: ViewerNavigationInput) -> ViewerNavigation {
    let transport = transport_bar(&input);
    let start_over = if input.replay_moves_alone {
        input
            .feeds
            .iter()
            .filter(|feed| feed.available)
            .find_map(|feed| {
                feed.sample
                    .and_then(|sample| replay_bar(feed.side, &sample))
            })
    } else {
        transport.filter(|bar| !bar.target.any_live)
    };
    let live_feed = input
        .feeds
        .iter()
        .filter(|feed| feed.available)
        .find_map(|feed| feed.sample.filter(|sample| sample.live));
    let live_view = match transport {
        Some(bar) => bar.target.any_live,
        None => input.primary.is_none() && live_feed.is_some(),
    };
    let at_live = live_view
        && match transport {
            Some(_) => {
                let plan = live_plan(
                    input
                        .feeds
                        .iter()
                        .map(|feed| FeedSample {
                            side: feed.side,
                            sample: feed.sample,
                        })
                        .collect(),
                );
                plan.limited_at_live && plan.keeps_offset && plan.movement_ms <= LIVE_EDGE_MS
            }
            None => live_feed
                .and_then(behind_live_point_ms)
                .is_some_and(|behind| behind <= LIVE_EDGE_MS),
        };
    ViewerNavigation {
        transport,
        start_over,
        live_view,
        at_live,
    }
}

/// A pending scrub: the bar position chosen but not yet committed, and
/// whether a touch is dragging it.
#[export]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ViewerScrubState {
    pub pending_ms: Option<i64>,
    pub touch: bool,
}

/// What happened to the scrub bar.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerScrubEvent {
    /// A touch takes the bar at `value_ms`.
    TouchStart { value_ms: i64 },
    /// The touch drags the bar to `value_ms`.
    TouchMove { value_ms: i64 },
    /// The touch lifts, or the platform cancels it: the choice commits.
    /// `current` is the transport bar now, `None` when the viewer is hidden.
    TouchEnd { current: Option<ViewerTransportBar> },
    /// Left or Right, held for `held_ms`.
    Step { forward: bool, held_ms: i64 },
    /// Assistive technology or a key set the bar to `value_ms`.
    Set { value_ms: i64 },
    /// Select or Enter, `scrub_commit_idle_ms` without a change, focus
    /// leaving the bar, or Up or Down.
    Commit { current: Option<ViewerTransportBar> },
    /// Back or Escape abandons the choice without moving the feeds.
    Cancel,
    /// The transport bar now follows `to`; `None` hides it.
    Retarget { to: Option<ViewerTransportBar> },
}

/// What the host does with the commit timer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerScrubIdle {
    Keep,
    /// Commit after `scrub_commit_idle_ms` unless another change comes.
    Restart,
    Stop,
}

/// The scrub bar's next state, what to do with the commit timer, and the
/// skip a commit makes.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerScrubUpdate {
    pub state: ViewerScrubState,
    pub idle: ViewerScrubIdle,
    /// The skip to request: the distance from the bar's feed's current
    /// position to the chosen point.
    pub skip_ms: Option<i64>,
}

/// A live bar's coordinates move with its window, so a pending choice keeps
/// its distance behind the live point rather than its bar position (#660).
fn rebase_scrub(ms: i64, from: Option<ViewerTransportBar>, to: ViewerTransportBar) -> i64 {
    match from {
        Some(from) if from.target.live && to.target.live && from.side == to.side => ms
            .saturating_add(to.target.duration_ms)
            .saturating_sub(from.target.duration_ms)
            .clamp(0, to.target.duration_ms.max(0)),
        _ => ms,
    }
}

/// The scrub bar (#660, #1376), as Android's: a touch drags a pending choice
/// and commits it on release; Left/Right (hold to speed up) and assistive
/// technology choose one that commits on Select, after
/// `scrub_commit_idle_ms` without a change, or when focus leaves; Back
/// abandons it. A commit is a skip by the distance from the bar's feed's
/// current position. `bar` is the transport bar the choice was made on.
#[export]
pub fn viewer_scrub_next(
    state: ViewerScrubState,
    bar: Option<ViewerTransportBar>,
    event: ViewerScrubEvent,
) -> ViewerScrubUpdate {
    let keep = |state, idle| ViewerScrubUpdate {
        state,
        idle,
        skip_ms: None,
    };
    let clamp = |ms: i64, bar: ViewerTransportBar| ms.clamp(0, bar.target.duration_ms.max(0));
    let commit = |current: Option<ViewerTransportBar>| {
        let skip_ms = state.pending_ms.and_then(|chosen| {
            current.map(|current| {
                rebase_scrub(chosen, bar, current).saturating_sub(current.target.position_ms)
            })
        });
        ViewerScrubUpdate {
            state: ViewerScrubState::default(),
            idle: ViewerScrubIdle::Stop,
            skip_ms,
        }
    };
    match event {
        ViewerScrubEvent::Commit { current } => {
            if state.pending_ms.is_none() {
                return keep(state, ViewerScrubIdle::Keep);
            }
            commit(current)
        }
        ViewerScrubEvent::TouchEnd { current } => commit(current),
        ViewerScrubEvent::Cancel => keep(ViewerScrubState::default(), ViewerScrubIdle::Stop),
        ViewerScrubEvent::Retarget { to: None } => {
            keep(ViewerScrubState::default(), ViewerScrubIdle::Stop)
        }
        ViewerScrubEvent::Retarget { to: Some(to) } => {
            let pending_ms = if state.touch {
                state.pending_ms
            } else {
                state.pending_ms.map(|ms| rebase_scrub(ms, bar, to))
            };
            keep(
                ViewerScrubState {
                    pending_ms,
                    ..state
                },
                ViewerScrubIdle::Keep,
            )
        }
        _ => {
            let Some(bar) = bar else {
                return keep(state, ViewerScrubIdle::Keep);
            };
            match event {
                ViewerScrubEvent::TouchStart { value_ms } => keep(
                    ViewerScrubState {
                        pending_ms: Some(clamp(value_ms, bar)),
                        touch: true,
                    },
                    ViewerScrubIdle::Stop,
                ),
                ViewerScrubEvent::TouchMove { value_ms } if state.touch => keep(
                    ViewerScrubState {
                        pending_ms: Some(clamp(value_ms, bar)),
                        ..state
                    },
                    ViewerScrubIdle::Keep,
                ),
                ViewerScrubEvent::TouchMove { value_ms } | ViewerScrubEvent::Set { value_ms } => {
                    keep(
                        ViewerScrubState {
                            pending_ms: Some(clamp(value_ms, bar)),
                            ..state
                        },
                        ViewerScrubIdle::Restart,
                    )
                }
                ViewerScrubEvent::Step { forward, held_ms } => {
                    let step = viewer_scrub_step_ms(held_ms.max(0), bar.target.duration_ms);
                    let base = state.pending_ms.unwrap_or(bar.target.position_ms);
                    let next = if forward {
                        base.saturating_add(step)
                    } else {
                        base.saturating_sub(step)
                    };
                    keep(
                        ViewerScrubState {
                            pending_ms: Some(clamp(next, bar)),
                            ..state
                        },
                        ViewerScrubIdle::Restart,
                    )
                }
                _ => keep(state, ViewerScrubIdle::Keep),
            }
        }
    }
}
