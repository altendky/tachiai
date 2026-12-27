//! A building delay's session (#618, #1558): Android's `NativeMixedPair`
//! from `startDelayBuild` to the build's end.
//!
//! A sans-IO step machine over the rules of
//! [`delay_build`](super::delay_build_poll). The host holds, reads, seeks and
//! plays its two feeds and reports what its players did; the session keeps
//! what the build needs between its polls, words each step and says how the
//! build ended. While it builds, one feed is held on its frame and the other
//! plays on; only progress within each feed's own clock is compared.

use super::delay_build::other;
use super::{
    DelayBuildAdjustInput, DelayBuildAdjustStep, DelayBuildAnchor, DelayBuildPlan,
    DelayBuildPollInput, DelayBuildPollStep, DelayBuildResuming, FeedSample, FeedSide, SeekOutcome,
    TimingSample, delay_build_adjust, delay_build_anchor, delay_build_poll,
    delay_build_recorded_ms, delay_build_restore_shift_ms, requests_exactly,
};
use crate::{DelayBuildCancel, DelayBuildStop, ViewerStatus, export};

/// Where a building delay is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildStep {
    /// Holding the feed to delay.
    Holding,
    /// Reading both clocks as the hold began.
    Anchoring,
    /// Moving the held feed back through its recorded history.
    Recording,
    /// The held feed plays on again, as nothing could be built.
    Returning,
    /// Pausing after a refused start.
    Refusing,
    /// Building; waiting for the next poll.
    Building,
    /// A poll is reading both feeds.
    PollReading,
    /// Moving the held frame back inside its window.
    Reanchoring,
    /// Seeking the held feed to its resume target.
    ResumeSeeking,
    /// The held feed was asked to play at its target.
    ResumePlaying,
    /// Pausing as the build stops.
    Stopping,
    /// Returning the held feed to its previous relationship.
    Restoring,
    /// The returned feed was asked to play on.
    RestorePlaying,
    /// Over.
    Done,
}

/// Why a build did not start.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildStartRefusal {
    /// The feed could not be held.
    Hold,
    /// A clock could not be read, or the other feed was not playing.
    Clock,
    /// The held feed's window changed under the plan; nothing was sought.
    Window,
    /// The seek back through recorded history was refused.
    Seek,
}

/// Who ends a build before it is applied.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildEnding {
    /// Pause: the held feed returns to its previous relationship and both
    /// stay paused.
    Pause,
    /// A skip, Live or Start over that can't move before holding: the held
    /// feed returns and plays on.
    Refused,
    /// The same once both were held: the held feed returns, and the move
    /// resumes both.
    Unmoved,
    /// Back to live, which ends the pair's offset anyway: the held feed is
    /// not returned first, as a seek would leave it buffering.
    BackToLive,
    /// The pair's coordination ended: nothing moves.
    CoordinationEnded,
}

/// A building delay's memory between polls.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelayBuildState {
    /// The held feed.
    pub side: FeedSide,
    /// How far it moves back relative to the other feed (negative).
    pub movement_ms: i64,
    /// The request (positive: A later relative to B), and what completing
    /// it adds to the requested total.
    pub delta_ms: i64,
    pub requested_ms: i64,
    /// The requested total before the build.
    pub adjustment_ms: i64,
    /// Each feed's own clock as the hold began.
    pub anchor: Option<DelayBuildAnchor>,
    pub started_ms: i64,
    /// The countdown to the held feed's resume, and the whole delay being
    /// built, for its pane.
    pub remaining_ms: i64,
    pub total_ms: i64,
    /// Set once the held feed was sought to its target and asked to play.
    pub resuming: Option<DelayBuildResuming>,
    /// How many times the held frame moved back inside its window.
    pub reanchors: i64,
    /// The window position last sought.
    pub target_ms: Option<i64>,
    /// The content clock the held feed is being resumed at.
    pub resume_clock_ms: i64,
    /// When the current poll began.
    pub polled_ms: i64,
    pub refusal: Option<DelayBuildStartRefusal>,
    pub stop: Option<DelayBuildStop>,
    pub ending: Option<DelayBuildEnding>,
    /// The held feed is back in its previous relationship.
    pub restored: bool,
    pub step: DelayBuildStep,
}

/// What the host knows right after each step: whether the build still owns
/// the feeds, whether both are still admitted, and the host's monotonic
/// clock.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBuildCheck {
    pub current: bool,
    pub admitted: bool,
    pub now_ms: i64,
}

impl DelayBuildCheck {
    fn stands(self) -> bool {
        self.current && self.admitted
    }
}

/// What the host reports.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DelayBuildEvent {
    /// Builds `plan`, which a Timing step or an alignment found.
    /// `requested_ms`: what it adds to the requested total, which is
    /// `adjustment_ms` now.
    Start {
        plan: DelayBuildPlan,
        requested_ms: i64,
        adjustment_ms: i64,
        check: DelayBuildCheck,
    },
    /// The reply to `Hold`.
    Held { held: bool, check: DelayBuildCheck },
    /// The feeds a `Read` named, as sampled in order.
    Read {
        feeds: Vec<FeedSample>,
        check: DelayBuildCheck,
    },
    /// The reply to `Seek`: what the player accepted.
    Sought {
        outcome: SeekOutcome,
        target_ms: Option<i64>,
        check: DelayBuildCheck,
    },
    /// The reply to `Play`.
    Played {
        accepted: bool,
        check: DelayBuildCheck,
    },
    /// The reply to `Pause`: whether both feeds were paused.
    Paused { held: bool },
    /// A poll while building.
    Poll { check: DelayBuildCheck },
    /// A Timing step while building: it holds the feed further behind, or
    /// less. `feeds`: both as sampled now.
    Adjust {
        step_ms: i64,
        feeds: Vec<FeedSample>,
    },
    /// A skip, Live or Start over begins: a build already resuming at its
    /// target is complete; otherwise the build stands until the move is
    /// planned (`delay_build_restored_view`).
    Overtaken,
    /// Ends the build without applying it; one already resuming at its
    /// target is complete instead (except as coordination ends). `feeds`:
    /// both as sampled now. The host no longer polls the build.
    Cancel {
        ending: DelayBuildEnding,
        feeds: Vec<FeedSample>,
    },
    /// The move that took over the held feeds is over. `restored`: every
    /// target was accepted, so its one seek also returned the held feed.
    Moved { restored: bool },
}

/// How a Timing step changed a building delay.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildAdjustment {
    Added,
    Reduced,
    DelayLimited,
    Unavailable,
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelayBuildAction {
    /// Pause `side` only and report `Held`.
    Hold { side: FeedSide },
    /// Sample the held feed, then the other one, and report `Read`.
    Read { held: FeedSide, peer: FeedSide },
    /// Seek `side` to the window position `target_ms` and report `Sought`.
    Seek { side: FeedSide, target_ms: i64 },
    /// Ask `side` to play and report `Played`.
    Play { side: FeedSide },
    /// Pause both feeds (as the Pause control) and report `Paused`.
    Pause,
    /// Nothing is being built: the request is unavailable.
    Refused,
    /// The build began: the request is accepted. Poll it (`Poll`).
    Building,
    /// Poll again later (a build that no longer owns its feeds is dropped).
    Wait,
    /// The reply to `Adjust`. `resume`: nothing is left to build; poll now.
    Adjusted {
        adjustment: DelayBuildAdjustment,
        resume: bool,
    },
    /// The build is over, as the update's `end` says.
    Ended,
}

/// How a build ended. `completed`: the offset was applied on resume.
/// `restored`: a canceled build returned the held feed to its previous
/// relationship, so the applied offset is unchanged; otherwise it is unknown.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelayBuildEnd {
    pub side: FeedSide,
    pub completed: bool,
    pub restored: bool,
    pub canceled: bool,
    pub status: ViewerStatus,
}

/// The new state and what changes before the next action: the Status line,
/// the requested total, whether the requested offset is valid, the movement
/// of a timing settlement to record and, once the build ends, how. A build
/// with an `end` is over: the host forgets it before the action.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelayBuildUpdate {
    pub state: DelayBuildState,
    pub action: DelayBuildAction,
    pub status: Option<ViewerStatus>,
    pub adjustment_ms: Option<i64>,
    pub adjustment_valid: Option<bool>,
    pub settlement_delta_ms: Option<i64>,
    pub end: Option<DelayBuildEnd>,
}

fn sample(feeds: &[FeedSample], side: FeedSide) -> Option<TimingSample> {
    feeds
        .iter()
        .find(|feed| feed.side == side)
        .and_then(|feed| feed.sample)
}

fn next(
    mut state: DelayBuildState,
    step: DelayBuildStep,
    action: DelayBuildAction,
) -> DelayBuildUpdate {
    state.step = step;
    DelayBuildUpdate {
        state,
        action,
        status: None,
        adjustment_ms: None,
        adjustment_valid: None,
        settlement_delta_ms: None,
        end: None,
    }
}

fn seek(mut state: DelayBuildState, step: DelayBuildStep, target_ms: i64) -> DelayBuildUpdate {
    let side = state.side;
    state.target_ms = Some(target_ms);
    next(state, step, DelayBuildAction::Seek { side, target_ms })
}

fn play(state: DelayBuildState, step: DelayBuildStep) -> DelayBuildUpdate {
    let side = state.side;
    next(state, step, DelayBuildAction::Play { side })
}

fn read(state: DelayBuildState, step: DelayBuildStep) -> DelayBuildUpdate {
    let held = state.side;
    let peer = other(held);
    next(state, step, DelayBuildAction::Read { held, peer })
}

fn wait(state: DelayBuildState) -> DelayBuildUpdate {
    next(state, DelayBuildStep::Building, DelayBuildAction::Wait)
}

fn refused(state: DelayBuildState, status: Option<ViewerStatus>) -> DelayBuildUpdate {
    DelayBuildUpdate {
        status,
        ..next(state, DelayBuildStep::Done, DelayBuildAction::Refused)
    }
}

/// A feed that was held or moved: both pause, and the offset is unknown.
fn refuse(mut state: DelayBuildState, refusal: DelayBuildStartRefusal) -> DelayBuildUpdate {
    state.refusal = Some(refusal);
    DelayBuildUpdate {
        adjustment_valid: Some(false),
        ..next(state, DelayBuildStep::Refusing, DelayBuildAction::Pause)
    }
}

/// Held for a moment only: the feed plays on where it was.
fn turn_back(mut state: DelayBuildState, refusal: DelayBuildStartRefusal) -> DelayBuildUpdate {
    state.refusal = Some(refusal);
    play(state, DelayBuildStep::Returning)
}

fn refusal_status(state: &DelayBuildState) -> Option<ViewerStatus> {
    Some(match state.refusal? {
        DelayBuildStartRefusal::Hold => ViewerStatus::DelayBuildRefused,
        DelayBuildStartRefusal::Clock => ViewerStatus::DelayBuildClockUnavailable,
        DelayBuildStartRefusal::Window => {
            ViewerStatus::DelayBuildWindowChanged { side: state.side }
        }
        DelayBuildStartRefusal::Seek => ViewerStatus::DelayBuildSeekRefused,
    })
}

fn total_ms(movement_ms: i64) -> i64 {
    movement_ms.wrapping_neg().max(0)
}

fn new_state(plan: DelayBuildPlan, requested_ms: i64, adjustment_ms: i64) -> DelayBuildState {
    DelayBuildState {
        side: plan.side.unwrap_or(FeedSide::A),
        movement_ms: plan.movement_ms,
        delta_ms: plan.delta_ms,
        requested_ms,
        adjustment_ms,
        anchor: None,
        started_ms: 0,
        remaining_ms: total_ms(plan.movement_ms),
        total_ms: total_ms(plan.movement_ms),
        resuming: None,
        reanchors: 0,
        target_ms: None,
        resume_clock_ms: 0,
        polled_ms: 0,
        refusal: None,
        stop: None,
        ending: None,
        restored: false,
        step: DelayBuildStep::Done,
    }
}

/// Both clocks as the hold began: the held feed's has stopped. It goes back
/// as far as its recorded history allows; only the shortfall is built.
fn anchored(
    mut state: DelayBuildState,
    feeds: Vec<FeedSample>,
    check: DelayBuildCheck,
) -> DelayBuildUpdate {
    if !check.stands() {
        return refused(state, None);
    }
    let held = sample(&feeds, state.side);
    let Some(anchor) = delay_build_anchor(held, sample(&feeds, other(state.side))) else {
        return turn_back(state, DelayBuildStartRefusal::Clock);
    };
    state.anchor = Some(anchor);
    let position_ms = held.and_then(|held| held.position_ms);
    let recorded = delay_build_recorded_ms(position_ms, state.movement_ms);
    state.remaining_ms = state
        .movement_ms
        .wrapping_neg()
        .wrapping_sub(recorded.max(0));
    match (held, position_ms) {
        (Some(held), Some(position)) if recorded > 0 => {
            let target_ms = position - recorded;
            if !requests_exactly(&held, target_ms) {
                return turn_back(state, DelayBuildStartRefusal::Window);
            }
            seek(state, DelayBuildStep::Recording, target_ms)
        }
        _ => building(state, check),
    }
}

fn building(mut state: DelayBuildState, check: DelayBuildCheck) -> DelayBuildUpdate {
    state.started_ms = check.now_ms;
    let status = Some(ViewerStatus::DelayBuilding { side: state.side });
    DelayBuildUpdate {
        status,
        ..next(state, DelayBuildStep::Building, DelayBuildAction::Building)
    }
}

/// The build stops: both pause, and the offset is unknown.
fn stop(mut state: DelayBuildState, reason: DelayBuildStop) -> DelayBuildUpdate {
    state.stop = Some(reason);
    let end = DelayBuildEnd {
        side: state.side,
        completed: false,
        restored: false,
        canceled: false,
        status: ViewerStatus::DelayBuildStopped { reason, held: true },
    };
    DelayBuildUpdate {
        adjustment_valid: Some(false),
        end: Some(end),
        ..next(state, DelayBuildStep::Stopping, DelayBuildAction::Pause)
    }
}

/// The held feed is at its built delay: the request is applied.
fn complete(state: DelayBuildState) -> DelayBuildUpdate {
    let status = ViewerStatus::DelayBuilt { side: state.side };
    let total = state.adjustment_ms.checked_add(state.requested_ms);
    DelayBuildUpdate {
        status: Some(status.clone()),
        adjustment_ms: total,
        adjustment_valid: total.is_none().then_some(false),
        settlement_delta_ms: Some(state.delta_ms),
        end: Some(DelayBuildEnd {
            side: state.side,
            completed: true,
            restored: false,
            canceled: false,
            status,
        }),
        ..next(state, DelayBuildStep::Done, DelayBuildAction::Ended)
    }
}

/// The build ended without being applied.
fn canceled(state: DelayBuildState) -> DelayBuildUpdate {
    let (restored, ending) = (state.restored, state.ending);
    let cancel = match ending {
        Some(DelayBuildEnding::Pause) => DelayBuildCancel::Paused,
        Some(DelayBuildEnding::Refused) if restored => DelayBuildCancel::OffsetUnchanged,
        Some(DelayBuildEnding::Refused) => DelayBuildCancel::OffsetUnknown,
        Some(DelayBuildEnding::CoordinationEnded) => DelayBuildCancel::CoordinationEnded,
        Some(DelayBuildEnding::Unmoved | DelayBuildEnding::BackToLive) | None => {
            DelayBuildCancel::Moved
        }
    };
    let status = ViewerStatus::DelayBuildCanceled { cancel };
    DelayBuildUpdate {
        // Pause, a move and Back to live word their own result.
        status: (ending == Some(DelayBuildEnding::Refused)).then(|| status.clone()),
        adjustment_valid: (!restored).then_some(false),
        end: Some(DelayBuildEnd {
            side: state.side,
            completed: false,
            restored,
            canceled: true,
            status,
        }),
        ..next(state, DelayBuildStep::Done, DelayBuildAction::Ended)
    }
}

/// The held feed is returned, or could not be; it plays on only when
/// nothing else resumes it.
fn returned(mut state: DelayBuildState, restored: bool) -> DelayBuildUpdate {
    state.restored = restored;
    if state.ending == Some(DelayBuildEnding::Refused) {
        play(state, DelayBuildStep::RestorePlaying)
    } else {
        canceled(state)
    }
}

/// The held feed's window position for its previous relationship, `None`
/// when a clock can't be read.
fn restore_target_ms(state: &DelayBuildState, feeds: &[FeedSample]) -> Option<i64> {
    let held = sample(feeds, state.side);
    let peer = sample(feeds, other(state.side));
    let shift = delay_build_restore_shift_ms(state.anchor?, held, peer)?;
    held?.position_ms?.checked_add(shift)
}

fn cancel(
    mut state: DelayBuildState,
    ending: DelayBuildEnding,
    feeds: Vec<FeedSample>,
) -> DelayBuildUpdate {
    state.ending = Some(ending);
    state.restored = false;
    if ending == DelayBuildEnding::CoordinationEnded {
        return canceled(state);
    }
    if state.resuming.is_some() {
        return complete(state);
    }
    let target_ms = match ending {
        DelayBuildEnding::BackToLive => None,
        _ => restore_target_ms(&state, &feeds),
    };
    match target_ms {
        None => returned(state, false),
        target if sample(&feeds, state.side).and_then(|held| held.position_ms) == target => {
            returned(state, true)
        }
        Some(target_ms) => seek(state, DelayBuildStep::Restoring, target_ms),
    }
}

fn polled(
    mut state: DelayBuildState,
    feeds: Vec<FeedSample>,
    check: DelayBuildCheck,
) -> DelayBuildUpdate {
    if !check.stands() {
        return lost(state, check);
    }
    let Some(anchor) = state.anchor else {
        return stop(state, DelayBuildStop::ClockUnavailable);
    };
    let step = delay_build_poll(DelayBuildPollInput {
        side: state.side,
        anchor,
        movement_ms: state.movement_ms,
        started_ms: state.started_ms,
        now_ms: state.polled_ms,
        resuming: state.resuming,
        reanchors: state.reanchors,
        held: sample(&feeds, state.side),
        peer: sample(&feeds, other(state.side)),
    });
    match step {
        DelayBuildPollStep::Stop { reason } => stop(state, reason),
        DelayBuildPollStep::Wait => wait(state),
        DelayBuildPollStep::Complete => complete(state),
        DelayBuildPollStep::Building { remaining_ms } => {
            state.remaining_ms = remaining_ms;
            wait(state)
        }
        DelayBuildPollStep::Reanchor { target_ms } => {
            seek(state, DelayBuildStep::Reanchoring, target_ms)
        }
        DelayBuildPollStep::Resume {
            target_ms,
            resume_clock_ms,
        } => {
            state.remaining_ms = 0;
            state.resume_clock_ms = resume_clock_ms;
            seek(state, DelayBuildStep::ResumeSeeking, target_ms)
        }
    }
}

/// A poll that found its feeds not admitted stops the build; one that no
/// longer owns them leaves them alone.
fn lost(state: DelayBuildState, check: DelayBuildCheck) -> DelayBuildUpdate {
    if check.current {
        stop(state, DelayBuildStop::AuthorizationLost)
    } else {
        wait(state)
    }
}

fn sought(
    mut state: DelayBuildState,
    outcome: SeekOutcome,
    target_ms: Option<i64>,
    check: DelayBuildCheck,
) -> DelayBuildUpdate {
    let exact =
        outcome == SeekOutcome::Requested && target_ms.is_some() && target_ms == state.target_ms;
    let side = state.side;
    match state.step {
        DelayBuildStep::Recording if !check.stands() => refused(state, None),
        DelayBuildStep::Recording if exact => building(state, check),
        DelayBuildStep::Recording => refuse(state, DelayBuildStartRefusal::Seek),
        DelayBuildStep::Restoring => returned(state, exact),
        // Another command took the build over while its player was sought.
        _ if !check.current => wait(state),
        DelayBuildStep::Reanchoring if exact => {
            state.reanchors = state.reanchors.saturating_add(1);
            DelayBuildUpdate {
                status: Some(ViewerStatus::DelayBuildHistoryMoved { side }),
                ..wait(state)
            }
        }
        DelayBuildStep::Reanchoring => stop(state, DelayBuildStop::HistoryRanOut { side }),
        _ if exact => play(state, DelayBuildStep::ResumePlaying),
        _ => stop(state, DelayBuildStop::ResumeRefused { side }),
    }
}

fn played(mut state: DelayBuildState, accepted: bool, check: DelayBuildCheck) -> DelayBuildUpdate {
    match state.step {
        DelayBuildStep::Returning => {
            let status = refusal_status(&state);
            refused(state, status)
        }
        DelayBuildStep::RestorePlaying => canceled(state),
        _ if !check.current => wait(state),
        _ if !accepted => {
            let side = state.side;
            stop(state, DelayBuildStop::ResumeRefused { side })
        }
        _ => {
            state.resuming = Some(DelayBuildResuming {
                clock_ms: state.resume_clock_ms,
                started_ms: check.now_ms,
            });
            wait(state)
        }
    }
}

fn paused(state: DelayBuildState, held: bool) -> DelayBuildUpdate {
    if state.step == DelayBuildStep::Refusing {
        let status = refusal_status(&state);
        return refused(state, status);
    }
    let status = state
        .stop
        .map(|reason| ViewerStatus::DelayBuildStopped { reason, held });
    DelayBuildUpdate {
        status,
        ..next(state, DelayBuildStep::Done, DelayBuildAction::Ended)
    }
}

fn adjust(mut state: DelayBuildState, step_ms: i64, feeds: Vec<FeedSample>) -> DelayBuildUpdate {
    let side = state.side;
    let step = match state.anchor {
        None => DelayBuildAdjustStep::Unavailable,
        Some(anchor) => delay_build_adjust(DelayBuildAdjustInput {
            side,
            anchor,
            movement_ms: state.movement_ms,
            delta_ms: state.delta_ms,
            requested_ms: state.requested_ms,
            remaining_ms: state.remaining_ms,
            resuming: state.resuming.is_some(),
            step_ms,
            held: sample(&feeds, side),
            peer: sample(&feeds, other(side)),
        }),
    };
    let (adjustment, resume, status) = match step {
        DelayBuildAdjustStep::Unavailable => (DelayBuildAdjustment::Unavailable, false, None),
        DelayBuildAdjustStep::DelayLimited => (
            DelayBuildAdjustment::DelayLimited,
            false,
            Some(ViewerStatus::DelayLimited),
        ),
        DelayBuildAdjustStep::CannotResume => (
            DelayBuildAdjustment::Unavailable,
            false,
            Some(ViewerStatus::DelayBuildCannotResume { side }),
        ),
        DelayBuildAdjustStep::Adjusted {
            added,
            movement_ms,
            delta_ms,
            requested_ms,
            remaining_ms,
            resume,
        } => {
            state.movement_ms = movement_ms;
            state.total_ms = total_ms(movement_ms);
            state.delta_ms = delta_ms;
            state.requested_ms = requested_ms;
            state.remaining_ms = remaining_ms;
            (
                if added {
                    DelayBuildAdjustment::Added
                } else {
                    DelayBuildAdjustment::Reduced
                },
                resume,
                Some(if resume {
                    ViewerStatus::DelayBuildResuming { side }
                } else {
                    ViewerStatus::DelayBuildRemaining { side, remaining_ms }
                }),
            )
        }
    };
    let step = state.step;
    DelayBuildUpdate {
        status,
        ..next(
            state,
            step,
            DelayBuildAction::Adjusted { adjustment, resume },
        )
    }
}

/// The feeds as they would be had the held one kept playing, for a skip,
/// Live or Start over that cancels the build: that one seek both returns the
/// held feed and moves it. Unchanged when a clock can't be read.
#[export]
pub fn delay_build_restored_view(
    state: DelayBuildState,
    feeds: Vec<FeedSample>,
) -> Vec<FeedSample> {
    let held = sample(&feeds, state.side);
    let peer = sample(&feeds, other(state.side));
    let shifted = || -> Option<TimingSample> {
        let shift = delay_build_restore_shift_ms(state.anchor?, held, peer)?;
        let held = held?;
        let moved = |value: Option<i64>| match value {
            None => Some(None),
            Some(value) => value.checked_add(shift).map(Some),
        };
        Some(TimingSample {
            position_ms: moved(held.position_ms)?,
            buffered_ms: moved(held.buffered_ms)?,
            live_offset_ms: match held.live_offset_ms {
                None => None,
                Some(offset) => Some(offset.checked_sub(shift)?),
            },
            ..held
        })
    };
    match shifted() {
        None => feeds,
        Some(view) => feeds
            .into_iter()
            .map(|feed| FeedSample {
                sample: if feed.side == state.side {
                    Some(view)
                } else {
                    feed.sample
                },
                ..feed
            })
            .collect(),
    }
}

/// One step of a building delay (`None` with `Start` begins one). An event
/// that does not fit the step changes nothing and waits; without a build it
/// is refused.
#[export]
pub fn delay_build_next(
    state: Option<DelayBuildState>,
    event: DelayBuildEvent,
) -> DelayBuildUpdate {
    let Some(mut state) = state else {
        let DelayBuildEvent::Start {
            plan,
            requested_ms,
            adjustment_ms,
            check,
        } = event
        else {
            return refused(
                new_state(super::delay_build_plan(None, None, 0), 0, 0),
                None,
            );
        };
        let state = new_state(plan, requested_ms, adjustment_ms);
        let Some(side) = plan.side.filter(|_| check.stands()) else {
            return refused(state, None);
        };
        return next(
            state,
            DelayBuildStep::Holding,
            DelayBuildAction::Hold { side },
        );
    };
    match (state.step, event) {
        (DelayBuildStep::Holding, DelayBuildEvent::Held { held, check }) => {
            if held && check.stands() {
                read(state, DelayBuildStep::Anchoring)
            } else if check.current {
                refuse(state, DelayBuildStartRefusal::Hold)
            } else {
                refused(state, None)
            }
        }
        (DelayBuildStep::Anchoring, DelayBuildEvent::Read { feeds, check }) => {
            anchored(state, feeds, check)
        }
        (DelayBuildStep::PollReading, DelayBuildEvent::Read { feeds, check }) => {
            polled(state, feeds, check)
        }
        (
            DelayBuildStep::Recording
            | DelayBuildStep::Reanchoring
            | DelayBuildStep::ResumeSeeking
            | DelayBuildStep::Restoring,
            DelayBuildEvent::Sought {
                outcome,
                target_ms,
                check,
            },
        ) => sought(state, outcome, target_ms, check),
        (
            DelayBuildStep::Returning
            | DelayBuildStep::ResumePlaying
            | DelayBuildStep::RestorePlaying,
            DelayBuildEvent::Played { accepted, check },
        ) => played(state, accepted, check),
        (DelayBuildStep::Refusing | DelayBuildStep::Stopping, DelayBuildEvent::Paused { held }) => {
            paused(state, held)
        }
        (DelayBuildStep::Done, _) => {
            let step = state.step;
            next(state, step, DelayBuildAction::Wait)
        }
        (DelayBuildStep::Building, DelayBuildEvent::Poll { check }) => {
            if !check.stands() {
                return lost(state, check);
            }
            state.polled_ms = check.now_ms;
            read(state, DelayBuildStep::PollReading)
        }
        (_, DelayBuildEvent::Adjust { step_ms, feeds }) => adjust(state, step_ms, feeds),
        (_, DelayBuildEvent::Overtaken) if state.resuming.is_some() => complete(state),
        (_, DelayBuildEvent::Cancel { ending, feeds }) => cancel(state, ending, feeds),
        (_, DelayBuildEvent::Moved { restored }) => {
            state.ending = Some(DelayBuildEnding::Unmoved);
            state.restored = restored;
            canceled(state)
        }
        (step, _) => next(state, step, DelayBuildAction::Wait),
    }
}
