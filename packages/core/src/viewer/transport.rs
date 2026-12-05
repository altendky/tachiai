//! The viewer's transport controller (#655, #660): what a skip, Live or Start
//! over press does while an earlier skip settles or an adjustment runs, and
//! which queued press runs once the skip has settled. Ported from Android's
//! `NativePairViewer`, whose rules are the shared rule.
//!
//! A sans-IO reducer: the host keeps a `ViewerTransportState`, sends each
//! press and observation with what it read from its players, and carries out
//! the returned action (dispatching the move, a notice, a position flash).

use crate::{FeedSide, SKIP_END_MARGIN_MS, export};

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
