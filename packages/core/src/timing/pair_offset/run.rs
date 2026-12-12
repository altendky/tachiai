//! One viewer run's pair offset bookkeeping around its session (#1557):
//! Android's `pairOffsetLoading`, `pairOffsetReadFailed`,
//! `pairOffsetSkipStartup`, `pairOffsetBaselineLost`,
//! `pairOffsetRestoreAwaitsPlay` and `automaticPairRestoreWanted`, the
//! session calls each change brings, and the Timing panel's readback. The
//! host keeps its session, retry intent, retry estimate and players, and
//! carries out the returned actions in order.

use super::{PairOffsetMessage, PairOffsetSessionView, TimelineConsistency};
use crate::{
    PairOffsetReadback, PairOffsetReadbackMessage, ViewerRetryIntentDecision,
    ViewerRetryIntentEvent, export,
};

/// One viewer run's pair offset state. A run whose saved offset has not been
/// read yet is loading.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairOffsetRunState {
    /// The saved offset is still being read.
    pub loading: bool,
    /// The saved offset could not be read; nothing was replaced.
    pub read_failed: bool,
    /// An explicit Play, Pause, timing change or toggle, a move that dropped
    /// the applied offset, or the retry's intent superseded the automatic
    /// restore.
    pub skip_startup: bool,
    /// A feed failed or was replaced, or a move dropped the applied offset,
    /// so the pair's applied offset is unknown.
    pub baseline_lost: bool,
    /// #618: a startup restore that has to build delay waits until both
    /// feeds play. Always false on a host without building delay.
    pub restore_awaits_play: bool,
    /// Whether a failed feed's automatic retry restores the saved offset,
    /// captured once at the first failure of an incident; `None` until then
    /// and after an action ends the incident's automatic retries.
    pub incident_restore: Option<bool>,
}

/// A new run's state: a pair's saved offset starts loading; a single feed
/// has none to load.
#[export]
pub fn pair_offset_run_start(pair: bool) -> PairOffsetRunState {
    PairOffsetRunState {
        loading: pair,
        read_failed: false,
        skip_startup: false,
        baseline_lost: false,
        restore_awaits_play: false,
        incident_restore: None,
    }
}

/// A move that leaves the pair without its applied offset; nothing restores
/// the saved one for the rest of the run.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetBaselineDrop {
    /// Back to live moved a feed to its live point.
    BackToLive,
    /// Live returned each live feed to its own live point (#660).
    Live,
    /// Start over moved a replay paired with a live feed alone (user,
    /// 2026-12-02).
    ReplayStartOver,
}

/// Something that happened to a run.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetRunEvent {
    /// The saved offset was read, or could not be (`read: false`).
    Loaded { read: bool },
    /// The session bound a new pair. `first`: its first binding this run;
    /// `restores`: [`pair_offset_restores_after_resume`](crate::pair_offset_restores_after_resume)'s
    /// answer for the resumed feeds.
    Bound { first: bool, restores: bool },
    /// The session's bound pair went away.
    Unbound,
    /// An explicit Play, Pause, move or cancelled command superseded the
    /// automatic restore.
    SkipStartup,
    /// A timing change or offset toggle superseded the automatic restore.
    /// The session's own plan for it skips its startup, so the session is
    /// not called here.
    TimingRequested,
    /// The automatic retry bursts were cancelled
    /// ([`feed_retry_burst_cancelled`](crate::feed_retry_burst_cancelled)):
    /// the incident's restore no longer applies.
    BurstsCancelled,
    /// A feed failed: whether its automatic retry restores the saved offset
    /// is captured, before the failure invalidates the pair (`BaselineLost`).
    /// `enabled`, `enabled_applied`: the session's saved offset is enabled,
    /// and is applied; `building_delay`: the session is busy with a building
    /// delay (#618; false without building delay).
    FeedFailed {
        enabled: bool,
        enabled_applied: bool,
        building_delay: bool,
    },
    /// A failed or retried feed left the pair's applied offset unknown.
    BaselineLost,
    /// A retry was planned with the viewer's retry intent (`Plan`, given
    /// this run's `incident_restore`). `sets_incident`: the retry ends the
    /// automatic attempts, so its decision becomes the incident's restore.
    RetryPlanned {
        decision: ViewerRetryIntentDecision,
        sets_incident: bool,
    },
    /// A move dropped the pair's applied offset.
    BaselineDropped { cause: PairOffsetBaselineDrop },
    /// Play resumed a feed alone at its oldest recorded point (#618).
    ResumedFromOldest,
    /// A pair offset command was dispatched. `deferred`: a startup restore
    /// that has to build delay was deferred until both feeds play (#618).
    Dispatched { deferred: bool },
}

/// A call the host makes for a run event, in order.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetRunAction {
    /// The session's `SkipStartup`.
    SessionSkipStartup,
    /// The session's `Invalidate` of its bound pair, with this reason.
    SessionInvalidate { reason: PairOffsetMessage },
    /// The session's `Unbind`, with this reason.
    SessionUnbind { reason: PairOffsetMessage },
    /// Forget the retry estimate's remembered relationship.
    ClearEstimate,
    /// Apply this to the viewer's retry intent
    /// ([`viewer_retry_intent_apply`](crate::viewer_retry_intent_apply)).
    Intent { event: ViewerRetryIntentEvent },
}

/// The host's calls for one event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetRunOutcome {
    pub actions: Vec<PairOffsetRunAction>,
}

/// The new run and one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetRunUpdate {
    pub state: PairOffsetRunState,
    pub outcomes: Vec<PairOffsetRunOutcome>,
}

/// Apply events to a viewer run's pair offset state (`None`: a new pair's
/// run, still loading). Android's rules, from its `PrototypeActivity`.
#[export]
pub fn pair_offset_run_apply(
    state: Option<PairOffsetRunState>,
    events: Vec<PairOffsetRunEvent>,
) -> PairOffsetRunUpdate {
    let mut state = state.unwrap_or_else(|| pair_offset_run_start(true));
    let outcomes = events
        .into_iter()
        .map(|event| PairOffsetRunOutcome {
            actions: apply(&mut state, event),
        })
        .collect();
    PairOffsetRunUpdate { state, outcomes }
}

fn apply(state: &mut PairOffsetRunState, event: PairOffsetRunEvent) -> Vec<PairOffsetRunAction> {
    use PairOffsetRunAction as A;
    use PairOffsetRunEvent as E;
    match event {
        E::Loaded { read } => {
            state.loading = false;
            state.read_failed = !read;
            Vec::new()
        }
        E::Bound { first, restores } => {
            let mut actions = Vec::new();
            // A replay paired with a live feed keeps its resumed position:
            // the saved offset is not restored at startup or by a later
            // retry until Timing changes it (user, 2026-12-02).
            if first && !restores {
                state.skip_startup = true;
                actions.push(A::Intent {
                    event: ViewerRetryIntentEvent::ReplayResumeKept,
                });
            }
            if state.baseline_lost {
                actions.push(A::SessionInvalidate {
                    reason: PairOffsetMessage::RestoreAfterRecovery,
                });
            }
            if state.skip_startup {
                actions.push(A::SessionSkipStartup);
            }
            actions
        }
        E::Unbound => {
            state.baseline_lost = true;
            vec![A::SessionUnbind {
                reason: PairOffsetMessage::BaselineChanged,
            }]
        }
        E::SkipStartup => {
            state.skip_startup = true;
            vec![A::SessionSkipStartup]
        }
        E::TimingRequested => {
            state.skip_startup = true;
            Vec::new()
        }
        E::BurstsCancelled => {
            state.incident_restore = None;
            Vec::new()
        }
        E::FeedFailed {
            enabled,
            enabled_applied,
            building_delay,
        } => {
            // Captured once, before either failed feed invalidates the pair:
            // a second failure must not turn the first one's applied offset
            // off. A saved offset still waiting to be restored, or still
            // building its delay (#618), counts as wanted too.
            if state.incident_restore.is_none() {
                state.incident_restore = Some(
                    enabled && (enabled_applied || state.restore_awaits_play || building_delay),
                );
            }
            Vec::new()
        }
        E::BaselineLost => {
            state.baseline_lost = true;
            vec![A::SessionInvalidate {
                reason: PairOffsetMessage::BaselineUnavailable,
            }]
        }
        E::RetryPlanned {
            decision,
            sets_incident,
        } => {
            if sets_incident {
                state.incident_restore = Some(decision.restore_offset);
            }
            // This fresh retry supersedes older timing actions; a later
            // Pause, focus loss or adjustment suppresses the restore again.
            state.skip_startup = decision.skip_offset_startup;
            Vec::new()
        }
        E::BaselineDropped { cause } => {
            state.skip_startup = true;
            state.baseline_lost = true;
            let (intent, reason) = match cause {
                PairOffsetBaselineDrop::BackToLive | PairOffsetBaselineDrop::Live => (
                    ViewerRetryIntentEvent::BackToLiveDispatched,
                    PairOffsetMessage::ReturnedToLive,
                ),
                PairOffsetBaselineDrop::ReplayStartOver => (
                    ViewerRetryIntentEvent::ReplayStartedOver,
                    PairOffsetMessage::BaselineUnavailable,
                ),
            };
            vec![
                A::SessionSkipStartup,
                A::ClearEstimate,
                A::Intent { event: intent },
                A::SessionInvalidate { reason },
            ]
        }
        E::ResumedFromOldest => {
            state.baseline_lost = true;
            vec![A::SessionInvalidate {
                reason: PairOffsetMessage::ResumedFromOldest,
            }]
        }
        E::Dispatched { deferred } => {
            state.restore_awaits_play = deferred;
            Vec::new()
        }
    }
}

/// What the Timing panel's pair offset readback shows for a run. `session`:
/// the session's view, once it exists; `owner`: the session holds a pair
/// (none since it was unbound or before it bound one); `bound`: that pair is
/// the viewer's current, ready pair; `timeline`: the host's check of the
/// marked timestamps' timelines (`None` for a host without timeline
/// evidence, which never verifies them).
#[export]
pub fn pair_offset_run_readback(
    state: PairOffsetRunState,
    session: Option<PairOffsetSessionView>,
    owner: bool,
    bound: bool,
    timeline: Option<TimelineConsistency>,
) -> PairOffsetReadback {
    let none = |busy: bool, message: PairOffsetReadbackMessage| PairOffsetReadback {
        saved_offset_ms: None,
        enabled: false,
        applied_offset_ms: None,
        busy,
        available: false,
        offset_active: None,
        has_correspondence: false,
        timeline: None,
        message: Some(message),
    };
    if state.loading {
        return none(true, PairOffsetReadbackMessage::Loading);
    }
    let Some(session) = session else {
        return none(
            false,
            if state.read_failed {
                PairOffsetReadbackMessage::ReadFailed
            } else {
                PairOffsetReadbackMessage::WaitingForFeeds
            },
        );
    };
    let preference = session.preference.as_ref();
    let has_correspondence = preference.is_some_and(|value| value.correspondence.is_some());
    PairOffsetReadback {
        saved_offset_ms: preference.map(|value| value.offset_ms),
        enabled: preference.is_some_and(|value| value.enabled),
        applied_offset_ms: session.applied_offset_ms,
        busy: session.busy,
        available: session.available && bound,
        offset_active: Some(session.enabled_applied),
        has_correspondence,
        timeline: has_correspondence.then(|| timeline.unwrap_or(TimelineConsistency::Unknown)),
        message: match session.message {
            Some(message) => Some(PairOffsetReadbackMessage::Session { message }),
            None if !owner => Some(PairOffsetReadbackMessage::WaitingForFeeds),
            None => None,
        },
    }
}
