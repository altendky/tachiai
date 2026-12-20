//! A Timing step, a direct shift or a marked alignment, held until it
//! settles (#1377): Android's `NativeMixedPair.shift`, `shiftRelative`,
//! `alignRelative` and their settle poll, and the web's `adjustHeld`.
//!
//! A sans-IO step machine. The host samples both feeds and starts a step.
//! The core plans it: a Timing step moves the one feed `relative_nudge_plan`
//! selects by the whole step; a direct shift moves the named feed; a marked
//! alignment makes the exact correction `marked_alignment_plan` splits across
//! both windows. A plan that needs more recorded history may build a delay
//! instead (#618), on a host that can. A refusal holds nothing.
//!
//! Otherwise the host holds both feeds and samples them again. A marked
//! alignment plans again on the held feeds and reads each moved feed just
//! before seeking it, so a target is confirmed on its feed's own clock. The
//! host seeks each target and reports what its player accepted; anything
//! else pauses both. Once every seek is accepted the requested total takes
//! the movement and the host polls until each target settles within its
//! tolerance or the 8 s limit passes. Both then resume through
//! [`transaction_resume_next`](crate::transaction_resume_next) if both were
//! playing, and the host records a timing settlement with the movement.

use super::{
    AlignmentTarget, DelayBuildOutcome, DelayBuildPlan, FeedSample, FeedSide, MarkedAlignmentPlan,
    RelativeNudgeOutcome, RelativeNudgePlan, ResumeContinuation, ResumeProof, ResumeTarget,
    SeekOutcome, TimingSample, TransactionResumeStart, TransportCheck,
};
use crate::{
    SETTLE_TOLERANCE_MS, SeekPlan, TransactionResumeFailure, ViewerStatus, ViewerTransaction,
    buffered_continuation_clock, delay_build_plan, export, full_step_available,
    live_delay_exceeded, marked_alignment_plan, marked_alignment_refusal, nudge_delay_limited,
    plan_absolute_seek, plan_relative_seek, relative_nudge_plan, relative_nudge_refusal,
    settle_expired, settle_tolerance_ms, target_settled, timing_target_problem,
};

/// What a step moves.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimingStepKind {
    /// A Timing step (Advance): A relative to B by `delta_ms`, moving the
    /// one feed `relative_nudge_plan` selects by the whole step.
    Nudge { delta_ms: i64 },
    /// A direct shift of `side` by `delta_ms`, without the full-step check.
    Shift { side: FeedSide, delta_ms: i64 },
    /// A marked alignment of A relative to B by `delta_ms` (Mark, the Offset
    /// control, a saved offset's restore or recovery). `requested_delta_ms`
    /// is what it adds to the requested total.
    Align {
        delta_ms: i64,
        requested_delta_ms: i64,
    },
}

/// Where a step is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimingStepStep {
    /// A Timing step selected its feed; waiting for both feeds sampled again.
    Sampling,
    /// Waiting for the host to hold both feeds.
    Holding,
    /// A marked alignment is reading the next feed to seek.
    Checking,
    /// Waiting for a seek's reply.
    Dispatching,
    /// Every seek was accepted; the host polls until the targets settle.
    Settling,
    /// A settle poll is reading both feeds.
    SettleReading,
    /// Over.
    Done,
}

/// One feed's move: the window position planned, the clock it must reach on
/// its clock kind and the tolerance it settles within.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimingStepTarget {
    pub side: FeedSide,
    pub movement_ms: i64,
    pub target_ms: i64,
    pub target_clock_ms: i64,
    pub live_clock: bool,
    pub tolerance_ms: i64,
}

/// What a step returns: Android's seek plan (a target only for a shift).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimingStepResult {
    pub outcome: SeekOutcome,
    pub target_ms: Option<i64>,
}

/// A step's memory between steps.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimingStepState {
    pub kind: TimingStepKind,
    /// Both feeds resume once the step settles.
    pub resume: bool,
    /// The requested total once the step is accepted.
    pub requested_ms: i64,
    /// Whether the requested total was valid before the step.
    pub adjustment_valid: bool,
    /// The feeds as sampled when the step began.
    pub before: Vec<FeedSample>,
    /// A Timing step's selection.
    pub nudge: Option<RelativeNudgePlan>,
    /// A marked alignment's plan: the initial one, then the held recheck.
    pub alignment: Option<MarkedAlignmentPlan>,
    /// The building delay considered when the plan needed more history.
    pub delay_build: Option<DelayBuildPlan>,
    /// What the step returns once dispatched.
    pub result: TimingStepResult,
    pub targets: Vec<TimingStepTarget>,
    /// An untouched live feed that may continue its buffered point.
    pub continuation: Option<ResumeContinuation>,
    /// How many targets have been sought.
    pub dispatched: i64,
    /// The window position last sought.
    pub sought_ms: Option<i64>,
    /// The movement a settlement records: A relative to B.
    pub settlement_delta_ms: i64,
    /// The elapsed time a settle poll began at.
    pub polled_ms: i64,
    pub step: TimingStepStep,
}

/// What the host reports.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TimingStepEvent {
    /// Starts a `movement` from both feeds as sampled now (a missing one as no
    /// sample), the requested total and whether it is valid. `delay_build`:
    /// the host can build a delay (#618).
    Start {
        movement: TimingStepKind,
        feeds: Vec<FeedSample>,
        requested_ms: i64,
        adjustment_valid: bool,
        delay_build: bool,
    },
    /// The reply to `Sample`: both feeds as sampled now, and whether the
    /// pair is still admitted.
    Sampled {
        feeds: Vec<FeedSample>,
        admitted: bool,
    },
    /// Both feeds were held (paused, keeping no play request) and sampled
    /// again; `admitted`: the pair is still admitted.
    Held {
        feeds: Vec<FeedSample>,
        admitted: bool,
    },
    /// The hold was refused (a pause refused, or another command).
    HoldRefused,
    /// The reply to `ReadTarget`: the feed as sampled now and whether the
    /// pair is still admitted.
    TargetRead {
        sample: Option<TimingSample>,
        admitted: bool,
    },
    /// The player's reply to the last `Seek`: what it accepted.
    Sought {
        outcome: SeekOutcome,
        target_ms: Option<i64>,
    },
    /// The step lost its authority over the feeds (another command, a
    /// replaced feed, the pair no longer admitted).
    Lost,
    /// Play or Pause took over the held feeds before the step ended: it ends
    /// with no status of its own (Android's `NativeMixedPair.pause`, #1612).
    Canceled,
    /// A settle poll begins; `check` as of now, its time since `Settle`.
    SettlePoll { check: TransportCheck },
    /// The reply to `SettleRead`: both feeds as sampled, the sides whose
    /// session is no longer the one sought, then `check`.
    SettleRead {
        feeds: Vec<FeedSample>,
        replaced: Vec<FeedSide>,
        check: TransportCheck,
    },
}

/// How a step ends.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimingStepOutcome {
    pub result: TimingStepResult,
    /// The Status line. `None` keeps the status the step left.
    pub status: Option<ViewerStatus>,
    /// Pause both feeds (while the step still owns them), then set the status.
    pub pause: bool,
    /// Both feeds were held.
    pub held: bool,
    /// A seek was dispatched.
    pub dispatched: bool,
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TimingStepAction {
    /// Sample both feeds again and report `Sampled`: the selected step is
    /// checked on what they show now.
    Sample,
    /// Hold both feeds (pause them), check the pair is still admitted and
    /// sample both again: `Held`, or `HoldRefused`.
    Hold,
    /// Build a delay with `plan` instead, adding `requested_ms` to the
    /// requested total once it completes (#618). The step is over.
    BuildDelay {
        plan: DelayBuildPlan,
        requested_ms: i64,
    },
    /// Sample `side` and report `TargetRead`, or `Lost` if the step no
    /// longer owns the feeds.
    ReadTarget { side: FeedSide },
    /// Seek `side` to the window position `target_ms` and report what the
    /// player accepted (`Sought`), or `Lost` if the step no longer owns the
    /// feeds once it replies.
    Seek { side: FeedSide, target_ms: i64 },
    /// Every seek was accepted. Unless the step lost the feeds (`Lost`),
    /// note the time, set the requested total to `requested_ms` and, when
    /// given, its validity to `adjustment_valid`, set `status` and return
    /// `result`; then poll (`SettlePoll`).
    Settle {
        result: TimingStepResult,
        status: ViewerStatus,
        requested_ms: i64,
        adjustment_valid: Option<bool>,
    },
    /// Sample both feeds, A then B, and report `SettleRead`.
    SettleRead,
    /// Not settled yet: poll again later.
    SettleWait,
    /// Settled: set `status`, then resume both with `start` through
    /// [`transaction_resume_next`](crate::transaction_resume_next). If the
    /// step still owns the feeds after that, record a timing settlement of
    /// `settlement_delta_ms`.
    Resume {
        start: TransactionResumeStart,
        status: ViewerStatus,
        settlement_delta_ms: i64,
    },
    /// Settled and not resuming: set `status` and record a timing
    /// settlement of `settlement_delta_ms`.
    Settled {
        status: ViewerStatus,
        settlement_delta_ms: i64,
    },
    /// The step is over.
    Finish { outcome: TimingStepOutcome },
}

/// The new state, the next action and, when it changes, whether the
/// requested total is valid.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimingStepUpdate {
    pub state: TimingStepState,
    pub action: TimingStepAction,
    pub adjustment_valid: Option<bool>,
}

fn result(outcome: SeekOutcome) -> TimingStepResult {
    TimingStepResult {
        outcome,
        target_ms: None,
    }
}

fn seek_result(plan: SeekPlan) -> TimingStepResult {
    let (outcome, target_ms) = match plan {
        SeekPlan::Requested { target_ms } => (SeekOutcome::Requested, Some(target_ms)),
        SeekPlan::Clamped { target_ms } => (SeekOutcome::Clamped, Some(target_ms)),
        SeekPlan::NoChange { target_ms } => (SeekOutcome::NoChange, Some(target_ms)),
        SeekPlan::Unavailable => (SeekOutcome::Unavailable, None),
        SeekPlan::Unsupported => (SeekOutcome::Unsupported, None),
        SeekPlan::AdBlocked => (SeekOutcome::AdBlocked, None),
        SeekPlan::OutsideWindow => (SeekOutcome::OutsideWindow, None),
    };
    TimingStepResult { outcome, target_ms }
}

fn sample(feeds: &[FeedSample], side: FeedSide) -> Option<TimingSample> {
    feeds
        .iter()
        .find(|feed| feed.side == side)
        .and_then(|feed| feed.sample)
}

fn other(side: FeedSide) -> FeedSide {
    match side {
        FeedSide::A => FeedSide::B,
        FeedSide::B => FeedSide::A,
    }
}

fn signed(side: FeedSide, movement_ms: i64) -> Option<i64> {
    match side {
        FeedSide::A => Some(movement_ms),
        FeedSide::B => movement_ms.checked_neg(),
    }
}

fn finish(mut state: TimingStepState, outcome: TimingStepOutcome) -> TimingStepUpdate {
    state.step = TimingStepStep::Done;
    TimingStepUpdate {
        state,
        action: TimingStepAction::Finish { outcome },
        adjustment_valid: None,
    }
}

/// Ends the step without holding anything.
fn refuse(
    state: TimingStepState,
    result: TimingStepResult,
    status: Option<ViewerStatus>,
) -> TimingStepUpdate {
    finish(
        state,
        TimingStepOutcome {
            result,
            status,
            pause: false,
            held: false,
            dispatched: false,
        },
    )
}

/// Ends a held step, pausing both when `pause`.
fn fail(state: TimingStepState, status: Option<ViewerStatus>, pause: bool) -> TimingStepUpdate {
    let dispatched = state.dispatched > 0;
    finish(
        state,
        TimingStepOutcome {
            result: result(SeekOutcome::Unavailable),
            status,
            pause,
            held: true,
            dispatched,
        },
    )
}

fn act(
    mut state: TimingStepState,
    step: TimingStepStep,
    action: TimingStepAction,
) -> TimingStepUpdate {
    state.step = step;
    TimingStepUpdate {
        state,
        action,
        adjustment_valid: None,
    }
}

fn hold(state: TimingStepState) -> TimingStepUpdate {
    act(state, TimingStepStep::Holding, TimingStepAction::Hold)
}

/// A plan that needs more recorded history may build a delay instead.
fn delay_build(
    mut state: TimingStepState,
    feeds: &[FeedSample],
    delta_ms: i64,
    requested_ms: Option<i64>,
    limited: bool,
) -> Result<TimingStepState, Box<TimingStepUpdate>> {
    let plan = delay_build_plan(
        sample(feeds, FeedSide::A),
        sample(feeds, FeedSide::B),
        delta_ms,
    );
    state.delay_build = Some(plan);
    let unavailable = result(SeekOutcome::Unavailable);
    match plan.outcome {
        DelayBuildOutcome::Build => {
            state.step = TimingStepStep::Done;
            Err(Box::new(TimingStepUpdate {
                state,
                action: TimingStepAction::BuildDelay {
                    plan,
                    requested_ms: requested_ms.unwrap_or(plan.delta_ms),
                },
                adjustment_valid: None,
            }))
        }
        DelayBuildOutcome::NotPlaying => Err(Box::new(refuse(
            state,
            unavailable,
            Some(ViewerStatus::DelayBuildNeedsPlayback),
        ))),
        DelayBuildOutcome::DelayLimited if limited => Err(Box::new(refuse(
            state,
            unavailable,
            Some(ViewerStatus::DelayLimited),
        ))),
        _ => Ok(state),
    }
}

fn new_state(
    kind: TimingStepKind,
    feeds: Vec<FeedSample>,
    requested_ms: i64,
    adjustment_valid: bool,
) -> TimingStepState {
    TimingStepState {
        kind,
        resume: false,
        requested_ms,
        adjustment_valid,
        before: feeds,
        nudge: None,
        alignment: None,
        delay_build: None,
        result: result(SeekOutcome::Unavailable),
        targets: Vec::new(),
        continuation: None,
        dispatched: 0,
        sought_ms: None,
        settlement_delta_ms: 0,
        polled_ms: 0,
        step: TimingStepStep::Done,
    }
}

fn both_requested(feeds: &[FeedSample]) -> bool {
    FeedSide::BOTH
        .into_iter()
        .all(|side| sample(feeds, side).is_some_and(|sample| sample.play_requested))
}

/// Android's `shift`: the checks before holding both for one feed's move.
fn shift(
    mut state: TimingStepState,
    side: FeedSide,
    delta_ms: i64,
    full_step: bool,
) -> TimingStepUpdate {
    let unavailable = result(SeekOutcome::Unavailable);
    let outside = result(SeekOutcome::OutsideWindow);
    let feeds = state.before.clone();
    let (a, b) = (sample(&feeds, FeedSide::A), sample(&feeds, FeedSide::B));
    let selected = sample(&feeds, side);
    let plan = match (a, b) {
        (Some(a), Some(b)) if a.playing_ad || b.playing_ad => SeekPlan::AdBlocked,
        (Some(_), Some(_)) => {
            plan_relative_seek(selected.map(|sample| sample.seek_context()), delta_ms)
        }
        _ => SeekPlan::Unavailable,
    };
    let planned = seek_result(plan);
    if !matches!(
        planned.outcome,
        SeekOutcome::Requested | SeekOutcome::Clamped | SeekOutcome::NoChange
    ) {
        let status = ViewerStatus::ShiftRefused {
            outcome: planned.outcome,
        };
        return refuse(state, planned, Some(status));
    }
    let (Some(selected), Some(target)) = (selected, planned.target_ms) else {
        return refuse(state, unavailable, None);
    };
    let Some(position) = selected.position_ms else {
        return refuse(state, unavailable, None);
    };
    let live_clock = selected.sliding();
    let initial_clock = if live_clock {
        selected.content_time_ms()
    } else {
        Some(position)
    };
    let Some(initial_clock) = initial_clock else {
        return refuse(
            state,
            unavailable,
            Some(ViewerStatus::ShiftClockUnavailable),
        );
    };
    let Some(movement) = target.checked_sub(position) else {
        return refuse(state, outside, None);
    };
    if live_clock && live_delay_exceeded(selected, movement) {
        return refuse(state, outside, Some(ViewerStatus::DelayLimited));
    }
    // A live feed behind its window start may step forward into it (user
    // decision, 2026-12-09).
    if full_step
        && (movement != delta_ms
            || !full_step_available(Some(selected), sample(&feeds, other(side)), movement))
    {
        return refuse(state, unavailable, Some(ViewerStatus::FullStepUnavailable));
    }
    let target_clock = initial_clock.checked_add(movement);
    let settlement = signed(side, movement);
    let requested = settlement.and_then(|delta| state.requested_ms.checked_add(delta));
    let (Some(target_clock), Some(settlement), Some(requested)) =
        (target_clock, settlement, requested)
    else {
        return refuse(state, outside, None);
    };
    if target_clock < 0 {
        return refuse(state, outside, None);
    }
    if planned.outcome == SeekOutcome::NoChange {
        return refuse(state, planned, Some(ViewerStatus::NoShift));
    }
    // A full relative step smaller than 200 ms must not settle at its
    // unchanged starting point; a direct shift keeps the full tolerance.
    let tolerance_ms = if full_step {
        settle_tolerance_ms(movement)
    } else {
        SETTLE_TOLERANCE_MS
    };
    state.resume = both_requested(&feeds);
    state.result = planned;
    state.requested_ms = requested;
    state.settlement_delta_ms = settlement;
    state.targets = vec![TimingStepTarget {
        side,
        movement_ms: movement,
        target_ms: target,
        target_clock_ms: target_clock,
        live_clock,
        tolerance_ms,
    }];
    hold(state)
}

/// Android's `shiftRelative`: one full step for the feed with more room.
fn nudge(mut state: TimingStepState, delta_ms: i64, can_build: bool) -> TimingStepUpdate {
    let feeds = state.before.clone();
    let (a, b) = (sample(&feeds, FeedSide::A), sample(&feeds, FeedSide::B));
    let plan = relative_nudge_plan(a, b, delta_ms);
    state.nudge = Some(plan);
    if plan.outcome == RelativeNudgeOutcome::NoFullStep && can_build {
        // A building delay adds its own step to the requested total.
        state = match delay_build(state, &feeds, delta_ms, None, false) {
            Ok(state) => state,
            Err(update) => return *update,
        };
    }
    if plan.side.is_some()
        && plan.movement_ms.is_some()
        && plan.outcome == RelativeNudgeOutcome::Selected
    {
        // The selected step is checked again on fresh samples; exactly one
        // dispatch follows, never the other feed after an uncertain one.
        return act(state, TimingStepStep::Sampling, TimingStepAction::Sample);
    }
    let limited =
        plan.outcome == RelativeNudgeOutcome::NoFullStep && nudge_delay_limited(a, b, delta_ms);
    let outcome = match plan.outcome {
        RelativeNudgeOutcome::AdBlocked => SeekOutcome::AdBlocked,
        RelativeNudgeOutcome::NoChange => SeekOutcome::NoChange,
        _ => SeekOutcome::Unavailable,
    };
    let status = relative_nudge_refusal(plan.outcome, limited);
    refuse(state, result(outcome), status)
}

/// Android's `alignRelative` before holding.
fn align(
    mut state: TimingStepState,
    delta_ms: i64,
    requested_delta_ms: i64,
    can_build: bool,
) -> TimingStepUpdate {
    let feeds = state.before.clone();
    let initial = marked_alignment_plan(
        sample(&feeds, FeedSide::A),
        sample(&feeds, FeedSide::B),
        delta_ms,
    );
    state.alignment = Some(initial.clone());
    if !matches!(
        initial.outcome,
        SeekOutcome::Requested | SeekOutcome::NoChange
    ) && !initial.delay_limited
        && can_build
    {
        state = match delay_build(state, &feeds, delta_ms, Some(requested_delta_ms), true) {
            Ok(state) => state,
            Err(update) => return *update,
        };
    }
    if initial.outcome != SeekOutcome::Requested {
        let status = marked_alignment_refusal(initial.clone(), delta_ms);
        return refuse(state, result(initial.outcome), status);
    }
    let Some(requested) = state.requested_ms.checked_add(requested_delta_ms) else {
        return refuse(state, result(SeekOutcome::OutsideWindow), None);
    };
    state.resume = both_requested(&feeds);
    state.requested_ms = requested;
    state.settlement_delta_ms = delta_ms;
    state.result = result(SeekOutcome::Requested);
    hold(state)
}

fn start(
    kind: TimingStepKind,
    feeds: Vec<FeedSample>,
    requested_ms: i64,
    adjustment_valid: bool,
    can_build: bool,
) -> TimingStepUpdate {
    let state = new_state(kind, feeds, requested_ms, adjustment_valid);
    match kind {
        TimingStepKind::Nudge { delta_ms } => nudge(state, delta_ms, can_build),
        TimingStepKind::Shift { side, delta_ms } => shift(state, side, delta_ms, false),
        TimingStepKind::Align {
            delta_ms,
            requested_delta_ms,
        } => align(state, delta_ms, requested_delta_ms, can_build),
    }
}

/// The selected Timing step, checked on fresh samples (Android's `shift`).
fn sampled(mut state: TimingStepState, feeds: Vec<FeedSample>, admitted: bool) -> TimingStepUpdate {
    let selection = state.nudge.and_then(|plan| plan.side.zip(plan.movement_ms));
    let Some((side, movement)) = selection.filter(|_| admitted) else {
        return refuse(state, result(SeekOutcome::Unavailable), None);
    };
    state.before = feeds;
    shift(state, side, movement, true)
}

fn alignment_targets(targets: &[AlignmentTarget]) -> Vec<TimingStepTarget> {
    targets
        .iter()
        .map(|target| TimingStepTarget {
            side: target.side,
            movement_ms: target.movement_ms,
            target_ms: target.target_ms,
            target_clock_ms: target.target_clock_ms,
            live_clock: target.live_clock,
            tolerance_ms: settle_tolerance_ms(target.movement_ms),
        })
        .collect()
}

fn held(mut state: TimingStepState, feeds: Vec<FeedSample>, admitted: bool) -> TimingStepUpdate {
    let shifting = !matches!(state.kind, TimingStepKind::Align { .. });
    if shifting {
        if !admitted {
            return fail(state, None, false);
        }
    } else {
        let TimingStepKind::Align { delta_ms, .. } = state.kind else {
            return fail(state, None, false);
        };
        // Planned again on the held feeds, which must still be ready and
        // keep their clock kinds.
        let fresh = marked_alignment_plan(
            sample(&feeds, FeedSide::A),
            sample(&feeds, FeedSide::B),
            delta_ms,
        );
        state.alignment = Some(fresh.clone());
        let kept = FeedSide::BOTH.into_iter().all(|side| {
            let now = sample(&feeds, side);
            now.is_some_and(|now| now.held_ready())
                && sample(&state.before, side).is_some_and(|before| before.sliding())
                    == now.is_some_and(|now| now.sliding())
        });
        if !admitted || !kept || fresh.outcome != SeekOutcome::Requested {
            return fail(state, Some(ViewerStatus::MarkRefusedAfterHold), false);
        }
        state.targets = alignment_targets(&fresh.targets);
    }
    // An untouched live feed may continue its buffered point.
    let untouched: Vec<FeedSide> = FeedSide::BOTH
        .into_iter()
        .filter(|side| state.targets.iter().all(|target| target.side != *side))
        .collect();
    state.continuation = match untouched.as_slice() {
        [side] => buffered_continuation_clock(sample(&state.before, *side), sample(&feeds, *side))
            .map(|held_clock_ms| ResumeContinuation {
                side: *side,
                held_clock_ms,
            }),
        _ => None,
    };
    next_target(state)
}

/// Reads (a marked alignment) or seeks the next target, or settles.
fn next_target(state: TimingStepState) -> TimingStepUpdate {
    let next = usize::try_from(state.dispatched).unwrap_or(usize::MAX);
    match state.targets.get(next).copied() {
        Some(target) if matches!(state.kind, TimingStepKind::Align { .. }) => act(
            state,
            TimingStepStep::Checking,
            TimingStepAction::ReadTarget { side: target.side },
        ),
        Some(target) => seek(state, target.side, target.target_ms),
        None => {
            let status = match state.kind {
                TimingStepKind::Align { .. } => ViewerStatus::MarkHolding,
                _ => ViewerStatus::TimingHolding,
            };
            // Every marked seek was accepted: the total is known again.
            let adjustment_valid = matches!(state.kind, TimingStepKind::Align { .. })
                .then_some(state.adjustment_valid);
            let action = TimingStepAction::Settle {
                result: state.result,
                status,
                requested_ms: state.requested_ms,
                adjustment_valid,
            };
            act(state, TimingStepStep::Settling, action)
        }
    }
}

fn seek(mut state: TimingStepState, side: FeedSide, target_ms: i64) -> TimingStepUpdate {
    state.dispatched = state.dispatched.saturating_add(1);
    state.sought_ms = Some(target_ms);
    // A dispatched marked seek can move footage even if its reply is
    // uncertain; the requested total is unknown until every seek is accepted.
    let adjustment_valid = matches!(state.kind, TimingStepKind::Align { .. }).then_some(false);
    let mut update = act(
        state,
        TimingStepStep::Dispatching,
        TimingStepAction::Seek { side, target_ms },
    );
    update.adjustment_valid = adjustment_valid;
    update
}

/// A marked target confirmed on its feed's own clock just before its seek.
fn target_read(
    state: TimingStepState,
    now: Option<TimingSample>,
    admitted: bool,
) -> TimingStepUpdate {
    let next = usize::try_from(state.dispatched).unwrap_or(usize::MAX);
    let Some(target) = state.targets.get(next).copied() else {
        return fail(state, None, true);
    };
    let checked = now.and_then(|now| {
        let position = now.position_ms?;
        let clock = if target.live_clock {
            now.content_time_ms()?
        } else {
            position
        };
        position.checked_add(target.target_clock_ms.checked_sub(clock)?)
    });
    let planned =
        checked.map(|checked| plan_absolute_seek(now.map(|now| now.seek_context()), checked));
    let accepted = match (checked, planned) {
        (
            Some(checked),
            Some(SeekPlan::Requested { target_ms } | SeekPlan::NoChange { target_ms }),
        ) => target_ms == checked,
        _ => false,
    };
    let held = now.is_some_and(|now| now.held_ready() && now.sliding() == target.live_clock);
    match checked {
        Some(checked) if admitted && held && accepted => seek(state, target.side, checked),
        _ => {
            let dispatched = state.dispatched > 0;
            fail(
                state,
                Some(ViewerStatus::MarkTargetChanged { dispatched }),
                true,
            )
        }
    }
}

fn sought(
    state: TimingStepState,
    outcome: SeekOutcome,
    target_ms: Option<i64>,
) -> TimingStepUpdate {
    // Only the exact target sought counts: a changed window must not
    // silently change the requested step.
    let accepted = matches!(outcome, SeekOutcome::Requested | SeekOutcome::NoChange)
        && target_ms.is_some()
        && target_ms == state.sought_ms;
    if accepted {
        return next_target(state);
    }
    let status = match state.kind {
        TimingStepKind::Align { .. } => ViewerStatus::MarkDispatchUncertain,
        _ => ViewerStatus::SeekRefused,
    };
    fail(state, Some(status), true)
}

fn marked(state: &TimingStepState) -> bool {
    matches!(state.kind, TimingStepKind::Align { .. })
}

/// A marked alignment's dispatched seeks may have moved either feed, so the
/// requested total is no longer known.
fn canceled(state: TimingStepState) -> TimingStepUpdate {
    let moved = marked(&state) && state.dispatched > 0;
    TimingStepUpdate {
        adjustment_valid: moved.then_some(false),
        ..fail(state, None, false)
    }
}

/// Polling stops without a status once the step no longer owns the feeds.
fn abandoned(state: TimingStepState) -> TimingStepUpdate {
    fail(state, None, false)
}

fn settle_poll(mut state: TimingStepState, check: TransportCheck) -> TimingStepUpdate {
    if !check.current {
        return abandoned(state);
    }
    let expired = settle_expired(check.elapsed_ms);
    if marked(&state) {
        if !check.admitted {
            return fail(state, Some(ViewerStatus::MarkAuthorizationLost), true);
        }
        if expired {
            return fail(state, Some(ViewerStatus::MarkTimedOut), true);
        }
    } else if !check.admitted || expired {
        return fail(state, Some(ViewerStatus::SeekCheckFailed), true);
    }
    state.polled_ms = check.elapsed_ms;
    act(
        state,
        TimingStepStep::SettleReading,
        TimingStepAction::SettleRead,
    )
}

fn settle_read(
    state: TimingStepState,
    feeds: Vec<FeedSample>,
    replaced: Vec<FeedSide>,
    check: TransportCheck,
) -> TimingStepUpdate {
    if !check.current {
        return abandoned(state);
    }
    let marked = marked(&state);
    if !check.admitted {
        let status = marked.then_some(ViewerStatus::MarkAuthorizationLost);
        return fail(state, status, true);
    }
    if check.elapsed_ms < state.polled_ms || settle_expired(check.elapsed_ms) {
        let status = if marked {
            ViewerStatus::MarkTimedOut
        } else {
            ViewerStatus::SeekCheckTimedOut
        };
        return fail(state, Some(status), true);
    }
    let held = FeedSide::BOTH
        .into_iter()
        .all(|side| sample(&feeds, side).is_some_and(|sample| sample.held_ready()));
    let settled = state.targets.iter().all(|target| {
        sample(&feeds, target.side).is_some_and(|sample| {
            target_settled(
                sample,
                target.target_clock_ms,
                target.live_clock,
                target.tolerance_ms,
            )
        })
    });
    if !held || !settled {
        return act(
            state,
            TimingStepStep::Settling,
            TimingStepAction::SettleWait,
        );
    }
    let transaction = if marked {
        // A marked target that no longer stands fails before resuming.
        let problem = state.targets.iter().find_map(|target| {
            if replaced.contains(&target.side) {
                return Some(TransactionResumeFailure::TargetSessionChanged);
            }
            timing_target_problem(
                sample(&feeds, target.side),
                target.target_clock_ms,
                target.live_clock,
                target.tolerance_ms,
                state.resume,
            )
            .map(|problem| TransactionResumeFailure::Target { problem })
        });
        if let Some(failure) = problem {
            let status = ViewerStatus::ResumeFailed {
                transaction: ViewerTransaction::MarkedAlignment,
                failure,
                held: true,
            };
            return fail(state, Some(status), true);
        }
        ViewerTransaction::MarkedAlignment
    } else {
        ViewerTransaction::Timing
    };
    let status = match state.targets.first() {
        Some(target) if !marked => ViewerStatus::TimingObserved {
            tolerance_ms: target.tolerance_ms,
        },
        _ => ViewerStatus::MarkObserved,
    };
    let settlement_delta_ms = state.settlement_delta_ms;
    if !state.resume {
        return act(
            state,
            TimingStepStep::Done,
            TimingStepAction::Settled {
                status,
                settlement_delta_ms,
            },
        );
    }
    let start = TransactionResumeStart {
        transaction,
        targeted: state
            .targets
            .iter()
            .map(|target| ResumeTarget {
                side: target.side,
                live_clock: target.live_clock,
            })
            .collect(),
        continuation: state.continuation,
        proofs: Some(
            state
                .targets
                .iter()
                .map(|target| ResumeProof {
                    side: target.side,
                    target_clock_ms: target.target_clock_ms,
                    live_clock: target.live_clock,
                    tolerance_ms: target.tolerance_ms,
                })
                .collect(),
        ),
        keep_status: false,
    };
    act(
        state,
        TimingStepStep::Done,
        TimingStepAction::Resume {
            start,
            status,
            settlement_delta_ms,
        },
    )
}

/// One step of a Timing step, shift or marked alignment (`None` with
/// `Start` begins one). An event that does not fit the step ends it with
/// nothing more moved.
#[export]
pub fn timing_step_next(
    state: Option<TimingStepState>,
    event: TimingStepEvent,
) -> TimingStepUpdate {
    let state = match (state, event) {
        (
            None,
            TimingStepEvent::Start {
                movement: kind,
                feeds,
                requested_ms,
                adjustment_valid,
                delay_build,
            },
        ) => return start(kind, feeds, requested_ms, adjustment_valid, delay_build),
        (None, _) => {
            let state = new_state(TimingStepKind::Nudge { delta_ms: 0 }, Vec::new(), 0, false);
            return refuse(state, result(SeekOutcome::Unavailable), None);
        }
        (Some(state), event) => match (state.step, event) {
            (_, TimingStepEvent::Canceled) => return canceled(state),
            (TimingStepStep::Sampling, TimingStepEvent::Sampled { feeds, admitted }) => {
                return sampled(state, feeds, admitted);
            }
            (TimingStepStep::Holding, TimingStepEvent::Held { feeds, admitted }) => {
                return held(state, feeds, admitted);
            }
            (TimingStepStep::Holding, TimingStepEvent::HoldRefused) => {
                return refuse(state, result(SeekOutcome::Unavailable), None);
            }
            (TimingStepStep::Checking, TimingStepEvent::TargetRead { sample, admitted }) => {
                return target_read(state, sample, admitted);
            }
            (TimingStepStep::Dispatching, TimingStepEvent::Sought { outcome, target_ms }) => {
                return sought(state, outcome, target_ms);
            }
            (TimingStepStep::Dispatching, TimingStepEvent::Lost) if marked(&state) => {
                return fail(state, Some(ViewerStatus::MarkDispatchUncertain), true);
            }
            (
                TimingStepStep::Checking | TimingStepStep::Dispatching | TimingStepStep::Settling,
                TimingStepEvent::Lost,
            ) => return fail(state, None, true),
            (TimingStepStep::Settling, TimingStepEvent::SettlePoll { check }) => {
                return settle_poll(state, check);
            }
            (
                TimingStepStep::SettleReading,
                TimingStepEvent::SettleRead {
                    feeds,
                    replaced,
                    check,
                },
            ) => return settle_read(state, feeds, replaced, check),
            (_, _) => state,
        },
    };
    if matches!(
        state.step,
        TimingStepStep::Sampling | TimingStepStep::Holding
    ) {
        return refuse(state, result(SeekOutcome::Unavailable), None);
    }
    fail(state, None, false)
}
