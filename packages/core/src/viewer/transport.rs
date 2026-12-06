//! The viewer's transport controller (#655, #660): what a skip, Live or Start
//! over press does while an earlier skip settles or an adjustment runs, and
//! which queued press runs once the skip has settled. Ported from Android's
//! `NativePairViewer`, whose rules are the shared rule.
//!
//! A sans-IO reducer: the host keeps a `ViewerTransportState`, sends each
//! press and observation with what it read from its players, and carries out
//! the returned action (dispatching the move, a notice, a position flash).

use crate::{FeedSide, SKIP_END_MARGIN_MS, ViewerStatus, ViewerStatusScope, export};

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
