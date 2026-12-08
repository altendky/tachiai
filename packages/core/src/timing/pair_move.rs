//! Moving the feeds together for a skip, Live or Start over (#655, #660,
//! #1299): Android's `NativeMixedPair.moveTogether` and, for a single feed,
//! `PrototypePlaybackController.seekSingle`.
//!
//! A sans-IO step machine. The host samples its players, carries out each
//! action (hold both feeds, seek one feed to an absolute window position,
//! resume unmoved feeds) and reports what its player did. A pair plans while
//! both play, holds both, plans again on the held feeds and moves only if the
//! plans agree. It then seeks each target in turn, accepting a reply only for
//! the exact target; a refused seek returns every feed already asked to its
//! start point. A single feed is sought directly and keeps its play state.
//!
//! A pair's moved feeds then settle: the host polls, reading both feeds,
//! until each target is reached within the settle tolerance or the 8 s limit
//! passes. Both resume through [`transaction_resume_next`](crate::transaction_resume_next).

use super::{
    FeedSample, FeedSide, PairSkipPlan, ResumeProof, ResumeTarget, SeekOutcome, SkipTarget,
    TransactionResumeStart, TransportCheck,
};
use crate::{
    SkipHoldRefusal, ViewerStatus, ViewerTransaction, export, held_ready, live_plan,
    pair_skip_plan, replay_start_plan, settle_expired, skip_hold_refusal, skip_plan_drift,
    skip_settle_tolerance_ms, skip_target_settled,
};

/// What moves: a skip or scrub by `delta_ms`, Live, or Start over beside a
/// live feed (only the replays move to their start).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairMoveKind {
    Skip { delta_ms: i64 },
    Live,
    ReplayStart,
}

fn plan(kind: PairMoveKind, feeds: Vec<FeedSample>) -> PairSkipPlan {
    match kind {
        PairMoveKind::Skip { delta_ms } => pair_skip_plan(feeds, delta_ms),
        PairMoveKind::Live => live_plan(feeds),
        PairMoveKind::ReplayStart => replay_start_plan(feeds),
    }
}

fn moved(plan: &PairSkipPlan) -> bool {
    matches!(plan.outcome, SeekOutcome::Requested | SeekOutcome::Clamped)
}

fn unavailable(blocked_by: Option<FeedSide>) -> PairSkipPlan {
    PairSkipPlan {
        outcome: SeekOutcome::Unavailable,
        movement_ms: 0,
        targets: Vec::new(),
        blocked_by,
        limited_by: None,
        limited_at_live: false,
        keeps_offset: true,
    }
}

/// Where a move is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairMoveStep {
    /// Waiting for the host to hold both feeds.
    Holding,
    /// Seeking the planned targets, one after another.
    Dispatching,
    /// Returning the feeds already asked to their start points.
    RollingBack,
    /// Nothing moved; waiting for the host to resume the feeds.
    Resuming,
    /// Every target was accepted; the host polls until they settle.
    Settling,
    /// A settle poll is reading both feeds.
    SettleReading,
    /// Over.
    Done,
}

/// A move's memory between steps.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairMoveState {
    pub movement: PairMoveKind,
    /// A pair holds both feeds; a single feed is sought without a hold.
    pub hold: bool,
    /// The move canceled a building delay (#618).
    pub canceled_build: bool,
    /// Both feeds resume once the move settles (or moved nothing).
    pub resume: bool,
    /// Whether the requested offset was valid before the move.
    pub adjustment_valid: bool,
    /// The feeds as sampled before holding.
    pub before: Vec<FeedSample>,
    /// The plan made before holding.
    pub initial: PairSkipPlan,
    /// The plan being dispatched: the held recheck for a pair, the initial
    /// plan for a single feed.
    pub plan: Option<PairSkipPlan>,
    /// The targets sought so far, including a refused one.
    pub dispatched: Vec<SkipTarget>,
    /// The feed whose seek was refused.
    pub refused_by: Option<FeedSide>,
    /// How many dispatched targets have been returned to their start.
    pub rolled_back: i64,
    /// Every rollback so far was accepted.
    pub restored: bool,
    /// Why nothing moved after holding.
    pub reason: Option<SkipHoldRefusal>,
    /// The plan returned when nothing moved after holding.
    pub unmoved: Option<PairSkipPlan>,
    /// The elapsed time a settle poll began at.
    pub polled_ms: i64,
    pub step: PairMoveStep,
}

/// What the host reports.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairMoveEvent {
    /// Starts a `movement` from `feeds` as sampled now (every listed feed, a
    /// missing one as no sample). `hold`: a pair, whose feeds are held while
    /// they move; false for a single feed. `delay_building`: a pair's
    /// building delay this move cancels (#618), which means the pair was
    /// playing; its held feed's sample is given as if restored. A host
    /// without building delay passes false. `adjustment_valid`: whether the
    /// requested offset is valid now.
    Start {
        movement: PairMoveKind,
        feeds: Vec<FeedSample>,
        hold: bool,
        delay_building: bool,
        adjustment_valid: bool,
    },
    /// Both feeds were held (paused, keeping the requested play state) and
    /// sampled again.
    Held { feeds: Vec<FeedSample> },
    /// The hold was refused (a pause refused, or the pair no longer
    /// admitted) before anything was sought.
    HoldRefused,
    /// The move lost its authority over the feeds (another command, a
    /// replaced feed, the pair no longer admitted).
    Lost,
    /// The player's reply to the last `Seek`: what it accepted.
    Sought {
        outcome: SeekOutcome,
        target_ms: Option<i64>,
    },
    /// The reply to `ResumeUnmoved`: whether both feeds play on.
    Resumed { resumed: bool },
    /// A settle poll begins; `check` as of now, its time since `Settle`.
    SettlePoll { check: TransportCheck },
    /// The reply to `SettleRead`: both feeds as sampled, then `check`.
    SettleRead {
        feeds: Vec<FeedSample>,
        check: TransportCheck,
    },
}

/// How a move ends.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairMoveOutcome {
    /// What the move returns: the plan that moved, or why nothing moved.
    pub plan: PairSkipPlan,
    /// Why a pair moved nothing after holding both feeds (#660).
    pub reason: Option<SkipHoldRefusal>,
    /// The Status line. `None` keeps the status from before the move.
    pub status: Option<ViewerStatus>,
    /// Pause both feeds before setting the status.
    pub pause: bool,
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairMoveAction {
    /// Hold both feeds (pause them, keeping the requested play state), check
    /// the pair is still admitted and sample them again: `Held`, or
    /// `HoldRefused`.
    Hold,
    /// Seek `side` to the window position `target_ms` and report what the
    /// player accepted (`Sought`). A dispatch seek (`rollback` false) is
    /// admitted first and its reply counts only while the move still owns
    /// the feeds; otherwise report `Lost`. A rollback seek is always made.
    Seek {
        side: FeedSide,
        target_ms: i64,
        rollback: bool,
    },
    /// Nothing moved: if `resume`, play both on (a canceled building delay's
    /// held feed returns to its previous relationship first). Report
    /// `Resumed`; a move that no longer owns the feeds just returns `plan`
    /// with `reason`.
    ResumeUnmoved {
        resume: bool,
        plan: PairSkipPlan,
        reason: SkipHoldRefusal,
    },
    /// Every target was accepted: keep the status from before the move,
    /// note the time and return `plan`; then poll (`SettlePoll`) until the
    /// targets settle. A move that lost the feeds reports `Lost`.
    Settle {
        plan: PairSkipPlan,
        targets: Vec<SkipTarget>,
        resume: bool,
        tolerance_ms: i64,
    },
    /// Sample both feeds, A then B, and report `SettleRead`.
    SettleRead,
    /// Not settled yet: poll again later.
    SettleWait,
    /// Settled and held: resume both with `start` through
    /// [`transaction_resume_next`](crate::transaction_resume_next), from the
    /// last check.
    Resume { start: TransactionResumeStart },
    /// Settled and not resuming: restore the status from before the move.
    Settled,
    /// The move is over.
    Finish { outcome: PairMoveOutcome },
}

/// The new state, the next action and, when it changes, whether the
/// requested offset is valid.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairMoveUpdate {
    pub state: PairMoveState,
    pub action: PairMoveAction,
    pub adjustment_valid: Option<bool>,
}

fn accepted(outcome: SeekOutcome, target_ms: Option<i64>, expected: i64) -> bool {
    matches!(outcome, SeekOutcome::Requested | SeekOutcome::NoChange) && target_ms == Some(expected)
}

fn finish(mut state: PairMoveState, outcome: PairMoveOutcome) -> PairMoveUpdate {
    state.step = PairMoveStep::Done;
    PairMoveUpdate {
        state,
        action: PairMoveAction::Finish { outcome },
        adjustment_valid: None,
    }
}

fn plain(plan: PairSkipPlan) -> PairMoveOutcome {
    PairMoveOutcome {
        plan,
        reason: None,
        status: None,
        pause: false,
    }
}

fn refuse(status: ViewerStatus) -> PairMoveOutcome {
    PairMoveOutcome {
        plan: unavailable(None),
        reason: None,
        status: Some(status),
        pause: true,
    }
}

fn unmoved(
    mut state: PairMoveState,
    plan: PairSkipPlan,
    reason: SkipHoldRefusal,
) -> PairMoveUpdate {
    state.step = PairMoveStep::Resuming;
    state.reason = Some(reason);
    state.unmoved = Some(plan.clone());
    PairMoveUpdate {
        action: PairMoveAction::ResumeUnmoved {
            resume: state.resume,
            plan,
            reason,
        },
        state,
        adjustment_valid: None,
    }
}

/// Seeks the next target, or settles once all were accepted.
fn dispatch_next(mut state: PairMoveState) -> PairMoveUpdate {
    let plan = state.plan.clone().unwrap_or_else(|| unavailable(None));
    match plan.targets.get(state.dispatched.len()).copied() {
        Some(target) => {
            state.step = PairMoveStep::Dispatching;
            state.dispatched.push(target);
            // Until every seek is accepted, one feed may have moved alone.
            let adjustment_valid = state.hold.then_some(false);
            PairMoveUpdate {
                state,
                action: PairMoveAction::Seek {
                    side: target.side,
                    target_ms: target.target_ms,
                    rollback: false,
                },
                adjustment_valid,
            }
        }
        None if !state.hold => finish(state, plain(plan)),
        None => {
            state.step = PairMoveStep::Settling;
            // Feeds moved by different amounts no longer hold the requested offset.
            let adjustment_valid = Some(state.adjustment_valid && plan.keeps_offset);
            PairMoveUpdate {
                action: PairMoveAction::Settle {
                    tolerance_ms: skip_settle_tolerance_ms(plan.targets.clone()),
                    targets: plan.targets.clone(),
                    resume: state.resume,
                    plan,
                },
                state,
                adjustment_valid,
            }
        }
    }
}

/// Returns the next dispatched feed to its start point, or ends the move.
fn roll_back_next(mut state: PairMoveState) -> PairMoveUpdate {
    let next = usize::try_from(state.rolled_back).unwrap_or(usize::MAX);
    match state.dispatched.get(next).copied() {
        Some(target) => {
            state.step = PairMoveStep::RollingBack;
            PairMoveUpdate {
                state,
                action: PairMoveAction::Seek {
                    side: target.side,
                    target_ms: target.from_ms,
                    rollback: true,
                },
                adjustment_valid: None,
            }
        }
        None => {
            // If a rollback was refused, the requested offset is unknown.
            let adjustment_valid = Some(state.adjustment_valid && state.restored);
            let side = state.refused_by.unwrap_or(FeedSide::A);
            let mut update = finish(state, refuse(ViewerStatus::SkipRefusedBy { side }));
            update.adjustment_valid = adjustment_valid;
            update
        }
    }
}

fn start(
    kind: PairMoveKind,
    feeds: Vec<FeedSample>,
    hold: bool,
    delay_building: bool,
    adjustment_valid: bool,
) -> PairMoveUpdate {
    let initial = plan(kind, feeds.clone());
    // A building delay means the pair was playing.
    let resume = hold
        && (delay_building
            || !feeds.is_empty()
                && feeds
                    .iter()
                    .all(|feed| feed.sample.is_some_and(|sample| sample.play_requested)));
    let state = PairMoveState {
        movement: kind,
        hold,
        canceled_build: hold && delay_building,
        resume,
        adjustment_valid,
        before: feeds,
        initial: initial.clone(),
        plan: None,
        dispatched: Vec::new(),
        refused_by: None,
        rolled_back: 0,
        restored: true,
        reason: None,
        unmoved: None,
        polled_ms: 0,
        step: PairMoveStep::Holding,
    };
    if !moved(&initial) {
        return finish(state, plain(initial));
    }
    if !hold {
        return dispatch_next(PairMoveState {
            plan: Some(initial),
            ..state
        });
    }
    PairMoveUpdate {
        state,
        action: PairMoveAction::Hold,
        adjustment_valid: None,
    }
}

fn held(state: PairMoveState, feeds: Vec<FeedSample>) -> PairMoveUpdate {
    let sample = |samples: &[FeedSample], side: FeedSide| {
        samples
            .iter()
            .find(|feed| feed.side == side)
            .and_then(|feed| feed.sample)
    };
    // Every feed listed before holding must be held on a ready frame.
    let not_ready = feeds
        .iter()
        .map(|feed| feed.side)
        .chain(state.before.iter().map(|feed| feed.side))
        .find(|side| !sample(&feeds, *side).is_some_and(|sample| sample.held_ready()));
    if let Some(side) = not_ready {
        return unmoved(
            state,
            unavailable(Some(side)),
            SkipHoldRefusal::NotReady { side: Some(side) },
        );
    }
    // Recheck the held feeds with the same plan. A playing feed's position,
    // and a live point taken from the continuous live offset, advance
    // between the two reads, so targets agree within a small tolerance; the
    // held targets are the ones dispatched (#660).
    let fresh = plan(state.movement, feeds.clone());
    if !moved(&fresh) {
        let reason = skip_hold_refusal(fresh.clone());
        return unmoved(state, fresh, reason);
    }
    // Name the feed whose own move changed; a shared move changes for both.
    let one = |samples: &[FeedSample], side: FeedSide| {
        plan(
            state.movement,
            vec![FeedSample {
                side,
                sample: sample(samples, side),
            }],
        )
    };
    let drifted = skip_plan_drift(state.initial.clone(), fresh.clone()).map(|shared| {
        FeedSide::BOTH
            .into_iter()
            .find(|side| skip_plan_drift(one(&state.before, *side), one(&feeds, *side)).is_some())
            .unwrap_or(shared)
    });
    if let Some(side) = drifted {
        return unmoved(
            state,
            unavailable(Some(side)),
            SkipHoldRefusal::Changed { side: Some(side) },
        );
    }
    dispatch_next(PairMoveState {
        plan: Some(fresh),
        ..state
    })
}

fn sought(
    mut state: PairMoveState,
    outcome: SeekOutcome,
    target_ms: Option<i64>,
) -> PairMoveUpdate {
    match state.step {
        PairMoveStep::Dispatching => {
            let Some(target) = state.dispatched.last().copied() else {
                return finish(state, plain(unavailable(None)));
            };
            if accepted(outcome, target_ms, target.target_ms) {
                return dispatch_next(state);
            }
            if !state.hold {
                let blocked_by = Some(target.side);
                return finish(
                    state,
                    PairMoveOutcome {
                        plan: unavailable(blocked_by),
                        reason: None,
                        status: Some(ViewerStatus::FeedSkipRefused),
                        pause: false,
                    },
                );
            }
            // An uncertain reply may still have moved this feed, so it is
            // returned too.
            state.refused_by = Some(target.side);
            roll_back_next(state)
        }
        PairMoveStep::RollingBack => {
            let next = usize::try_from(state.rolled_back).unwrap_or(usize::MAX);
            if let Some(target) = state.dispatched.get(next).copied() {
                if !accepted(outcome, target_ms, target.from_ms) {
                    state.restored = false;
                }
                state.rolled_back = state.rolled_back.saturating_add(1);
            }
            roll_back_next(state)
        }
        _ => finish(state, plain(unavailable(None))),
    }
}

fn settle_action(
    mut state: PairMoveState,
    step: PairMoveStep,
    action: PairMoveAction,
) -> PairMoveUpdate {
    state.step = step;
    PairMoveUpdate {
        state,
        action,
        adjustment_valid: None,
    }
}

/// Polling stops without a status once the move no longer owns the feeds.
fn abandoned(state: PairMoveState) -> PairMoveUpdate {
    let plan = state.plan.clone().unwrap_or_else(|| unavailable(None));
    finish(state, plain(plan))
}

fn settle_poll(mut state: PairMoveState, check: TransportCheck) -> PairMoveUpdate {
    if !check.current {
        return abandoned(state);
    }
    if !check.admitted || settle_expired(check.elapsed_ms) {
        return finish(state, refuse(ViewerStatus::SkipCheckFailed));
    }
    state.polled_ms = check.elapsed_ms;
    settle_action(
        state,
        PairMoveStep::SettleReading,
        PairMoveAction::SettleRead,
    )
}

fn settle_read(
    state: PairMoveState,
    feeds: Vec<FeedSample>,
    check: TransportCheck,
) -> PairMoveUpdate {
    if !check.current {
        return abandoned(state);
    }
    if !check.admitted {
        return finish(state, refuse(ViewerStatus::SkipAuthorizationLost));
    }
    if check.elapsed_ms < state.polled_ms || settle_expired(check.elapsed_ms) {
        return finish(state, refuse(ViewerStatus::SkipCheckTimedOut));
    }
    let sample = |side: FeedSide| {
        feeds
            .iter()
            .find(|feed| feed.side == side)
            .and_then(|feed| feed.sample)
    };
    let plan = state.plan.clone().unwrap_or_else(|| unavailable(None));
    let tolerance_ms = skip_settle_tolerance_ms(plan.targets.clone());
    let settled = FeedSide::BOTH
        .into_iter()
        .all(|side| held_ready(sample(side)))
        && plan
            .targets
            .iter()
            .all(|target| skip_target_settled(sample(target.side), *target, tolerance_ms));
    if !settled {
        return settle_action(state, PairMoveStep::Settling, PairMoveAction::SettleWait);
    }
    if !state.resume {
        return settle_action(state, PairMoveStep::Done, PairMoveAction::Settled);
    }
    let start = TransactionResumeStart {
        transaction: ViewerTransaction::Skip,
        targeted: plan
            .targets
            .iter()
            .map(|target| ResumeTarget {
                side: target.side,
                live_clock: target.live_clock,
            })
            .collect(),
        continuation: None,
        proofs: Some(
            plan.targets
                .iter()
                .map(|target| ResumeProof {
                    side: target.side,
                    target_clock_ms: target.target_clock_ms,
                    live_clock: target.live_clock,
                    tolerance_ms,
                })
                .collect(),
        ),
        keep_status: true,
    };
    settle_action(state, PairMoveStep::Done, PairMoveAction::Resume { start })
}

/// One step of a move (`None` with `Start` begins one). An event that does
/// not fit the move's step ends it with nothing moved.
#[export]
pub fn pair_move_next(state: Option<PairMoveState>, event: PairMoveEvent) -> PairMoveUpdate {
    let state = match (state, event) {
        (
            None,
            PairMoveEvent::Start {
                movement,
                feeds,
                hold,
                delay_building,
                adjustment_valid,
            },
        ) => return start(movement, feeds, hold, delay_building, adjustment_valid),
        (Some(state), event) => match (state.step, event) {
            (PairMoveStep::Holding, PairMoveEvent::Held { feeds }) => return held(state, feeds),
            (PairMoveStep::Holding, PairMoveEvent::HoldRefused) => {
                return finish(state, plain(unavailable(None)));
            }
            (
                PairMoveStep::Dispatching | PairMoveStep::RollingBack,
                PairMoveEvent::Sought { outcome, target_ms },
            ) => return sought(state, outcome, target_ms),
            (PairMoveStep::Resuming, PairMoveEvent::Resumed { resumed }) => {
                let reason = state
                    .reason
                    .unwrap_or(SkipHoldRefusal::NotReady { side: None });
                let plan = state.unmoved.clone().unwrap_or_else(|| unavailable(None));
                let status = ViewerStatus::SkipUnmoved {
                    reason,
                    canceled_build: state.canceled_build,
                    resumed,
                };
                return finish(
                    state,
                    PairMoveOutcome {
                        plan,
                        reason: Some(reason),
                        status: Some(status),
                        pause: false,
                    },
                );
            }
            (PairMoveStep::Settling, PairMoveEvent::SettlePoll { check }) => {
                return settle_poll(state, check);
            }
            (PairMoveStep::SettleReading, PairMoveEvent::SettleRead { feeds, check }) => {
                return settle_read(state, feeds, check);
            }
            // A single feed that is no longer admitted is not sought.
            (PairMoveStep::Dispatching, PairMoveEvent::Lost) if !state.hold => {
                return finish(state, plain(unavailable(None)));
            }
            (
                PairMoveStep::Holding
                | PairMoveStep::Dispatching
                | PairMoveStep::RollingBack
                | PairMoveStep::Settling
                | PairMoveStep::SettleReading,
                PairMoveEvent::Lost,
            ) if state.hold => {
                return finish(state, refuse(ViewerStatus::SkipAuthorizationLost));
            }
            _ => state,
        },
        (None, _) => {
            return PairMoveUpdate {
                state: PairMoveState {
                    movement: PairMoveKind::Live,
                    hold: false,
                    canceled_build: false,
                    resume: false,
                    adjustment_valid: false,
                    before: Vec::new(),
                    initial: unavailable(None),
                    plan: None,
                    dispatched: Vec::new(),
                    refused_by: None,
                    rolled_back: 0,
                    restored: true,
                    reason: None,
                    unmoved: None,
                    polled_ms: 0,
                    step: PairMoveStep::Done,
                },
                action: PairMoveAction::Finish {
                    outcome: plain(unavailable(None)),
                },
                adjustment_valid: None,
            };
        }
    };
    finish(state, plain(unavailable(None)))
}
