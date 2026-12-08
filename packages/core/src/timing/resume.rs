//! Resuming both feeds after a held pair transaction (Timing, Marked
//! alignment, Back to live, Skip): Android's `NativeMixedPair.resumeTiming`
//! (#1299).
//!
//! A sans-IO step machine. The host carries out each action (read the
//! feeds, request audio focus, ask one feed to play) and reports what
//! happened with a [`TransportCheck`] taken right after. Both feeds are read
//! and judged before audio focus is requested and again after; then each
//! feed, A before B, is read, judged and asked to play, its reply awaited
//! before the next.

use super::{FeedSample, FeedSide, TimingSample};
use crate::{
    TimingTargetProblem, TransactionResumeFailure, ViewerStatus, ViewerTransaction, export,
    timing_target_problem,
};

/// What the host knows right after each step: whether the transaction still
/// owns the feeds (`current`; a newer command, Pause or a replaced pair ends
/// it silently), whether the feeds are still admitted for playback, and the
/// milliseconds since the transaction started (only bounded where it says).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransportCheck {
    pub current: bool,
    pub admitted: bool,
    pub elapsed_ms: i64,
}

/// A feed the transaction moved, and the clock kind it was moved on.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResumeTarget {
    pub side: FeedSide,
    pub live_clock: bool,
}

/// A confirmed target that must still stand when both resume.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResumeProof {
    pub side: FeedSide,
    pub target_clock_ms: i64,
    pub live_clock: bool,
    pub tolerance_ms: i64,
}

/// An untouched live feed that may continue its buffered point from
/// `held_clock_ms` ([`buffered_continuation_clock`](crate::buffered_continuation_clock)).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResumeContinuation {
    pub side: FeedSide,
    pub held_clock_ms: i64,
}

/// What a resume needs. `proofs`: the confirmed targets; with them the
/// resume is bounded by the 8 s settle limit and a failure names its exact
/// reason. `keep_status`: a resumed skip keeps the status from before it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransactionResumeStart {
    pub transaction: ViewerTransaction,
    pub targeted: Vec<ResumeTarget>,
    pub continuation: Option<ResumeContinuation>,
    pub proofs: Option<Vec<ResumeProof>>,
    pub keep_status: bool,
}

/// Where a resume is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransactionResumeStep {
    /// Both feeds are read before audio focus is requested.
    Checking,
    /// Waiting for audio focus.
    Focusing,
    /// Both feeds are read again with focus held.
    Rechecking,
    /// `side` is read before it is asked to play.
    Reading { side: FeedSide },
    /// `side` was asked to play.
    Playing { side: FeedSide },
    /// Over.
    Done,
}

/// A resume's memory between steps.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransactionResumeState {
    pub start: TransactionResumeStart,
    /// The exact reason a bounded resume fails with, as last found.
    pub failure: TransactionResumeFailure,
    pub step: TransactionResumeStep,
}

/// What the host reports.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransactionResumeEvent {
    /// Begins a resume; `check` as of now.
    Start {
        start: TransactionResumeStart,
        check: TransportCheck,
    },
    /// The feeds a `Read` named, as sampled (A before B), and which feeds'
    /// sessions are no longer the ones the transaction began with.
    Read {
        feeds: Vec<FeedSample>,
        replaced: Vec<FeedSide>,
        check: TransportCheck,
    },
    /// The reply to `Focus`. A browser has no audio focus to request and
    /// reports it granted.
    Focused {
        granted: bool,
        check: TransportCheck,
    },
    /// The reply to `Play`: whether the feed accepted the request.
    Played {
        accepted: bool,
        check: TransportCheck,
    },
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransactionResumeAction {
    /// Sample `sides`, in order, and report `Read`.
    Read { sides: Vec<FeedSide> },
    /// Request audio focus and report `Focused`.
    Focus,
    /// Ask `side` to play, await its reply and report `Played`.
    Play { side: FeedSide },
    /// The resume failed: pause both feeds, then show `ResumeFailed` for
    /// `transaction` and `failure`, with whether the pause was accepted.
    Fail {
        transaction: ViewerTransaction,
        failure: TransactionResumeFailure,
    },
    /// Both play. `status`: the Status line; `None` keeps the one from
    /// before the transaction.
    Finish { status: Option<ViewerStatus> },
    /// The transaction no longer owns the feeds: stop without a status.
    Abandon,
}

/// The new state and the next action.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransactionResumeUpdate {
    pub state: TransactionResumeState,
    pub action: TransactionResumeAction,
}

fn sample(feeds: &[FeedSample], side: FeedSide) -> Option<TimingSample> {
    feeds
        .iter()
        .find(|feed| feed.side == side)
        .and_then(|feed| feed.sample)
}

fn update(
    mut state: TransactionResumeState,
    step: TransactionResumeStep,
    action: TransactionResumeAction,
) -> TransactionResumeUpdate {
    state.step = step;
    TransactionResumeUpdate { state, action }
}

fn abandon(state: TransactionResumeState) -> TransactionResumeUpdate {
    update(
        state,
        TransactionResumeStep::Done,
        TransactionResumeAction::Abandon,
    )
}

/// Ends with the exact reason when targets were confirmed, else `default`.
fn fail(
    state: TransactionResumeState,
    default: TransactionResumeFailure,
) -> TransactionResumeUpdate {
    let failure = if state.start.proofs.is_some() {
        state.failure
    } else {
        default
    };
    let transaction = state.start.transaction;
    update(
        state,
        TransactionResumeStep::Done,
        TransactionResumeAction::Fail {
            transaction,
            failure,
        },
    )
}

/// Still admitted and, when bounded, within the settle limit.
fn admitted(state: &mut TransactionResumeState, check: TransportCheck) -> bool {
    if !check.admitted {
        state.failure = TransactionResumeFailure::AuthorizationChanged;
        return false;
    }
    if state.start.proofs.is_some() && crate::settle_expired(check.elapsed_ms) {
        state.failure = TransactionResumeFailure::TimedOut;
        return false;
    }
    true
}

/// Whether `side` may play, as read.
fn playable(
    state: &mut TransactionResumeState,
    side: FeedSide,
    value: Option<TimingSample>,
    replaced: &[FeedSide],
) -> bool {
    let proven = state.start.proofs.is_some();
    // Exactly one confirmed target for the side.
    let proof = state.start.proofs.as_ref().and_then(|proofs| {
        let mut matching = proofs.iter().filter(|proof| proof.side == side);
        match (matching.next(), matching.next()) {
            (Some(proof), None) => Some(*proof),
            _ => None,
        }
    });
    if let Some(proof) = proof {
        let problem = if replaced.contains(&side) {
            Some(TransactionResumeFailure::TargetSessionChanged)
        } else {
            timing_target_problem(
                value,
                proof.target_clock_ms,
                proof.live_clock,
                proof.tolerance_ms,
                true,
            )
            .map(|problem: TimingTargetProblem| TransactionResumeFailure::Target { problem })
        };
        if let Some(problem) = problem {
            state.failure = problem;
            return false;
        }
        return true;
    }
    let Some(value) = value.filter(TimingSample::held_ready) else {
        if proven {
            state.failure = TransactionResumeFailure::UntouchedNotHeld;
        }
        return false;
    };
    let live_clock = value.sliding();
    let in_window = matches!(
        (value.position_ms, value.duration_ms),
        (Some(position), Some(duration)) if duration > 0 && (0..=duration).contains(&position)
    );
    if let Some(target) = state
        .start
        .targeted
        .iter()
        .rev()
        .find(|target| target.side == side)
    {
        return target.live_clock == live_clock && in_window;
    }
    let continuation = state.start.continuation;
    if continuation.is_some_and(|continuation| continuation.side == side) && !live_clock {
        if proven {
            state.failure = TransactionResumeFailure::UntouchedClockKindChanged;
        }
        return false;
    }
    if !live_clock || in_window {
        return true;
    }
    let continues = continuation.is_some_and(|continuation| {
        continuation.side == side
            && !replaced.contains(&side)
            && crate::can_continue_buffered(continuation.held_clock_ms, value)
    });
    if !continues {
        state.failure = TransactionResumeFailure::UntouchedCannotContinue;
    }
    continues
}

fn both() -> Vec<FeedSide> {
    FeedSide::BOTH.to_vec()
}

fn read_both(
    mut state: TransactionResumeState,
    feeds: Vec<FeedSample>,
    replaced: Vec<FeedSide>,
    check: TransportCheck,
) -> TransactionResumeUpdate {
    let rechecking = state.step == TransactionResumeStep::Rechecking;
    let default = if rechecking {
        TransactionResumeFailure::Denied
    } else {
        TransactionResumeFailure::LiveWindow
    };
    let ready = admitted(&mut state, check)
        && FeedSide::BOTH
            .into_iter()
            .all(|side| playable(&mut state, side, sample(&feeds, side), &replaced));
    if !ready {
        return fail(state, default);
    }
    if !rechecking {
        return update(
            state,
            TransactionResumeStep::Focusing,
            TransactionResumeAction::Focus,
        );
    }
    read_side(state, FeedSide::A, check)
}

/// Reads `side` before it is asked to play.
fn read_side(
    mut state: TransactionResumeState,
    side: FeedSide,
    check: TransportCheck,
) -> TransactionResumeUpdate {
    if !admitted(&mut state, check) {
        return fail(state, TransactionResumeFailure::Denied);
    }
    update(
        state,
        TransactionResumeStep::Reading { side },
        TransactionResumeAction::Read { sides: vec![side] },
    )
}

/// One step of a resume (`None` with `Start` begins one). An event that does
/// not fit the step abandons it.
#[export]
pub fn transaction_resume_next(
    state: Option<TransactionResumeState>,
    event: TransactionResumeEvent,
) -> TransactionResumeUpdate {
    let (mut state, event) = match (state, event) {
        (None, TransactionResumeEvent::Start { start, check }) => {
            let mut state = TransactionResumeState {
                start,
                failure: TransactionResumeFailure::AuthorizationChanged,
                step: TransactionResumeStep::Checking,
            };
            if !check.current {
                return abandon(state);
            }
            if !admitted(&mut state, check) {
                return fail(state, TransactionResumeFailure::LiveWindow);
            }
            return update(
                state,
                TransactionResumeStep::Checking,
                TransactionResumeAction::Read { sides: both() },
            );
        }
        (Some(state), event) => (state, event),
        (None, event) => {
            let start = match event {
                TransactionResumeEvent::Start { start, .. } => start,
                _ => TransactionResumeStart {
                    transaction: ViewerTransaction::Timing,
                    targeted: Vec::new(),
                    continuation: None,
                    proofs: None,
                    keep_status: false,
                },
            };
            return abandon(TransactionResumeState {
                start,
                failure: TransactionResumeFailure::AuthorizationChanged,
                step: TransactionResumeStep::Done,
            });
        }
    };
    let check = match &event {
        TransactionResumeEvent::Start { check, .. }
        | TransactionResumeEvent::Read { check, .. }
        | TransactionResumeEvent::Focused { check, .. }
        | TransactionResumeEvent::Played { check, .. } => *check,
    };
    if !check.current {
        return abandon(state);
    }
    match (state.step, event) {
        (
            TransactionResumeStep::Checking | TransactionResumeStep::Rechecking,
            TransactionResumeEvent::Read {
                feeds, replaced, ..
            },
        ) => read_both(state, feeds, replaced, check),
        (TransactionResumeStep::Focusing, TransactionResumeEvent::Focused { granted, .. }) => {
            if !granted {
                state.failure = TransactionResumeFailure::FocusDenied;
                return fail(state, TransactionResumeFailure::Denied);
            }
            if !admitted(&mut state, check) {
                return fail(state, TransactionResumeFailure::Denied);
            }
            update(
                state,
                TransactionResumeStep::Rechecking,
                TransactionResumeAction::Read { sides: both() },
            )
        }
        (
            TransactionResumeStep::Reading { side },
            TransactionResumeEvent::Read {
                feeds, replaced, ..
            },
        ) => {
            if !admitted(&mut state, check)
                || !playable(&mut state, side, sample(&feeds, side), &replaced)
            {
                return fail(state, TransactionResumeFailure::Denied);
            }
            update(
                state,
                TransactionResumeStep::Playing { side },
                TransactionResumeAction::Play { side },
            )
        }
        (
            TransactionResumeStep::Playing { side },
            TransactionResumeEvent::Played { accepted, .. },
        ) => {
            if !accepted {
                state.failure = TransactionResumeFailure::PlayRefused;
                return fail(state, TransactionResumeFailure::Denied);
            }
            if !admitted(&mut state, check) {
                return fail(state, TransactionResumeFailure::Denied);
            }
            if side == FeedSide::A {
                return read_side(state, FeedSide::B, check);
            }
            let status = (!state.start.keep_status).then_some(ViewerStatus::ResumeRequested {
                transaction: state.start.transaction,
            });
            update(
                state,
                TransactionResumeStep::Done,
                TransactionResumeAction::Finish { status },
            )
        }
        _ => abandon(state),
    }
}
