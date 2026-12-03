//! A viewer's retry choices: whether a retried feed restores the pair's
//! offset, skips the offset startup and resumes playback. Transport, provider
//! admission and cleanup remain the host's own checks.

use crate::export;

/// A viewer's retry intent. Start from `None`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct ViewerRetryIntentState {
    pub offset_restore_suppressed: bool,
}

/// What a retry does with the pair's offset and playback.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ViewerRetryIntentDecision {
    pub restore_offset: bool,
    pub skip_offset_startup: bool,
    pub resume_playback: bool,
}

/// One input to a viewer's retry intent.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ViewerRetryIntentEvent {
    BackToLiveDispatched,
    /// A replay paired with a live feed resumed its saved position, which
    /// takes precedence over the saved offset (user, 2026-12-02).
    ReplayResumeKept,
    /// Start over moved a replay paired with a live feed alone, so the pair no
    /// longer holds the offset, as after Back to live (user, 2026-12-02).
    ReplayStartedOver,
    OffsetToggleRequested {
        enabled: bool,
    },
    SettledOffsetPreference {
        enabled: bool,
    },
    /// Plan a retry. `automatic_restore_offset`: an automatic attempt's
    /// restore choice, `None` for a manual retry.
    Plan {
        saved_offset_enabled: bool,
        automatic_restore_offset: Option<bool>,
        incident_restore_wanted: Option<bool>,
        desired_playing: bool,
        sibling_requested: bool,
        explicit_playback_held: bool,
    },
}

/// The result of one [`ViewerRetryIntentEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ViewerRetryIntentOutcome {
    Done,
    Planned { decision: ViewerRetryIntentDecision },
}

/// A retry intent after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerRetryIntentApplied {
    pub state: ViewerRetryIntentState,
    pub outcomes: Vec<ViewerRetryIntentOutcome>,
}

/// Apply events in order to a viewer's retry intent (`None`: a new viewer's).
#[export]
pub fn viewer_retry_intent_apply(
    state: Option<ViewerRetryIntentState>,
    events: Vec<ViewerRetryIntentEvent>,
) -> ViewerRetryIntentApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events
        .into_iter()
        .map(|event| {
            use ViewerRetryIntentEvent as E;
            match event {
                E::BackToLiveDispatched | E::ReplayResumeKept | E::ReplayStartedOver => {
                    state.offset_restore_suppressed = true;
                }
                E::OffsetToggleRequested { enabled } => {
                    if !enabled {
                        state.offset_restore_suppressed = true;
                    }
                }
                E::SettledOffsetPreference { enabled } => {
                    state.offset_restore_suppressed = !enabled;
                }
                E::Plan {
                    saved_offset_enabled,
                    automatic_restore_offset,
                    incident_restore_wanted,
                    desired_playing,
                    sibling_requested,
                    explicit_playback_held,
                } => {
                    let suppressed = state.offset_restore_suppressed;
                    let incident = incident_restore_wanted == Some(true);
                    return ViewerRetryIntentOutcome::Planned {
                        decision: ViewerRetryIntentDecision {
                            restore_offset: !suppressed
                                && automatic_restore_offset
                                    .map_or(saved_offset_enabled, |automatic| {
                                        automatic || incident
                                    }),
                            skip_offset_startup: suppressed
                                || automatic_restore_offset == Some(false) && !incident,
                            resume_playback: !explicit_playback_held
                                && (automatic_restore_offset.is_some()
                                    || desired_playing
                                    || sibling_requested),
                        },
                    };
                }
            }
            ViewerRetryIntentOutcome::Done
        })
        .collect();
    ViewerRetryIntentApplied { state, outcomes }
}
