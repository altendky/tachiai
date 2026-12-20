//! One viewer's pair offset session (#897): the intended correction relative
//! to its first prepared pair, the commands that apply it and when a settled
//! preference is saved.

use super::{
    PairOffsetCorrespondence, PairOffsetPreference, TimelineConsistency, TimelineEvidence,
    compare_timeline_evidence, in_offset_range,
};
use crate::export;
use crate::timing::SeekOutcome;

/// Why a pair offset command was planned.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetCommandOrigin {
    Startup,
    Manual,
    Toggle,
    Recovery,
}

/// A planned offset movement for the host to dispatch (positive `delta_ms`
/// advances A relative to B). `instance` identifies this record: a command
/// adjusted while a delay builds keeps its `id` but is a new instance. `pair`
/// is the host id of the pair it was planned for.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetCommand {
    pub instance: i64,
    pub id: i64,
    pub origin: PairOffsetCommandOrigin,
    pub pair: i64,
    pub delta_ms: i64,
    pub target_enabled: bool,
    pub target_offset_ms: Option<i64>,
    pub before_settlement_revision: i64,
    pub correspondence: Option<PairOffsetCorrespondence>,
    pub timeline_restore: bool,
    pub fallback_offset_ms: Option<i64>,
}

/// What a dispatched command of `delta_ms` adds to the Timing panel's
/// requested total ("Requested A relative to B"), the sum of the movements
/// the viewer asked for. A recovery restores the relationship a feed lost on
/// its own, so it leaves the total at what was asked for (user, 2026-12-03).
#[export]
pub fn pair_offset_requested_delta_ms(origin: PairOffsetCommandOrigin, delta_ms: i64) -> i64 {
    match origin {
        PairOffsetCommandOrigin::Recovery => 0,
        PairOffsetCommandOrigin::Startup
        | PairOffsetCommandOrigin::Manual
        | PairOffsetCommandOrigin::Toggle => delta_ms,
    }
}

/// Whether a Timing step withdraws the viewer's play request while it holds
/// both feeds (#1612). A step the viewer asked for does: Advance, Mark or the
/// Offset control (`None`: one without a pair offset command), even one that
/// resumes both once it settles, so the system's Play/Pause key then plays,
/// which cancels it, as Android's (`PlaybackHealthIntent::Timing` and
/// `Offset`). A saved offset's restore and a recovery keep the request.
#[export]
pub fn timing_step_withdraws_play(origin: Option<PairOffsetCommandOrigin>) -> bool {
    !matches!(
        origin,
        Some(PairOffsetCommandOrigin::Startup | PairOffsetCommandOrigin::Recovery)
    )
}

/// An immutable, already-settled preference for the host to store.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetSaveRequest {
    pub id: i64,
    pub preference: PairOffsetPreference,
}

/// The session's status line.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetMessage {
    /// "Offset baseline changed; saved preference retained."
    BaselineChanged,
    /// "Offset baseline is unavailable; saved preference retained."
    BaselineUnavailable,
    /// "Offset adjustment canceled; saved preference retained."
    AdjustmentCanceled,
    /// "The saved offset will be restored once both feeds play."
    RestoreDeferred,
    /// "Offset exceeds the supported range."
    OutOfRange,
    /// "Marked timestamp adjustment exceeds the supported range."
    MarkedOutOfRange,
    /// "Wait for the current playback adjustment; its result is unconfirmed."
    WaitForAdjustment,
    /// "Wait for the pair offset to finish saving."
    WaitForSave,
    /// "Saved offset kept at the resumed positions; alignment remains an estimate."
    KeptAtResumedPositions,
    /// "Adjust timing or mark an event before saving an offset."
    NothingToToggle,
    /// "Offset baseline is unknown; automatic reversal is unavailable."
    ReversalUnavailable,
    /// "Offset change could not be confirmed; saved preference retained."
    NotConfirmed,
    /// "Offset adjustment is unavailable in the current playback window."
    UnavailableInWindow,
    /// "Playback changed outside the saved offset; its baseline is unknown."
    ChangedOutside,
    /// "Alignment restored after a feed moved on its own; it remains an estimate."
    RecoveryRestored,
    /// "Saved marked timestamps reapplied; relative offset baseline remains unknown."
    MarkedReapplied,
    /// "Previous offset reapplied as an estimate; relative offset baseline remains unknown."
    EstimateReapplied,
    /// "Saved marked timestamps applied; alignment remains an estimate."
    MarkedApplied,
    /// "Saved offset requested for this session; alignment remains an estimate."
    SavedRequested,
    /// "Saving marked timestamps; relative offset baseline remains unknown."
    SavingMarked,
    /// "Timing changed, but its unknown baseline cannot be remembered as an offset."
    NotRemembered,
    /// "Saving pair offset…"
    Saving,
    /// "Pair offset saved. Mark again to save a timestamp mapping for this timing."
    SavedMarkAgain,
    /// "Pair offset saved."
    Saved,
    /// "Offset kept for this session; it could not be saved."
    NotSaved,
    /// "Returned to live; reopen this pair to reapply its saved offset." A
    /// host invalidates the pair with it when Back to live moves its feeds.
    ReturnedToLive,
    /// "Waiting to restore the previous offset after feed recovery." A host
    /// invalidates a pair bound again after a feed retry with it.
    RestoreAfterRecovery,
    /// "A feed resumed from its oldest recorded point; reopen this pair to
    /// reapply its saved offset." A host invalidates the pair with it.
    ResumedFromOldest,
    /// The host's own reason, given with the event that set it; `id` is the
    /// host's handle for its text.
    HostReason { id: i64 },
}

/// One viewer's pair offset session. Requested-delta history and provider
/// epochs never become persisted authority.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetSessionState {
    pub preference: Option<PairOffsetPreference>,
    pub persisted_preference: Option<PairOffsetPreference>,
    pub observed_correspondence: Option<PairOffsetCorrespondence>,
    pub pair: Option<i64>,
    pub bound_once: bool,
    pub startup_attempted: bool,
    pub restart_attempted: bool,
    pub applied_ms: Option<i64>,
    /// The movement a timestamp restore actually applied, which Toggle undoes
    /// and reapplies.
    pub enabled_target_ms: Option<i64>,
    pub correspondence_established: bool,
    pub enabled_applied: bool,
    pub command: Option<PairOffsetCommand>,
    pub accepted: bool,
    pub last_seen_revision: Option<i64>,
    pub next_id: i64,
    pub next_instance: i64,
    pub message: Option<PairOffsetMessage>,
    pub pending_save: Option<PairOffsetSaveRequest>,
}

/// A new session with the stored preference, if any.
#[export]
pub fn pair_offset_session_start(
    preference: Option<PairOffsetPreference>,
) -> PairOffsetSessionState {
    PairOffsetSessionState {
        observed_correspondence: preference
            .as_ref()
            .and_then(|preference| preference.correspondence.clone()),
        persisted_preference: preference.clone(),
        preference,
        pair: None,
        bound_once: false,
        startup_attempted: false,
        restart_attempted: false,
        applied_ms: None,
        enabled_target_ms: None,
        correspondence_established: false,
        enabled_applied: false,
        command: None,
        accepted: false,
        last_seen_revision: None,
        next_id: 0,
        next_instance: 0,
        message: None,
        pending_save: None,
    }
}

/// What the Timing panel shows.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetSessionView {
    pub preference: Option<PairOffsetPreference>,
    pub applied_offset_ms: Option<i64>,
    pub busy: bool,
    pub available: bool,
    pub saving: bool,
    pub saved: bool,
    pub message: Option<PairOffsetMessage>,
    pub enabled_applied: bool,
}

/// The session as the Timing panel shows it.
#[export]
pub fn pair_offset_session_view(state: PairOffsetSessionState) -> PairOffsetSessionView {
    let idle = state.command.is_none() && state.pending_save.is_none();
    PairOffsetSessionView {
        busy: !idle,
        available: state.pair.is_some() && state.applied_ms.is_some() && idle,
        saving: state.pending_save.is_some(),
        saved: state.preference == state.persisted_preference,
        applied_offset_ms: state.applied_ms,
        message: state.message,
        enabled_applied: state.enabled_applied,
        preference: state.preference,
    }
}

/// Whether the command instance is the session's current command for its pair.
#[export]
pub fn pair_offset_session_is_current(state: PairOffsetSessionState, instance: i64) -> bool {
    is_current(&state, instance)
}

fn is_current(state: &PairOffsetSessionState, instance: i64) -> bool {
    state
        .command
        .as_ref()
        .is_some_and(|command| command.instance == instance && state.pair == Some(command.pair))
}

/// Something that happened to the session. `pair` is the host id of the pair
/// the caller holds; events for another pair are ignored. `reason` is the
/// message to show, the host's own text being `HostReason`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairOffsetSessionEvent {
    /// The first binding's applied offset is normally zero; a pair resumed
    /// from remembered replay positions starts at its resumed displacement
    /// (#655 part 2), `None` when unknown.
    Bind {
        pair: i64,
        initial_applied_ms: Option<i64>,
    },
    Invalidate {
        pair: i64,
        reason: PairOffsetMessage,
    },
    Unbind {
        reason: PairOffsetMessage,
    },
    /// Follow an overlapping continuity chain: the marked timestamps stay
    /// fixed while consistent witnesses replace the saved ones.
    ObserveTimelines {
        pair: i64,
        a: Option<TimelineEvidence>,
        b: Option<TimelineEvidence>,
    },
    /// The same while no pair is bound (one member is absent).
    ObserveUnboundTimelines {
        a: Option<TimelineEvidence>,
        b: Option<TimelineEvidence>,
    },
    SkipStartup,
    CancelPending {
        pair: i64,
        reason: PairOffsetMessage,
    },
    /// #618: a building delay ended before it was applied; `restored` when
    /// the held feed returned to its previous relationship.
    DelayBuildEnded {
        pair: i64,
        restored: bool,
        reason: PairOffsetMessage,
    },
    /// #618: a startup restore that must build delay waits until both feeds play.
    DeferRestore {
        instance: i64,
    },
    /// #618: a Timing step while a delay builds adjusts the pending command.
    AdjustPending {
        pair: i64,
        extra_delta_ms: i64,
    },
    PlanStartup {
        pair: i64,
        before_revision: i64,
        timeline_correction_ms: Option<i64>,
    },
    /// Prefer verified timestamps, then the last playing relationship, then
    /// the saved estimate.
    PlanRestart {
        pair: i64,
        before_revision: i64,
        timeline_correction_ms: Option<i64>,
        fallback_correction_ms: Option<i64>,
    },
    /// Restore the applied relationship after a feed moved on its own.
    PlanRecovery {
        pair: i64,
        before_revision: i64,
        delta_ms: i64,
    },
    PlanManual {
        pair: i64,
        delta_ms: i64,
        before_revision: i64,
        marked: Option<PairOffsetCorrespondence>,
    },
    PlanToggle {
        pair: i64,
        enabled: bool,
        before_revision: i64,
        timeline_correction_ms: Option<i64>,
    },
    /// The host's dispatch result for a command.
    Dispatched {
        instance: i64,
        outcome: SeekOutcome,
        movement_uncertain: bool,
    },
    /// The pair's latest timing settlement.
    Observe {
        pair: i64,
        settlement_revision: i64,
        settlement_delta_ms: i64,
        busy: bool,
    },
    Cancel {
        instance: i64,
        reason: PairOffsetMessage,
    },
    SaveCompleted {
        id: i64,
        success: bool,
    },
}

/// What one event returned.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairOffsetSessionOutcome {
    Done,
    /// A plan event's command, if any.
    Planned {
        command: Option<PairOffsetCommand>,
    },
    /// Whether `AdjustPending` adjusted the command.
    Adjusted {
        accepted: bool,
    },
    /// The followed correspondence, if any.
    Timelines {
        correspondence: Option<PairOffsetCorrespondence>,
    },
}

/// The new session and one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetSessionUpdate {
    pub state: PairOffsetSessionState,
    pub outcomes: Vec<PairOffsetSessionOutcome>,
}

/// Apply events to a pair offset session (`None`: a new session with no
/// stored preference). The host serializes calls on its presentation thread.
#[export]
pub fn pair_offset_session_apply(
    state: Option<PairOffsetSessionState>,
    events: Vec<PairOffsetSessionEvent>,
) -> PairOffsetSessionUpdate {
    let mut session = Session(state.unwrap_or_else(|| pair_offset_session_start(None)));
    let outcomes = events
        .into_iter()
        .map(|event| session.apply(event))
        .collect();
    PairOffsetSessionUpdate {
        state: session.0,
        outcomes,
    }
}

struct Session(PairOffsetSessionState);

struct Plan {
    origin: PairOffsetCommandOrigin,
    delta: i64,
    enabled: bool,
    target: Option<i64>,
    revision: i64,
    correspondence: Option<PairOffsetCorrespondence>,
    timeline_restore: bool,
    fallback: Option<i64>,
}

impl Session {
    fn bound(&self, pair: i64) -> bool {
        self.0.pair == Some(pair)
    }

    fn lose_baseline(&mut self) {
        let state = &mut self.0;
        state.applied_ms = None;
        state.enabled_applied = false;
        state.correspondence_established = false;
    }

    fn drop_command(&mut self) {
        self.0.command = None;
        self.0.accepted = false;
    }

    fn next_id(&mut self) -> i64 {
        self.0.next_id = self.0.next_id.wrapping_add(1);
        self.0.next_id
    }

    fn apply(&mut self, event: PairOffsetSessionEvent) -> PairOffsetSessionOutcome {
        use PairOffsetSessionEvent as E;
        use PairOffsetSessionOutcome::{Adjusted, Done, Planned, Timelines};
        match event {
            E::Bind {
                pair,
                initial_applied_ms,
            } => self.bind(pair, initial_applied_ms),
            E::Invalidate { pair, reason } => {
                if self.bound(pair) {
                    self.lose_baseline();
                    self.drop_command();
                    self.0.startup_attempted = true;
                    self.0.message = Some(reason);
                }
            }
            E::Unbind { reason } => {
                self.0.pair = None;
                self.lose_baseline();
                self.drop_command();
                self.0.startup_attempted = true;
                self.0.message = Some(reason);
            }
            E::ObserveTimelines { pair, a, b } => {
                return Timelines {
                    correspondence: if self.bound(pair) {
                        self.update_timelines(a, b)
                    } else {
                        None
                    },
                };
            }
            E::ObserveUnboundTimelines { a, b } => {
                return Timelines {
                    correspondence: if self.0.pair.is_none() {
                        self.update_timelines(a, b)
                    } else {
                        None
                    },
                };
            }
            E::SkipStartup => {
                self.0.startup_attempted = true;
                self.0.restart_attempted = true;
                if self
                    .0
                    .command
                    .as_ref()
                    .is_some_and(|command| command.origin == PairOffsetCommandOrigin::Startup)
                    && !self.0.accepted
                {
                    self.0.command = None;
                }
            }
            E::CancelPending { pair, reason } => {
                if self.bound(pair) {
                    self.0.startup_attempted = true;
                    self.0.restart_attempted = true;
                    // A pending save cannot invalidate footage.
                    if self.0.command.is_some() {
                        if self.0.accepted {
                            self.lose_baseline();
                        }
                        self.drop_command();
                        self.0.message = Some(reason);
                    }
                }
            }
            E::DelayBuildEnded {
                pair,
                restored,
                reason,
            } => {
                if self.bound(pair) && self.0.command.is_some() {
                    if self.0.accepted && !restored {
                        self.lose_baseline();
                    }
                    self.drop_command();
                    self.0.message = Some(reason);
                }
            }
            E::DeferRestore { instance } => self.defer_restore(instance),
            E::AdjustPending {
                pair,
                extra_delta_ms,
            } => {
                return Adjusted {
                    accepted: self.adjust_pending(pair, extra_delta_ms),
                };
            }
            E::PlanStartup {
                pair,
                before_revision,
                timeline_correction_ms,
            } => {
                return Planned {
                    command: self.plan_startup(pair, before_revision, timeline_correction_ms),
                };
            }
            E::PlanRestart {
                pair,
                before_revision,
                timeline_correction_ms,
                fallback_correction_ms,
            } => {
                return Planned {
                    command: self.plan_restart(
                        pair,
                        before_revision,
                        timeline_correction_ms,
                        fallback_correction_ms,
                    ),
                };
            }
            E::PlanRecovery {
                pair,
                before_revision,
                delta_ms,
            } => {
                return Planned {
                    command: self.plan_recovery(pair, before_revision, delta_ms),
                };
            }
            E::PlanManual {
                pair,
                delta_ms,
                before_revision,
                marked,
            } => {
                return Planned {
                    command: self.plan_manual(pair, delta_ms, before_revision, marked),
                };
            }
            E::PlanToggle {
                pair,
                enabled,
                before_revision,
                timeline_correction_ms,
            } => {
                return Planned {
                    command: self.plan_toggle(
                        pair,
                        enabled,
                        before_revision,
                        timeline_correction_ms,
                    ),
                };
            }
            E::Dispatched {
                instance,
                outcome,
                movement_uncertain,
            } => self.dispatched(instance, outcome, movement_uncertain),
            E::Observe {
                pair,
                settlement_revision,
                settlement_delta_ms,
                busy,
            } => self.observe(pair, settlement_revision, settlement_delta_ms, busy),
            E::Cancel { instance, reason } => {
                if is_current(&self.0, instance) {
                    if self.0.accepted {
                        self.lose_baseline();
                    }
                    self.drop_command();
                    self.0.message = Some(reason);
                }
            }
            E::SaveCompleted { id, success } => self.save_completed(id, success),
        }
        Done
    }

    fn bind(&mut self, pair: i64, initial_applied_ms: Option<i64>) {
        if self.bound(pair) {
            return;
        }
        let state = &mut self.0;
        let first = !state.bound_once;
        state.pair = Some(pair);
        state.bound_once = true;
        state.command = None;
        state.accepted = false;
        state.last_seen_revision = None;
        state.enabled_target_ms = None;
        state.correspondence_established = false;
        state.enabled_applied = false;
        state.restart_attempted = false;
        state.applied_ms = if first { initial_applied_ms } else { None };
        if !first {
            state.startup_attempted = true;
            state.message = Some(PairOffsetMessage::BaselineChanged);
        }
    }

    fn update_timelines(
        &mut self,
        a: Option<TimelineEvidence>,
        b: Option<TimelineEvidence>,
    ) -> Option<PairOffsetCorrespondence> {
        let previous = self.0.observed_correspondence.clone()?;
        let follow = |saved: Option<TimelineEvidence>, current: Option<TimelineEvidence>| {
            if compare_timeline_evidence(saved.clone(), current.clone())
                == TimelineConsistency::Consistent
            {
                current
            } else {
                saved
            }
        };
        let next = PairOffsetCorrespondence {
            a_timeline: follow(previous.a_timeline.clone(), a),
            b_timeline: follow(previous.b_timeline.clone(), b),
            ..previous
        };
        self.0.observed_correspondence = Some(next.clone());
        Some(next)
    }

    fn defer_restore(&mut self, instance: i64) {
        if !is_current(&self.0, instance) || self.0.accepted {
            return;
        }
        let Some(command) = self.0.command.take() else {
            return;
        };
        if command.origin != PairOffsetCommandOrigin::Startup {
            self.0.command = Some(command);
            return;
        }
        // A startup plan always names its target; a restart's is unknown.
        if command.target_offset_ms.is_some() {
            self.0.startup_attempted = false;
        } else {
            self.0.restart_attempted = false;
        }
        self.0.message = Some(PairOffsetMessage::RestoreDeferred);
    }

    fn adjust_pending(&mut self, pair: i64, extra: i64) -> bool {
        let Some(current) = self.0.command.clone() else {
            return false;
        };
        if !self.bound(pair) || !self.0.accepted || self.0.pending_save.is_some() {
            return false;
        }
        let added = (|| {
            let delta = current.delta_ms.checked_add(extra)?;
            let target = match current.target_offset_ms {
                Some(target) => Some(target.checked_add(extra)?),
                None => None,
            };
            let fallback = match current.fallback_offset_ms.or(current.target_offset_ms) {
                Some(fallback) => Some(fallback.checked_add(extra)?),
                None => None,
            };
            Some((delta, target, fallback))
        })();
        let Some((delta, target, fallback)) = added.filter(|(delta, target, fallback)| {
            in_offset_range(*delta)
                && target.is_none_or(in_offset_range)
                && fallback.is_none_or(in_offset_range)
        }) else {
            self.0.message = Some(PairOffsetMessage::OutOfRange);
            return false;
        };
        // A manual step moves away from a marked mapping by the same amount.
        let correspondence = current
            .correspondence
            .as_ref()
            .filter(|_| current.origin == PairOffsetCommandOrigin::Manual)
            .and_then(|marked| {
                marked
                    .residual_ms
                    .checked_add(extra)
                    .and_then(|residual| marked.with_residual(residual))
            });
        self.0.startup_attempted = true;
        self.0.restart_attempted = true;
        self.0.next_instance = self.0.next_instance.wrapping_add(1);
        self.0.command = Some(PairOffsetCommand {
            instance: self.0.next_instance,
            origin: PairOffsetCommandOrigin::Manual,
            delta_ms: delta,
            target_enabled: true,
            target_offset_ms: target,
            correspondence,
            timeline_restore: false,
            fallback_offset_ms: fallback,
            ..current
        });
        self.0.message = None;
        true
    }

    fn interrupt_pending(&mut self) -> bool {
        if self.0.command.is_none() {
            return false;
        }
        if self.0.accepted {
            self.lose_baseline();
        }
        self.drop_command();
        self.0.message = Some(PairOffsetMessage::WaitForAdjustment);
        true
    }

    fn plan(&mut self, pair: i64, plan: Plan) -> Option<PairOffsetCommand> {
        if !self.bound(pair) || plan.revision < 0 || plan.revision == i64::MAX {
            return None;
        }
        if self.0.pending_save.is_some() {
            self.0.message = Some(PairOffsetMessage::WaitForSave);
            return None;
        }
        if !in_offset_range(plan.delta)
            || plan.target.is_some_and(|target| !in_offset_range(target))
            || plan
                .fallback
                .is_some_and(|fallback| !in_offset_range(fallback))
        {
            self.0.message = Some(PairOffsetMessage::OutOfRange);
            return None;
        }
        if self
            .0
            .last_seen_revision
            .is_some_and(|seen| plan.revision < seen)
        {
            return None;
        }
        self.0.last_seen_revision = Some(plan.revision);
        self.0.message = None;
        let id = self.next_id();
        self.0.next_instance = self.0.next_instance.wrapping_add(1);
        let command = PairOffsetCommand {
            instance: self.0.next_instance,
            id,
            origin: plan.origin,
            pair,
            delta_ms: plan.delta,
            target_enabled: plan.enabled,
            target_offset_ms: plan.target,
            before_settlement_revision: plan.revision,
            correspondence: plan.correspondence,
            timeline_restore: plan.timeline_restore,
            fallback_offset_ms: plan.fallback,
        };
        self.0.command = Some(command.clone());
        self.0.accepted = false;
        Some(command)
    }

    fn plan_startup(
        &mut self,
        pair: i64,
        before_revision: i64,
        timeline_correction: Option<i64>,
    ) -> Option<PairOffsetCommand> {
        if !self.bound(pair) || self.0.startup_attempted || self.0.command.is_some() {
            return None;
        }
        self.0.startup_attempted = true;
        let desired = self.0.preference.clone()?;
        let current = self.0.applied_ms?;
        if !desired.enabled {
            return None;
        }
        let target = match timeline_correction {
            Some(correction) => current.checked_add(correction)?,
            None => desired.offset_ms,
        };
        let delta = target.checked_sub(current)?;
        // No seek is needed when the pair already holds the offset. A resumed
        // pair (#655 part 2) holding a nonzero saved offset has it applied.
        if delta == 0 && timeline_correction.is_none() {
            if target != 0 {
                self.0.enabled_applied = true;
                self.0.enabled_target_ms = Some(target);
                self.0.message = Some(PairOffsetMessage::KeptAtResumedPositions);
            }
            return None;
        }
        let correspondence = self.0.observed_correspondence.clone();
        self.plan(
            pair,
            Plan {
                origin: PairOffsetCommandOrigin::Startup,
                delta,
                enabled: true,
                target: Some(target),
                revision: before_revision,
                correspondence,
                timeline_restore: timeline_correction.is_some(),
                fallback: Some(target),
            },
        )
    }

    fn plan_restart(
        &mut self,
        pair: i64,
        before_revision: i64,
        timeline_correction: Option<i64>,
        fallback_correction: Option<i64>,
    ) -> Option<PairOffsetCommand> {
        let state = &self.0;
        if !self.bound(pair)
            || state.restart_attempted
            || state.applied_ms.is_some()
            || state.command.is_some()
            || state.pending_save.is_some()
        {
            return None;
        }
        let desired = state
            .preference
            .clone()
            .filter(|preference| preference.enabled)?;
        let verified = timeline_correction.is_some() && desired.correspondence.is_some();
        let delta = match timeline_correction {
            Some(correction) if verified => correction,
            _ => fallback_correction.unwrap_or(desired.offset_ms),
        };
        self.0.restart_attempted = true;
        let correspondence = if verified {
            self.0
                .observed_correspondence
                .clone()
                .or(desired.correspondence.clone())
        } else {
            None
        };
        self.plan(
            pair,
            Plan {
                origin: PairOffsetCommandOrigin::Startup,
                delta,
                enabled: true,
                target: None,
                revision: before_revision,
                correspondence,
                timeline_restore: verified,
                fallback: Some(desired.offset_ms),
            },
        )
    }

    fn plan_recovery(
        &mut self,
        pair: i64,
        before_revision: i64,
        delta: i64,
    ) -> Option<PairOffsetCommand> {
        let state = &self.0;
        if !self.bound(pair)
            || !state.enabled_applied
            || state.command.is_some()
            || state.pending_save.is_some()
            || delta == 0
        {
            return None;
        }
        let established = state
            .observed_correspondence
            .clone()
            .filter(|_| state.correspondence_established);
        let fallback = state.applied_ms.or(state
            .preference
            .as_ref()
            .map(|preference| preference.offset_ms));
        let target = state.applied_ms;
        self.plan(
            pair,
            Plan {
                origin: PairOffsetCommandOrigin::Recovery,
                delta,
                enabled: true,
                target,
                revision: before_revision,
                correspondence: established,
                timeline_restore: false,
                fallback,
            },
        )
    }

    fn plan_manual(
        &mut self,
        pair: i64,
        delta: i64,
        before_revision: i64,
        marked: Option<PairOffsetCorrespondence>,
    ) -> Option<PairOffsetCommand> {
        if !self.bound(pair) {
            return None;
        }
        // A user action supersedes an unstarted restore.
        self.0.startup_attempted = true;
        self.0.restart_attempted = true;
        if let Some(previous) = &self.0.command {
            if previous.origin == PairOffsetCommandOrigin::Startup && !self.0.accepted {
                self.0.command = None;
            } else {
                self.interrupt_pending();
                return None;
            }
        }
        let target = match self.0.applied_ms {
            Some(current) => match current.checked_add(delta) {
                Some(target) => Some(target),
                None => {
                    self.0.message = Some(PairOffsetMessage::OutOfRange);
                    return None;
                }
            },
            None => None,
        };
        let marked_given = marked.is_some();
        let correspondence = match marked {
            Some(marked) => Some(marked),
            None if self.0.correspondence_established => match &self.0.observed_correspondence {
                Some(previous) => {
                    let movement = match (target, self.0.enabled_target_ms) {
                        (Some(target), Some(enabled)) => target.checked_sub(enabled),
                        _ => Some(delta),
                    };
                    let updated = movement
                        .and_then(|movement| previous.residual_ms.checked_add(movement))
                        .and_then(|residual| previous.with_residual(residual));
                    match updated {
                        Some(updated) => Some(updated),
                        None => {
                            self.0.message = Some(PairOffsetMessage::MarkedOutOfRange);
                            return None;
                        }
                    }
                }
                None => None,
            },
            None => None,
        };
        let saved_marked = self.0.preference.as_ref().and_then(|preference| {
            preference
                .correspondence
                .as_ref()
                .map(|marked| (preference.offset_ms, marked.residual_ms))
        });
        let fallback = match (&correspondence, saved_marked) {
            (Some(correspondence), Some((offset, residual))) if !marked_given => {
                match correspondence
                    .residual_ms
                    .checked_sub(residual)
                    .and_then(|change| offset.checked_add(change))
                {
                    Some(fallback) => Some(fallback),
                    None => {
                        self.0.message = Some(PairOffsetMessage::OutOfRange);
                        return None;
                    }
                }
            }
            _ => target,
        };
        self.plan(
            pair,
            Plan {
                origin: PairOffsetCommandOrigin::Manual,
                delta,
                enabled: true,
                target,
                revision: before_revision,
                correspondence,
                timeline_restore: false,
                fallback,
            },
        )
    }

    fn plan_toggle(
        &mut self,
        pair: i64,
        enabled: bool,
        before_revision: i64,
        timeline_correction: Option<i64>,
    ) -> Option<PairOffsetCommand> {
        if !self.bound(pair) {
            return None;
        }
        self.0.startup_attempted = true;
        self.0.restart_attempted = true;
        if self.interrupt_pending() {
            return None;
        }
        let Some(desired) = self.0.preference.clone() else {
            self.0.message = Some(PairOffsetMessage::NothingToToggle);
            return None;
        };
        let Some(current) = self.0.applied_ms else {
            self.0.message = Some(PairOffsetMessage::ReversalUnavailable);
            return None;
        };
        let target = match timeline_correction {
            Some(correction) if enabled => current.checked_add(correction)?,
            _ if enabled => self.0.enabled_target_ms.unwrap_or(desired.offset_ms),
            _ => 0,
        };
        let delta = target.checked_sub(current)?;
        let correspondence = self.0.observed_correspondence.clone();
        self.plan(
            pair,
            Plan {
                origin: PairOffsetCommandOrigin::Toggle,
                delta,
                enabled,
                target: Some(target),
                revision: before_revision,
                correspondence,
                timeline_restore: enabled && timeline_correction.is_some(),
                fallback: Some(target),
            },
        )
    }

    fn dispatched(&mut self, instance: i64, outcome: SeekOutcome, uncertain: bool) {
        if !is_current(&self.0, instance) {
            return;
        }
        if outcome == SeekOutcome::Requested && !uncertain {
            self.0.accepted = true;
            return;
        }
        if let Some(command) = self.0.command.clone()
            && outcome == SeekOutcome::NoChange
            && command.delta_ms == 0
            && !uncertain
        {
            self.complete(command);
            return;
        }
        if self.0.accepted || uncertain || outcome == SeekOutcome::Clamped {
            self.lose_baseline();
        }
        self.drop_command();
        self.0.message = Some(if self.0.applied_ms.is_none() {
            PairOffsetMessage::NotConfirmed
        } else {
            PairOffsetMessage::UnavailableInWindow
        });
    }

    fn observe(&mut self, pair: i64, revision: i64, delta: i64, busy: bool) {
        if !self.bound(pair) || revision < 0 {
            return;
        }
        let Some(pending) = self.0.command.clone() else {
            let previous = self.0.last_seen_revision;
            if previous.is_some_and(|previous| revision > previous) {
                self.lose_baseline();
                self.0.message = Some(PairOffsetMessage::ChangedOutside);
            }
            if previous.is_none_or(|previous| revision > previous) {
                self.0.last_seen_revision = Some(revision);
            }
            return;
        };
        if !self.0.accepted || busy {
            return;
        }
        if revision == pending.before_settlement_revision.wrapping_add(1)
            && delta == pending.delta_ms
        {
            self.0.last_seen_revision = Some(revision);
            self.complete(pending);
        } else {
            self.lose_baseline();
            self.drop_command();
            if self.0.last_seen_revision.is_none_or(|seen| revision > seen) {
                self.0.last_seen_revision = Some(revision);
            }
            self.0.message = Some(PairOffsetMessage::NotConfirmed);
        }
    }

    fn complete(&mut self, value: PairOffsetCommand) {
        use PairOffsetCommandOrigin::*;
        use PairOffsetMessage as M;
        self.0.applied_ms = value.target_offset_ms;
        self.drop_command();
        if value.origin == Recovery {
            // The same relationship as before the feed moved; nothing new to save.
            self.0.message = Some(M::RecoveryRestored);
            return;
        }
        self.0.enabled_applied = value.target_enabled
            && (value.target_offset_ms.is_some_and(|target| target != 0)
                || value.correspondence.is_some()
                || (value.origin == Startup && value.fallback_offset_ms.is_some()));
        if value.target_enabled
            && let Some(target) = value.target_offset_ms
        {
            self.0.enabled_target_ms = Some(target);
        }
        if value.origin == Startup {
            self.0.correspondence_established =
                value.timeline_restore && value.correspondence.is_some();
            self.0.message = Some(match (value.timeline_restore, value.target_offset_ms) {
                (true, None) => M::MarkedReapplied,
                (false, None) => M::EstimateReapplied,
                (true, Some(_)) => M::MarkedApplied,
                (false, Some(_)) => M::SavedRequested,
            });
            return;
        }
        let Some(target) = value.target_offset_ms else {
            if value.correspondence.is_some() && value.origin == Manual {
                let offset = value
                    .fallback_offset_ms
                    .or(self
                        .0
                        .preference
                        .as_ref()
                        .map(|preference| preference.offset_ms))
                    .unwrap_or(0);
                let preference = PairOffsetPreference {
                    offset_ms: offset,
                    enabled: true,
                    correspondence: value.correspondence.clone(),
                };
                self.0.preference = Some(preference.clone());
                self.0.observed_correspondence = value.correspondence;
                self.0.correspondence_established = true;
                let id = self.next_id();
                self.0.pending_save = Some(PairOffsetSaveRequest { id, preference });
                self.0.message = Some(M::SavingMarked);
                return;
            }
            self.0.message = Some(M::NotRemembered);
            return;
        };
        let preference = if value.origin == Toggle {
            self.0
                .preference
                .clone()
                .map(|preference| PairOffsetPreference {
                    enabled: value.target_enabled,
                    ..preference
                })
        } else {
            Some(PairOffsetPreference {
                offset_ms: value.fallback_offset_ms.unwrap_or(target),
                enabled: true,
                correspondence: value.correspondence.clone(),
            })
        };
        self.0.preference = preference.clone();
        if value.origin == Manual {
            self.0.correspondence_established = value.correspondence.is_some();
            self.0.observed_correspondence = value.correspondence.clone();
        }
        if value.timeline_restore && value.correspondence.is_some() {
            self.0.correspondence_established = true;
        }
        if let Some(preference) = preference {
            let id = self.next_id();
            self.0.pending_save = Some(PairOffsetSaveRequest { id, preference });
        }
        self.0.message = Some(M::Saving);
    }

    fn save_completed(&mut self, id: i64, success: bool) {
        let Some(request) = self.0.pending_save.take_if(|request| request.id == id) else {
            return;
        };
        self.0.message = Some(if success {
            let dropped = self
                .0
                .persisted_preference
                .as_ref()
                .is_some_and(|persisted| persisted.correspondence.is_some())
                && request.preference.correspondence.is_none();
            self.0.persisted_preference = Some(request.preference);
            if dropped {
                PairOffsetMessage::SavedMarkAgain
            } else {
                PairOffsetMessage::Saved
            }
        } else {
            PairOffsetMessage::NotSaved
        });
    }
}
