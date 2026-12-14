//! Which of a feed's failure observations is reported.
//!
//! Loader callbacks and main-thread teardown may report the same failure.
//! The latch preserves its first cause through later request, player and
//! cleanup notifications. An explicit terminal failure can supersede an
//! earlier retryable observation, but never hides a more specific refusal
//! observed around it.

use crate::export;

use super::failure::{
    FeedFailure, FeedFailureReason, PlayerFailure, PlayerFailureCategory, authorization_denied,
    transient_http,
};

/// The slot of a [`FeedFailureLatchState`] the latch reports.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedFailureLatchSlot {
    First,
    Terminal,
    Specific,
}

/// A feed's failure latch. Start from `None` (nothing observed).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FeedFailureLatchState {
    /// The first observation.
    pub first: Option<FeedFailure>,
    /// The first explicit terminal failure after a replaceable first one.
    pub terminal: Option<FeedFailure>,
    /// The most specific refusal observed.
    pub specific: Option<FeedFailure>,
    pub player_failure_observed: bool,
    /// The slot whose failure the feed reports, or `None` before any.
    pub reported: Option<FeedFailureLatchSlot>,
}

/// One observation for the latch.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedFailureLatchEvent {
    /// A failure observed during preparation or playback.
    Remember { failure: FeedFailure },
    /// The player failed; `PlayerFailed` with this player failure, as an
    /// explicit terminal failure.
    RememberPlayerFailure { player: Option<PlayerFailure> },
    /// A fallback failure, kept only when nothing was observed.
    RememberFallbackIfEmpty { failure: FeedFailure },
    /// An explicit terminal failure. `from_inactive_player_budget`: a poll of
    /// a child budget that native close already stopped.
    RememberTerminal {
        failure: FeedFailure,
        from_inactive_player_budget: bool,
    },
    /// The retry rule gave up on a media request whose own failure the feed
    /// reports: `failure` has the reason [`crate::media_retry_gave_up_reason`]
    /// gives (#1346), with the last answer's status for an HTTP refusal
    /// (#1348). An explicit terminal failure that is final, as a
    /// player failure is: the player's failure that follows, its
    /// consequence, does not replace it. For a live stream's 404
    /// ([`crate::live_stream_missing`]) `failure` is that player failure
    /// itself, with its cause as the category.
    RememberMediaGaveUp { failure: FeedFailure },
}

fn bare_network(value: &FeedFailure) -> bool {
    value.reason == FeedFailureReason::NetworkFailed
        && value.http_status.is_none()
        && value.player.is_none()
}

fn blocks_terminal_recovery(value: &FeedFailure) -> bool {
    use FeedFailureReason as R;
    if authorization_denied(value.http_status) {
        return true;
    }
    match value.reason {
        R::NetworkFailed => !bare_network(value),
        R::HttpRejected => value.player.is_some() || !transient_http(value.http_status),
        R::MediaNotFound => {
            value.player.is_some() || value.http_status.is_some_and(|status| status != 404)
        }
        R::LiveWindowExpired | R::LivePositionFailed => {
            value.http_status.is_some() || value.player.is_some()
        }
        R::PlayerFailed => {
            value.player_category() != Some(PlayerFailureCategory::BehindLiveWindow)
                || value.http_status.is_some()
        }
        _ => true,
    }
}

fn conditional_recovery(value: &FeedFailure) -> bool {
    use FeedFailureReason as R;
    value.http_status.is_none()
        && value.player.is_none()
        && matches!(
            value.reason,
            R::AbemaAccountUnavailable
                | R::LoginExpired
                | R::LoginUnavailable
                | R::PreparationTimeout
        )
}

fn replaceable(value: Option<&FeedFailure>) -> bool {
    value.is_some_and(|value| !blocks_terminal_recovery(value) || conditional_recovery(value))
}

fn priority(value: &FeedFailure) -> u8 {
    if !conditional_recovery(value) {
        3
    } else if value.reason == FeedFailureReason::PreparationTimeout {
        2
    } else {
        1
    }
}

fn more_specific(previous: Option<FeedFailure>, value: &FeedFailure) -> Option<FeedFailure> {
    match previous {
        Some(previous) if priority(value) <= priority(&previous) => Some(previous),
        _ => Some(value.clone()),
    }
}

fn blocking(value: &FeedFailure) -> Option<FeedFailure> {
    blocks_terminal_recovery(value).then(|| value.clone())
}

fn remember(state: &mut FeedFailureLatchState, value: FeedFailure) {
    if state.first.is_none() {
        state.specific = blocking(&value);
        state.first = Some(value);
    } else if replaceable(state.first.as_ref())
        && blocks_terminal_recovery(&value)
        && state.terminal.as_ref() != Some(&value)
        // Internal player teardown emits Stopped after PlayerFailed.
        && !(value.reason == FeedFailureReason::Stopped && state.terminal.is_some())
    {
        // Retryable availability observations cannot become stale recovery
        // authority or outrank a later authentication or policy refusal.
        state.specific = more_specific(state.specific.take(), &value);
    }
}

fn remember_terminal(
    state: &mut FeedFailureLatchState,
    value: FeedFailure,
    from_inactive_player_budget: bool,
    gave_up: bool,
) {
    let player_failed = value.reason == FeedFailureReason::PlayerFailed;
    // A request the retry rule gave up on is no retryable observation.
    let blocks = gave_up || blocks_terminal_recovery(&value);
    // Native close stops its child budget before posted failure delivery. A
    // poll during asynchronous cleanup is consequential; it must not turn the
    // recorded player failure into a new refusal.
    let consequential = from_inactive_player_budget
        && value.reason == FeedFailureReason::Stopped
        && value.http_status.is_none()
        && value.player.is_none()
        && state.player_failure_observed;
    if consequential {
    } else if state.first.is_none() {
        state.specific = blocks.then(|| value.clone());
        state.terminal = Some(value.clone());
        state.first = Some(value);
    } else if replaceable(state.first.as_ref()) && state.terminal.is_none() {
        if blocks {
            state.specific = more_specific(state.specific.take(), &value);
        }
        state.terminal = Some(value);
    } else if replaceable(state.first.as_ref()) && blocks && state.terminal.as_ref() != Some(&value)
    {
        state.specific = more_specific(state.specific.take(), &value);
    }
    if player_failed {
        state.player_failure_observed = true;
    }
}

fn reported(state: &FeedFailureLatchState) -> Option<FeedFailureLatchSlot> {
    if replaceable(state.first.as_ref()) && state.terminal.is_some() {
        Some(if state.specific.is_some() {
            FeedFailureLatchSlot::Specific
        } else {
            FeedFailureLatchSlot::Terminal
        })
    } else {
        state.first.as_ref().map(|_| FeedFailureLatchSlot::First)
    }
}

/// Apply observations in order to a latch (`None`: a new latch) and return
/// its state, whose `reported` slot holds the failure the feed reports.
#[export]
pub fn feed_failure_latch_apply(
    state: Option<FeedFailureLatchState>,
    events: Vec<FeedFailureLatchEvent>,
) -> FeedFailureLatchState {
    let mut state = state.unwrap_or_default();
    for event in events {
        match event {
            FeedFailureLatchEvent::Remember { failure } => remember(&mut state, failure),
            FeedFailureLatchEvent::RememberPlayerFailure { player } => {
                let failure = FeedFailure {
                    player,
                    ..FeedFailure::new(FeedFailureReason::PlayerFailed)
                };
                remember_terminal(&mut state, failure, false, false);
            }
            FeedFailureLatchEvent::RememberFallbackIfEmpty { failure } => {
                if state.first.is_none() {
                    state.specific = blocking(&failure);
                    state.first = Some(failure);
                }
            }
            FeedFailureLatchEvent::RememberTerminal {
                failure,
                from_inactive_player_budget,
            } => remember_terminal(&mut state, failure, from_inactive_player_budget, false),
            FeedFailureLatchEvent::RememberMediaGaveUp { failure } => {
                remember_terminal(&mut state, failure, false, true)
            }
        }
        state.reported = reported(&state);
    }
    state
}
