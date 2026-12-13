//! Back to live for one feed (catch-up): Android's `NativeLiveRecovery`, with
//! its pair (`NativeMixedPair.catchUp`) and single-feed
//! (`PrototypePlaybackController.catchUp`) transactions (#1299).
//!
//! A sans-IO step machine. The selected feed is planned to its player's own
//! live default position while every participant (both feeds of a pair, or
//! the one feed) is ready; all are held and planned again, and only an
//! unchanged plan is dispatched. The host then polls until every participant
//! is held ready and the selected feed is live inside its window, for at most
//! 8 s. A pair that was playing resumes through
//! [`transaction_resume_next`](crate::transaction_resume_next), its untouched
//! live feed continuing from its buffered point; a single feed that was
//! playing resumes on its own.

use super::{
    FeedSample, FeedSide, ResumeContinuation, ResumeTarget, SeekOutcome, TimingSample,
    TransactionResumeStart, TransportCheck,
};
use crate::{
    SeekPlan, ViewerStatus, ViewerStatusScope, ViewerTransaction, buffered_continuation_clock,
    export, plan_live_default, settle_expired,
};

/// A seek plan or a player's reply to one: its outcome, with the target
/// when it has one.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SeekReply {
    pub outcome: SeekOutcome,
    pub target_ms: Option<i64>,
}

const UNAVAILABLE: SeekReply = SeekReply {
    outcome: SeekOutcome::Unavailable,
    target_ms: None,
};

fn reply(plan: SeekPlan) -> SeekReply {
    let (outcome, target_ms) = match plan {
        SeekPlan::Requested { target_ms } => (SeekOutcome::Requested, Some(target_ms)),
        SeekPlan::Clamped { target_ms } => (SeekOutcome::Clamped, Some(target_ms)),
        SeekPlan::NoChange { target_ms } => (SeekOutcome::NoChange, Some(target_ms)),
        SeekPlan::Unavailable => (SeekOutcome::Unavailable, None),
        SeekPlan::Unsupported => (SeekOutcome::Unsupported, None),
        SeekPlan::AdBlocked => (SeekOutcome::AdBlocked, None),
        SeekPlan::OutsideWindow => (SeekOutcome::OutsideWindow, None),
    };
    SeekReply { outcome, target_ms }
}

fn sample(feeds: &[FeedSample], side: FeedSide) -> Option<TimingSample> {
    feeds
        .iter()
        .find(|feed| feed.side == side)
        .and_then(|feed| feed.sample)
}

/// Back to live's plan for `side` among the participants as read: every
/// participant must be read and ready, none in an advertisement, and the
/// selected feed's live default is planned (Android's
/// `NativeLiveRecovery.plan`). Only `Requested` is dispatched.
#[export]
pub fn live_catch_up_plan(feeds: Vec<FeedSample>, side: FeedSide) -> SeekPlan {
    if !feeds.iter().any(|feed| feed.side == side)
        || feeds
            .iter()
            .any(|feed| !feed.sample.is_some_and(|sample| sample.ready))
    {
        return SeekPlan::Unavailable;
    }
    if feeds
        .iter()
        .any(|feed| feed.sample.is_some_and(|sample| sample.playing_ad))
    {
        return SeekPlan::AdBlocked;
    }
    plan_live_default(sample(&feeds, side).map(|sample| sample.seek_context()))
}

/// How a catch-up's start ended (Android's `NativeLiveRecoveryStartState`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveCatchUpResult {
    /// Planned before holding, and not `Requested`.
    PreflightRefused,
    /// A participant could not be held.
    HoldRefused,
    /// Planned again while held, and not `Requested` (or no longer admitted).
    RecheckRefused,
    /// The live-default seek was refused; `held`: the participants were held again.
    DispatchRefused { held: bool },
    /// Dispatched; settling.
    Started,
}

/// Why polling stopped early.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveCatchUpStop {
    TimedOut,
    AuthorizationLost,
}

/// Where a catch-up is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveCatchUpStep {
    /// Reading the participants before starting.
    Sampling,
    /// Reading them for the plan before holding.
    Preflight,
    /// Holding every participant.
    Holding,
    /// Reading the held participants for the plan again.
    Rechecking,
    /// Seeking the selected feed to its live default.
    Dispatching,
    /// Holding again after a refused seek.
    RefusalHolding,
    /// A canceled building delay's held feed plays on (nothing was held).
    PlayingBuild,
    /// Reading a pair's untouched feed for its buffered continuation.
    ReadingPeer,
    /// Dispatched: waiting for the next poll.
    Pending,
    /// A poll is reading the participants.
    PollReading,
    /// Holding every participant as polling stops.
    Stopping,
    /// A single feed's resume reads it before audio focus.
    ResumeReading,
    /// A single feed's resume waits for audio focus.
    ResumeFocusing,
    /// A single feed's resume reads it again with focus held.
    ResumeRechecking,
    /// A single feed was asked to play.
    ResumePlaying,
    /// Over.
    Done,
}

/// A catch-up's memory between steps.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveCatchUpState {
    /// The feed moved to its live default.
    pub side: FeedSide,
    /// Both feeds of a pair (A, B), or the one feed.
    pub participants: Vec<FeedSide>,
    /// A pair's building delay this canceled (#618): its held feed.
    pub canceled_build: Option<FeedSide>,
    /// It was playing, so it resumes once settled.
    pub resume: bool,
    /// The participants as read before starting.
    pub before: Vec<FeedSample>,
    /// The latest plan: preflight, recheck or the dispatch's reply.
    pub plan: SeekReply,
    pub result: Option<LiveCatchUpResult>,
    pub continuation: Option<ResumeContinuation>,
    /// The check's elapsed time when the seek was dispatched.
    pub started_ms: i64,
    /// The check's elapsed time when the current poll began.
    pub polled_ms: i64,
    pub stop: Option<LiveCatchUpStop>,
    pub step: LiveCatchUpStep,
}

/// What the host reports, each with a [`TransportCheck`] taken right after
/// (its elapsed time from any fixed point before the start).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveCatchUpEvent {
    /// Back to live for `side`. `participants`: both feeds of a pair (A,
    /// B), or the one feed. `busy`: another transaction holds the feeds.
    /// `available`: a single feed is attached to catch up. `canceled_build`:
    /// a pair's building delay this canceled, its held feed's side.
    Start {
        side: FeedSide,
        participants: Vec<FeedSide>,
        busy: bool,
        available: bool,
        canceled_build: Option<FeedSide>,
        check: TransportCheck,
    },
    /// The feeds a `Read` named, as sampled in order.
    Read {
        feeds: Vec<FeedSample>,
        check: TransportCheck,
    },
    /// The reply to `Hold`: whether every participant was held while the
    /// catch-up still owned them.
    Held { held: bool, check: TransportCheck },
    /// The reply to `SeekDefault`: the plan the player dispatched.
    SoughtDefault {
        plan: SeekReply,
        check: TransportCheck,
    },
    /// The reply to `Play`.
    Played {
        accepted: bool,
        check: TransportCheck,
    },
    /// The reply to `Focus`. A browser reports it granted.
    Focused {
        granted: bool,
        check: TransportCheck,
    },
    /// A poll while `Pending`.
    Poll { check: TransportCheck },
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveCatchUpAction {
    /// Sample `sides`, in order, and report `Read`.
    Read { sides: Vec<FeedSide> },
    /// Pause every participant in order, keeping the requested play state,
    /// and report `Held`.
    Hold,
    /// Seek `side` to its player's live default position (a pair's
    /// requested offset no longer holds) and report `SoughtDefault`.
    SeekDefault { side: FeedSide },
    /// Ask `side` to play and report `Played`.
    Play { side: FeedSide },
    /// Request audio focus and report `Focused`.
    Focus,
    /// Dispatched: return `plan` and poll (`Poll`) until it settles.
    Started { plan: SeekReply },
    /// Not settled yet: poll again later.
    Wait,
    /// Settled: resume the pair with `start` through
    /// [`transaction_resume_next`](crate::transaction_resume_next), from the
    /// last check.
    Resume { start: TransactionResumeStart },
    /// Over: if `pause`, pause playback (as the Pause control, with its own
    /// status) before showing the update's status; return `plan`.
    Finish { plan: SeekReply, pause: bool },
}

/// The new state, the next action and the Status line to show, if it
/// changes (after a `Finish`'s pause, before anything else).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveCatchUpUpdate {
    pub state: LiveCatchUpState,
    pub action: LiveCatchUpAction,
    pub status: Option<ViewerStatus>,
}

fn paired(state: &LiveCatchUpState) -> bool {
    state.participants.len() > 1
}

fn scope(state: &LiveCatchUpState) -> ViewerStatusScope {
    if paired(state) {
        ViewerStatusScope::Pair
    } else {
        ViewerStatusScope::Feed
    }
}

fn next(
    mut state: LiveCatchUpState,
    step: LiveCatchUpStep,
    action: LiveCatchUpAction,
    status: Option<ViewerStatus>,
) -> LiveCatchUpUpdate {
    state.step = step;
    LiveCatchUpUpdate {
        state,
        action,
        status,
    }
}

fn finish(
    state: LiveCatchUpState,
    plan: SeekReply,
    pause: bool,
    status: Option<ViewerStatus>,
) -> LiveCatchUpUpdate {
    next(
        state,
        LiveCatchUpStep::Done,
        LiveCatchUpAction::Finish { plan, pause },
        status,
    )
}

/// Ends without a status: the catch-up no longer owns the feeds.
fn silent(state: LiveCatchUpState) -> LiveCatchUpUpdate {
    finish(state, UNAVAILABLE, false, None)
}

fn read(state: LiveCatchUpState, step: LiveCatchUpStep) -> LiveCatchUpUpdate {
    let sides = state.participants.clone();
    next(state, step, LiveCatchUpAction::Read { sides }, None)
}

/// The plan as read, given the check after the read.
fn planned(state: &LiveCatchUpState, feeds: Vec<FeedSample>, check: TransportCheck) -> SeekReply {
    if !check.current || !check.admitted {
        return UNAVAILABLE;
    }
    let listed = state
        .participants
        .iter()
        .map(|side| FeedSample {
            side: *side,
            sample: sample(&feeds, *side),
        })
        .collect();
    reply(live_catch_up_plan(listed, state.side))
}

/// Where the start ended: the canceled build's feed plays on first if
/// nothing was held, then the result is judged.
fn started(
    mut state: LiveCatchUpState,
    result: LiveCatchUpResult,
    plan: SeekReply,
    check: TransportCheck,
) -> LiveCatchUpUpdate {
    state.result = Some(result);
    state.plan = plan;
    if result == LiveCatchUpResult::PreflightRefused
        && let Some(side) = state.canceled_build
    {
        return next(
            state,
            LiveCatchUpStep::PlayingBuild,
            LiveCatchUpAction::Play { side },
            None,
        );
    }
    judged(state, check)
}

fn judged(state: LiveCatchUpState, check: TransportCheck) -> LiveCatchUpUpdate {
    let Some(result) = state.result else {
        return silent(state);
    };
    if !check.current {
        return silent(state);
    }
    let scope = scope(&state);
    if paired(&state) && !check.admitted {
        return match result {
            // A published catch-up is canceled and held.
            LiveCatchUpResult::Started => finish(
                state,
                UNAVAILABLE,
                true,
                Some(ViewerStatus::CatchUpAuthorizationLost { scope, held: true }),
            ),
            LiveCatchUpResult::HoldRefused => finish(
                state,
                UNAVAILABLE,
                false,
                Some(ViewerStatus::CatchUpHoldRefused {
                    scope,
                    canceled_build: false,
                }),
            ),
            LiveCatchUpResult::DispatchRefused { held } => finish(
                state,
                UNAVAILABLE,
                false,
                Some(ViewerStatus::CatchUpRefused {
                    scope,
                    held,
                    canceled_build: false,
                }),
            ),
            _ => finish(
                state,
                UNAVAILABLE,
                false,
                Some(ViewerStatus::CatchUpNotAdmitted),
            ),
        };
    }
    let plan = state.plan;
    // Back to live canceled a building delay before this status (#618).
    let canceled_build = state.canceled_build.is_some();
    match result {
        LiveCatchUpResult::PreflightRefused | LiveCatchUpResult::RecheckRefused => finish(
            state,
            plan,
            false,
            Some(ViewerStatus::CatchUpNotDispatched {
                outcome: plan.outcome,
                canceled_build,
            }),
        ),
        LiveCatchUpResult::HoldRefused => finish(
            state,
            plan,
            false,
            Some(ViewerStatus::CatchUpHoldRefused {
                scope,
                canceled_build,
            }),
        ),
        LiveCatchUpResult::DispatchRefused { held } => finish(
            state,
            plan,
            false,
            Some(ViewerStatus::CatchUpRefused {
                scope,
                held,
                canceled_build,
            }),
        ),
        LiveCatchUpResult::Started if paired(&state) => {
            let peer = if state.side == FeedSide::A {
                FeedSide::B
            } else {
                FeedSide::A
            };
            next(
                state,
                LiveCatchUpStep::ReadingPeer,
                LiveCatchUpAction::Read { sides: vec![peer] },
                None,
            )
        }
        LiveCatchUpResult::Started => pending(state),
    }
}

fn pending(state: LiveCatchUpState) -> LiveCatchUpUpdate {
    let plan = state.plan;
    let canceled_build = state.canceled_build.is_some();
    next(
        state,
        LiveCatchUpStep::Pending,
        LiveCatchUpAction::Started { plan },
        Some(ViewerStatus::CatchUpRequested { canceled_build }),
    )
}

/// Polling stops: every participant is held, then the reason is shown.
fn stop(mut state: LiveCatchUpState, reason: LiveCatchUpStop) -> LiveCatchUpUpdate {
    state.stop = Some(reason);
    next(
        state,
        LiveCatchUpStep::Stopping,
        LiveCatchUpAction::Hold,
        None,
    )
}

fn since(state: &LiveCatchUpState, check: TransportCheck) -> i64 {
    check
        .elapsed_ms
        .checked_sub(state.started_ms)
        .unwrap_or(i64::MAX)
}

fn poll(mut state: LiveCatchUpState, check: TransportCheck) -> LiveCatchUpUpdate {
    if !check.current {
        return silent(state);
    }
    if settle_expired(since(&state, check)) {
        return stop(state, LiveCatchUpStop::TimedOut);
    }
    if !check.admitted {
        return stop(state, LiveCatchUpStop::AuthorizationLost);
    }
    state.polled_ms = check.elapsed_ms;
    read(state, LiveCatchUpStep::PollReading)
}

/// A single feed held ready, live inside its window.
fn live_in_window(value: Option<TimingSample>) -> bool {
    value.is_some_and(|value| {
        value.live
            && matches!(
                (value.position_ms, value.duration_ms),
                (Some(position), Some(duration)) if duration > 0 && (0..=duration).contains(&position)
            )
    })
}

fn polled(
    state: LiveCatchUpState,
    feeds: Vec<FeedSample>,
    check: TransportCheck,
) -> LiveCatchUpUpdate {
    if !check.current {
        return silent(state);
    }
    if !check.admitted {
        return stop(state, LiveCatchUpStop::AuthorizationLost);
    }
    if check.elapsed_ms < state.polled_ms || settle_expired(since(&state, check)) {
        return stop(state, LiveCatchUpStop::TimedOut);
    }
    let settled = state
        .participants
        .iter()
        .all(|side| sample(&feeds, *side).is_some_and(|sample| sample.held_ready()))
        && live_in_window(sample(&feeds, state.side));
    if !settled {
        return next(
            state,
            LiveCatchUpStep::Pending,
            LiveCatchUpAction::Wait,
            None,
        );
    }
    let scope = scope(&state);
    if paired(&state) {
        if !state.resume {
            let plan = state.plan;
            return finish(
                state,
                plan,
                false,
                Some(ViewerStatus::CatchUpSettled { scope }),
            );
        }
        let start = TransactionResumeStart {
            transaction: ViewerTransaction::CatchUp,
            targeted: vec![ResumeTarget {
                side: state.side,
                live_clock: true,
            }],
            continuation: state.continuation,
            proofs: None,
            keep_status: false,
        };
        return next(
            state,
            LiveCatchUpStep::Done,
            LiveCatchUpAction::Resume { start },
            None,
        );
    }
    let status = Some(ViewerStatus::CatchUpSettled { scope });
    if !state.resume {
        let plan = state.plan;
        return finish(state, plan, false, status);
    }
    // A single feed that was playing resumes on its own.
    if !check.admitted {
        return cannot_resume(state);
    }
    let side = state.side;
    next(
        state,
        LiveCatchUpStep::ResumeReading,
        LiveCatchUpAction::Read { sides: vec![side] },
        status,
    )
}

fn cannot_resume(state: LiveCatchUpState) -> LiveCatchUpUpdate {
    let plan = state.plan;
    finish(
        state,
        plan,
        true,
        Some(ViewerStatus::BackToLiveCannotResume),
    )
}

/// A single feed held ready, live inside its window, still admitted.
fn resumable(feeds: &[FeedSample], side: FeedSide, check: TransportCheck) -> bool {
    let value = sample(feeds, side);
    check.admitted && value.is_some_and(|value| value.held_ready()) && live_in_window(value)
}

fn begin(
    side: FeedSide,
    participants: Vec<FeedSide>,
    busy: bool,
    available: bool,
    canceled_build: Option<FeedSide>,
    check: TransportCheck,
) -> LiveCatchUpUpdate {
    let state = LiveCatchUpState {
        side,
        participants,
        canceled_build,
        resume: false,
        before: Vec::new(),
        plan: UNAVAILABLE,
        result: None,
        continuation: None,
        started_ms: 0,
        polled_ms: 0,
        stop: None,
        step: LiveCatchUpStep::Sampling,
    };
    if busy {
        return finish(state, UNAVAILABLE, false, Some(ViewerStatus::CatchUpBusy));
    }
    if !available || !state.participants.contains(&side) {
        return finish(
            state,
            UNAVAILABLE,
            false,
            Some(ViewerStatus::CatchUpNeedsLiveFeed),
        );
    }
    if !check.current || paired(&state) && !check.admitted {
        return silent(state);
    }
    read(state, LiveCatchUpStep::Sampling)
}

/// One step of a catch-up (`None` with `Start` begins one). An event that
/// does not fit the step ends it without a status.
#[export]
pub fn live_catch_up_next(
    state: Option<LiveCatchUpState>,
    event: LiveCatchUpEvent,
) -> LiveCatchUpUpdate {
    let state = match (state, event) {
        (
            None,
            LiveCatchUpEvent::Start {
                side,
                participants,
                busy,
                available,
                canceled_build,
                check,
            },
        ) => return begin(side, participants, busy, available, canceled_build, check),
        (None, _) => {
            return silent(LiveCatchUpState {
                side: FeedSide::A,
                participants: Vec::new(),
                canceled_build: None,
                resume: false,
                before: Vec::new(),
                plan: UNAVAILABLE,
                result: None,
                continuation: None,
                started_ms: 0,
                polled_ms: 0,
                stop: None,
                step: LiveCatchUpStep::Done,
            });
        }
        (Some(state), event) => (state, event),
    };
    let (mut state, event) = state;
    match (state.step, event) {
        (LiveCatchUpStep::Sampling, LiveCatchUpEvent::Read { feeds, check }) => {
            if !check.current || paired(&state) && !check.admitted {
                return silent(state);
            }
            let value = |side: FeedSide| sample(&feeds, side);
            state.resume = if paired(&state) {
                state.canceled_build.is_some()
                    || state.participants.iter().all(|side| {
                        value(*side).is_some_and(|sample| sample.playing && sample.play_requested)
                    })
            } else {
                value(state.side).is_some_and(|sample| {
                    sample.ready && sample.playing && sample.play_requested && !sample.playing_ad
                })
            };
            state.before = feeds;
            if !check.admitted {
                return started(
                    state,
                    LiveCatchUpResult::PreflightRefused,
                    UNAVAILABLE,
                    check,
                );
            }
            read(state, LiveCatchUpStep::Preflight)
        }
        (LiveCatchUpStep::Preflight, LiveCatchUpEvent::Read { feeds, check }) => {
            let plan = planned(&state, feeds, check);
            if plan.outcome != SeekOutcome::Requested {
                return started(state, LiveCatchUpResult::PreflightRefused, plan, check);
            }
            state.plan = plan;
            next(
                state,
                LiveCatchUpStep::Holding,
                LiveCatchUpAction::Hold,
                None,
            )
        }
        (LiveCatchUpStep::Holding, LiveCatchUpEvent::Held { held, check }) => {
            if !held {
                return started(state, LiveCatchUpResult::HoldRefused, UNAVAILABLE, check);
            }
            if !check.current {
                return started(state, LiveCatchUpResult::RecheckRefused, UNAVAILABLE, check);
            }
            read(state, LiveCatchUpStep::Rechecking)
        }
        (LiveCatchUpStep::Rechecking, LiveCatchUpEvent::Read { feeds, check }) => {
            // Holding may change a window, command, membership or
            // authorization: the preflight plan never authorizes the dispatch.
            let plan = planned(&state, feeds, check);
            if plan.outcome != SeekOutcome::Requested {
                return started(state, LiveCatchUpResult::RecheckRefused, plan, check);
            }
            state.plan = plan;
            let side = state.side;
            next(
                state,
                LiveCatchUpStep::Dispatching,
                LiveCatchUpAction::SeekDefault { side },
                None,
            )
        }
        (LiveCatchUpStep::Dispatching, LiveCatchUpEvent::SoughtDefault { plan, check }) => {
            let still_current = check.current && check.admitted;
            let accepted = matches!(plan.outcome, SeekOutcome::Requested | SeekOutcome::NoChange);
            if !accepted || !still_current {
                state.plan = if still_current { plan } else { UNAVAILABLE };
                if !check.current {
                    let plan = state.plan;
                    return started(
                        state,
                        LiveCatchUpResult::DispatchRefused { held: false },
                        plan,
                        check,
                    );
                }
                return next(
                    state,
                    LiveCatchUpStep::RefusalHolding,
                    LiveCatchUpAction::Hold,
                    None,
                );
            }
            state.started_ms = check.elapsed_ms;
            started(state, LiveCatchUpResult::Started, plan, check)
        }
        (LiveCatchUpStep::RefusalHolding, LiveCatchUpEvent::Held { held, check }) => {
            let plan = state.plan;
            started(
                state,
                LiveCatchUpResult::DispatchRefused { held },
                plan,
                check,
            )
        }
        (LiveCatchUpStep::PlayingBuild, LiveCatchUpEvent::Played { check, .. }) => {
            judged(state, check)
        }
        (LiveCatchUpStep::ReadingPeer, LiveCatchUpEvent::Read { feeds, check }) => {
            if !check.current {
                return silent(state);
            }
            if !check.admitted {
                return finish(state, UNAVAILABLE, true, None);
            }
            let peer = if state.side == FeedSide::A {
                FeedSide::B
            } else {
                FeedSide::A
            };
            state.continuation =
                buffered_continuation_clock(sample(&state.before, peer), sample(&feeds, peer)).map(
                    |held_clock_ms| ResumeContinuation {
                        side: peer,
                        held_clock_ms,
                    },
                );
            pending(state)
        }
        (LiveCatchUpStep::Pending, LiveCatchUpEvent::Poll { check }) => poll(state, check),
        (LiveCatchUpStep::PollReading, LiveCatchUpEvent::Read { feeds, check }) => {
            polled(state, feeds, check)
        }
        (LiveCatchUpStep::Stopping, LiveCatchUpEvent::Held { held, check }) => {
            if !check.current {
                return silent(state);
            }
            let scope = scope(&state);
            let status = match state.stop {
                Some(LiveCatchUpStop::AuthorizationLost) => {
                    ViewerStatus::CatchUpAuthorizationLost { scope, held }
                }
                _ => ViewerStatus::CatchUpTimedOut { scope, held },
            };
            let plan = state.plan;
            finish(state, plan, false, Some(status))
        }
        (LiveCatchUpStep::ResumeReading, LiveCatchUpEvent::Read { feeds, check }) => {
            if !check.current {
                return silent(state);
            }
            if !resumable(&feeds, state.side, check) {
                return cannot_resume(state);
            }
            next(
                state,
                LiveCatchUpStep::ResumeFocusing,
                LiveCatchUpAction::Focus,
                None,
            )
        }
        (LiveCatchUpStep::ResumeFocusing, LiveCatchUpEvent::Focused { granted, check }) => {
            if !check.current {
                return silent(state);
            }
            if !granted || !check.admitted {
                return cannot_resume(state);
            }
            let side = state.side;
            next(
                state,
                LiveCatchUpStep::ResumeRechecking,
                LiveCatchUpAction::Read { sides: vec![side] },
                None,
            )
        }
        (LiveCatchUpStep::ResumeRechecking, LiveCatchUpEvent::Read { feeds, check }) => {
            if !check.current {
                return silent(state);
            }
            if !resumable(&feeds, state.side, check) {
                return cannot_resume(state);
            }
            let side = state.side;
            next(
                state,
                LiveCatchUpStep::ResumePlaying,
                LiveCatchUpAction::Play { side },
                None,
            )
        }
        (LiveCatchUpStep::ResumePlaying, LiveCatchUpEvent::Played { accepted, check }) => {
            if !check.current {
                return silent(state);
            }
            if !accepted || !check.admitted {
                return cannot_resume(state);
            }
            let plan = state.plan;
            finish(state, plan, false, Some(ViewerStatus::BackToLiveRequested))
        }
        _ => silent(state),
    }
}
