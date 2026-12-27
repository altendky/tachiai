//! A Twitch device sign-in (Connect or Reconnect) as a state machine
//! (#1372): when to ask for the device code, when to poll and when to
//! validate the new token; pausing while the app is away and going on when
//! it returns; and how each answer ends or continues the sign-in. Android's
//! `requestTwitchCatalogAuthorization` and the web's Connect and poll both
//! drive it, so a sign-in pauses in the background on both.
//!
//! The host makes the requests and reads their answers: the device code,
//! user code and tokens stay with it. Times are the host's monotonic
//! milliseconds. Each event carries the moment it happened: the time,
//! whether the app is in the foreground, and how many times it has left the
//! foreground. The steps are the shared device sign-in's
//! (`device_sign_in.rs`); this reads Twitch's answers into it.

use crate::export;

use super::device_sign_in::{
    Acceptance, Action, Checked, DevicePhase, DeviceProvider, Event, Moment, Poll, Stage, State,
    Step,
};
use super::twitch::{TwitchAuthFailure, TwitchValidatedExpiry, twitch_validated_expiry};
use super::twitch_device::{
    TwitchCodeField, TwitchDeviceBackoff, TwitchDevicePoll, TwitchDeviceTiming,
    TwitchSignInFailure, twitch_device_acceptance, twitch_device_code_failure,
    twitch_device_next_interval_ms, twitch_device_poll, twitch_device_poll_failure,
};
use super::twitch_section::TwitchSignInProgress;

/// When a sign-in event happened, as the host sees it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchSignInMoment {
    pub now_ms: i64,
    /// The app is in the foreground.
    pub foreground: bool,
    /// How many times the app has left the foreground. A request that began
    /// at another count was interrupted by a pause.
    pub pauses: i64,
}

/// Where a sign-in is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchSignInStage {
    /// Not started.
    Idle,
    /// Waiting for the foreground before asking for a device code.
    Starting,
    /// The device code request is in flight.
    Requesting,
    /// The host shows the activation.
    Activating,
    /// Waiting for the next poll, and for the foreground.
    Waiting,
    /// A poll is in flight.
    Polling,
    /// The host reads a granted token.
    Granted,
    /// Waiting for the foreground before validating the token.
    Accepting,
    /// The token's validation is in flight.
    Validating,
    Ended,
}

/// A sign-in. Start from `None`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchSignInState {
    pub stage: TwitchSignInStage,
    /// The progress line last published.
    pub progress: Option<TwitchSignInProgress>,
    /// When the device code was requested.
    pub requested_at_ms: i64,
    /// The challenge's lifetime, deadline and poll interval.
    pub expires_ms: i64,
    pub deadline_ms: i64,
    pub interval_ms: i64,
    /// When the next poll is due, once waiting.
    pub next_poll_ms: Option<i64>,
    /// When the poll or validation in flight started, and the pause count
    /// then.
    pub started_ms: i64,
    pub started_pauses: i64,
    /// When the first of the polls that did not reach Twitch started, until
    /// one is answered or the app leaves the foreground.
    pub unreached_since_ms: Option<i64>,
    /// A granted token's stated expiry, and the deadline for accepting it.
    pub token_deadline_ms: Option<i64>,
    pub acceptance_deadline_ms: i64,
}

impl Default for TwitchSignInState {
    fn default() -> Self {
        Self {
            stage: TwitchSignInStage::Idle,
            progress: None,
            requested_at_ms: 0,
            expires_ms: 0,
            deadline_ms: 0,
            interval_ms: 0,
            next_poll_ms: None,
            started_ms: 0,
            started_pauses: 0,
            unreached_since_ms: None,
            token_deadline_ms: None,
            acceptance_deadline_ms: 0,
        }
    }
}

/// One input to a sign-in.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchSignInEvent {
    /// Begin a sign-in. A sign-in in progress is not restarted.
    Start { at: TwitchSignInMoment },
    /// A wait the sign-in asked for ended, or the app returned to the
    /// foreground.
    Tick { at: TwitchSignInMoment },
    /// The device code request's answer: its status and, when the answer
    /// parsed, the challenge's timing (`twitch_device_challenge`). An
    /// answer that did not parse is sent with `None`, so that a failing
    /// status is still read first.
    DeviceCode {
        at: TwitchSignInMoment,
        status: i32,
        timing: Option<TwitchDeviceTiming>,
    },
    /// A poll's answer: its status and `error` and `message` fields.
    PollAnswer {
        at: TwitchSignInMoment,
        status: i32,
        error: TwitchCodeField,
        message: TwitchCodeField,
    },
    /// A poll got no answer. `held`: the host did not send it because the
    /// app had left the foreground.
    PollUnanswered { at: TwitchSignInMoment, held: bool },
    /// A poll did not reach Twitch, or its connection broke: sent instead of
    /// `PollUnanswered` by a host whose network may come back later than the
    /// app does (Android and the iPhone). Another poll follows at the
    /// interval, for 30 seconds from the start of the first such poll and not
    /// past the code's expiry.
    PollUnreached { at: TwitchSignInMoment },
    /// A granted token's answer parsed, with its stated lifetime (`None`:
    /// none stated).
    Token {
        at: TwitchSignInMoment,
        lifetime_ms: Option<i64>,
    },
    /// The token's validation parsed, with its stated lifetime.
    Validation {
        at: TwitchSignInMoment,
        lifetime_ms: Option<i64>,
    },
    /// The validation got no answer.
    ValidationUnanswered { at: TwitchSignInMoment, held: bool },
    /// The host ended the sign-in: a request got no answer that ends it, or
    /// an answer did not parse.
    Failed { failure: TwitchSignInFailure },
    /// The user cancelled the sign-in.
    Cancel,
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchSignInAction {
    /// Nothing now: an answer is awaited, or the event did not apply.
    None,
    /// Wait for the app to return to the foreground, at most until
    /// `until_ms` (`None`: no limit), then send `Tick`.
    AwaitForeground { until_ms: Option<i64> },
    /// Ask for a device code, then send `DeviceCode`.
    RequestDeviceCode,
    /// Show the activation, then send `Tick`.
    ShowActivation,
    /// Wait until `until_ms`, then send `Tick`.
    Wait { until_ms: i64 },
    /// Poll, then send `PollAnswer`, `PollUnanswered` or `PollUnreached`.
    Poll,
    /// Read the granted token's answer, then send `Token` or `Failed`.
    ReadToken,
    /// Validate the token, then send `Validation`, `ValidationUnanswered` or
    /// `Failed`.
    Validate,
    /// The token is accepted. `provider_deadline_ms`: when it expires, or
    /// `None` when Twitch stated no expiry, so it lasts until Twitch
    /// rejects it. `validated_at_ms`: when its accepted validation started.
    Approved {
        validated_at_ms: i64,
        provider_deadline_ms: Option<i64>,
    },
    /// The sign-in ended without a grant: its failure, or `None` when it was
    /// cancelled.
    Ended {
        failure: Option<TwitchSignInFailure>,
    },
}

/// The result of one [`TwitchSignInEvent`]: the progress lines published, in
/// order, and the host's next action.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchSignInOutcome {
    pub progress: Vec<TwitchSignInProgress>,
    pub action: TwitchSignInAction,
}

/// A sign-in after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchSignInApplied {
    pub state: TwitchSignInState,
    pub outcomes: Vec<TwitchSignInOutcome>,
}

impl DeviceProvider for TwitchSignInProgress {
    type Progress = Self;
    type Failure = TwitchSignInFailure;

    fn progress(phase: DevicePhase) -> Self {
        match phase {
            DevicePhase::Requesting => Self::Requesting,
            DevicePhase::Waiting => Self::Waiting,
            DevicePhase::Paused => Self::Paused,
            DevicePhase::Validating => Self::Validating,
            DevicePhase::Succeeded => Self::Succeeded,
            DevicePhase::Cancelled => Self::Cancelled,
        }
    }

    fn failed(failure: TwitchSignInFailure) -> Self {
        Self::Failed { failure }
    }

    fn expired() -> TwitchSignInFailure {
        TwitchSignInFailure::ActivationExpired
    }

    fn network() -> TwitchSignInFailure {
        auth(TwitchAuthFailure::Network)
    }

    fn invalid() -> TwitchSignInFailure {
        auth(TwitchAuthFailure::InvalidResponse)
    }
}

const fn auth(failure: TwitchAuthFailure) -> TwitchSignInFailure {
    TwitchSignInFailure::Auth { failure }
}

const fn moment(at: TwitchSignInMoment) -> Moment {
    Moment {
        now_ms: at.now_ms,
        foreground: at.foreground,
        pauses: at.pauses,
    }
}

const fn stage(stage: TwitchSignInStage) -> Stage {
    use TwitchSignInStage as T;
    match stage {
        T::Idle => Stage::Idle,
        T::Starting => Stage::Starting,
        T::Requesting => Stage::Requesting,
        T::Activating => Stage::Activating,
        T::Waiting => Stage::Waiting,
        T::Polling => Stage::Polling,
        T::Granted => Stage::Granted,
        T::Accepting => Stage::Accepting,
        T::Validating => Stage::Validating,
        T::Ended => Stage::Ended,
    }
}

const fn twitch_stage(stage: Stage) -> TwitchSignInStage {
    use TwitchSignInStage as T;
    match stage {
        Stage::Idle => T::Idle,
        Stage::Starting => T::Starting,
        Stage::Requesting => T::Requesting,
        Stage::Activating => T::Activating,
        Stage::Waiting => T::Waiting,
        Stage::Polling => T::Polling,
        Stage::Granted => T::Granted,
        Stage::Accepting => T::Accepting,
        Stage::Validating => T::Validating,
        Stage::Ended => T::Ended,
    }
}

fn engine_state(state: TwitchSignInState) -> State<TwitchSignInProgress> {
    State {
        stage: stage(state.stage),
        progress: state.progress,
        requested_at_ms: state.requested_at_ms,
        expires_ms: state.expires_ms,
        deadline_ms: state.deadline_ms,
        interval_ms: state.interval_ms,
        next_poll_ms: state.next_poll_ms,
        started_ms: state.started_ms,
        started_pauses: state.started_pauses,
        unreached_since_ms: state.unreached_since_ms,
        token_deadline_ms: state.token_deadline_ms,
        acceptance_deadline_ms: state.acceptance_deadline_ms,
    }
}

fn twitch_state(state: State<TwitchSignInProgress>) -> TwitchSignInState {
    TwitchSignInState {
        stage: twitch_stage(state.stage),
        progress: state.progress,
        requested_at_ms: state.requested_at_ms,
        expires_ms: state.expires_ms,
        deadline_ms: state.deadline_ms,
        interval_ms: state.interval_ms,
        next_poll_ms: state.next_poll_ms,
        started_ms: state.started_ms,
        started_pauses: state.started_pauses,
        unreached_since_ms: state.unreached_since_ms,
        token_deadline_ms: state.token_deadline_ms,
        acceptance_deadline_ms: state.acceptance_deadline_ms,
    }
}

/// Twitch's reading of an event, against the sign-in it applies to.
fn event(
    state: &State<TwitchSignInProgress>,
    event: TwitchSignInEvent,
) -> Event<TwitchSignInFailure> {
    use TwitchSignInEvent as E;
    match event {
        E::Start { at } => Event::Start { at: moment(at) },
        E::Tick { at } => Event::Tick { at: moment(at) },
        E::DeviceCode { at, status, timing } => Event::DeviceCode {
            at: moment(at),
            refused: twitch_device_code_failure(status),
            timing: timing.map(|timing| (timing.expires_ms, timing.interval_ms)),
        },
        E::PollAnswer {
            at,
            status,
            error,
            message,
        } => Event::PollAnswer {
            at: moment(at),
            poll: match twitch_device_poll(status, error, message) {
                TwitchDevicePoll::Granted => Poll::Granted,
                TwitchDevicePoll::Pending => Poll::Pending,
                TwitchDevicePoll::SlowDown => Poll::SlowDown {
                    interval_ms: twitch_device_next_interval_ms(
                        state.interval_ms,
                        state.expires_ms,
                        TwitchDeviceBackoff::SlowDown,
                    ),
                },
                poll => Poll::End(
                    twitch_device_poll_failure(poll).unwrap_or(auth(TwitchAuthFailure::Rejected)),
                ),
            },
        },
        E::PollUnanswered { at, held } => Event::PollUnanswered {
            at: moment(at),
            held,
        },
        E::PollUnreached { at } => Event::PollUnreached { at: moment(at) },
        E::Token { at, lifetime_ms } => Event::Token {
            at: moment(at),
            acceptance: twitch_device_acceptance(state.started_ms, lifetime_ms).map(|acceptance| {
                Acceptance {
                    token_deadline_ms: acceptance.token_deadline_ms,
                    acceptance_deadline_ms: acceptance.acceptance_deadline_ms,
                }
            }),
        },
        E::Validation { at, lifetime_ms } => Event::Validation {
            at: moment(at),
            // Only Twitch bounds the grant's lifetime; without a stated
            // expiry it lasts until Twitch rejects it.
            checked: match twitch_validated_expiry(
                state.token_deadline_ms,
                state.started_ms,
                lifetime_ms,
                at.now_ms,
                at.now_ms,
            ) {
                None => Checked::Ended(auth(TwitchAuthFailure::InvalidResponse)),
                Some(TwitchValidatedExpiry::Expired) => Checked::Expired,
                Some(TwitchValidatedExpiry::Current {
                    provider_deadline_ms,
                    ..
                }) => Checked::Current {
                    provider_deadline_ms,
                },
            },
        },
        E::ValidationUnanswered { at, held } => Event::ValidationUnanswered {
            at: moment(at),
            held,
        },
        E::Failed { failure } => Event::Failed { failure },
        E::Cancel => Event::Cancel,
    }
}

fn action(action: Action<TwitchSignInFailure>) -> TwitchSignInAction {
    use TwitchSignInAction as T;
    match action {
        Action::None => T::None,
        Action::AwaitForeground { until_ms } => T::AwaitForeground { until_ms },
        Action::RequestDeviceCode => T::RequestDeviceCode,
        Action::ShowActivation => T::ShowActivation,
        Action::Wait { until_ms } => T::Wait { until_ms },
        Action::Poll => T::Poll,
        Action::ReadToken => T::ReadToken,
        Action::Validate => T::Validate,
        Action::Approved {
            validated_at_ms,
            provider_deadline_ms,
        } => T::Approved {
            validated_at_ms,
            provider_deadline_ms,
        },
        Action::Ended { failure } => T::Ended { failure },
    }
}

/// Applies events to a sign-in in order, with one outcome per event.
#[export]
pub fn twitch_sign_in_apply(
    state: Option<TwitchSignInState>,
    events: Vec<TwitchSignInEvent>,
) -> TwitchSignInApplied {
    let mut state = engine_state(state.unwrap_or_default());
    let outcomes = events
        .into_iter()
        .map(|next| {
            let next = event(&state, next);
            let mut step = Step::<TwitchSignInProgress>::new(&mut state);
            let action = action(step.apply(next));
            TwitchSignInOutcome {
                progress: step.progress,
                action,
            }
        })
        .collect();
    TwitchSignInApplied {
        state: twitch_state(state),
        outcomes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(now_ms: i64) -> TwitchSignInMoment {
        TwitchSignInMoment {
            now_ms,
            foreground: true,
            pauses: 0,
        }
    }

    fn away(now_ms: i64, pauses: i64) -> TwitchSignInMoment {
        TwitchSignInMoment {
            now_ms,
            foreground: false,
            pauses,
        }
    }

    fn timing() -> Option<TwitchDeviceTiming> {
        Some(TwitchDeviceTiming {
            expires_ms: 60_000,
            interval_ms: 5_000,
        })
    }

    fn actions(events: Vec<TwitchSignInEvent>) -> Vec<TwitchSignInAction> {
        twitch_sign_in_apply(None, events)
            .outcomes
            .into_iter()
            .map(|outcome| outcome.action)
            .collect()
    }

    fn pending(now_ms: i64) -> TwitchSignInEvent {
        TwitchSignInEvent::PollAnswer {
            at: at(now_ms),
            status: 400,
            error: TwitchCodeField::Omitted,
            message: TwitchCodeField::Text {
                value: "authorization_pending".into(),
            },
        }
    }

    fn granted(now_ms: i64) -> TwitchSignInEvent {
        TwitchSignInEvent::PollAnswer {
            at: at(now_ms),
            status: 200,
            error: TwitchCodeField::Omitted,
            message: TwitchCodeField::Omitted,
        }
    }

    #[test]
    fn a_sign_in_polls_validates_and_is_approved() {
        use TwitchSignInAction as A;
        use TwitchSignInEvent as E;
        let applied = twitch_sign_in_apply(
            None,
            vec![
                E::Start { at: at(1_000) },
                E::DeviceCode {
                    at: at(1_000),
                    status: 200,
                    timing: timing(),
                },
                E::Tick { at: at(1_000) },
                E::Tick { at: at(6_000) },
                pending(6_000),
                E::Tick { at: at(11_000) },
                granted(12_000),
                E::Token {
                    at: at(12_000),
                    lifetime_ms: Some(14_400_000),
                },
                E::Validation {
                    at: at(14_000),
                    lifetime_ms: Some(14_399_000),
                },
            ],
        );
        let actions: Vec<_> = applied.outcomes.iter().map(|o| o.action).collect();
        assert_eq!(
            actions,
            vec![
                A::RequestDeviceCode,
                A::ShowActivation,
                A::Wait { until_ms: 6_000 },
                A::Poll,
                A::Wait { until_ms: 11_000 },
                A::Poll,
                A::ReadToken,
                A::Validate,
                A::Approved {
                    validated_at_ms: 12_000,
                    provider_deadline_ms: Some(11_000 + 14_400_000),
                },
            ]
        );
        let progress: Vec<_> = applied
            .outcomes
            .into_iter()
            .flat_map(|o| o.progress)
            .collect();
        assert_eq!(
            progress,
            vec![
                TwitchSignInProgress::Requesting,
                TwitchSignInProgress::Waiting,
                TwitchSignInProgress::Validating,
                TwitchSignInProgress::Succeeded,
            ]
        );
    }

    #[test]
    fn a_paused_wait_resumes_only_in_the_foreground_before_the_deadline() {
        use TwitchSignInAction as A;
        use TwitchSignInEvent as E;
        let start = vec![
            E::Start { at: at(0) },
            E::DeviceCode {
                at: at(0),
                status: 200,
                timing: timing(),
            },
            E::Tick { at: at(0) },
        ];
        let mut resumed = start.clone();
        resumed.extend([E::Tick { at: away(5_000, 1) }, E::Tick { at: at(20_000) }]);
        assert_eq!(
            actions(resumed)[3..],
            [
                A::AwaitForeground {
                    until_ms: Some(60_000)
                },
                A::Poll
            ]
        );
        let mut expired = start;
        expired.extend([E::Tick { at: away(5_000, 1) }, E::Tick { at: at(60_000) }]);
        assert_eq!(
            actions(expired)[4],
            A::Ended {
                failure: Some(TwitchSignInFailure::ActivationExpired)
            }
        );
    }

    #[test]
    fn an_unanswered_request_ends_only_when_no_pause_interrupted_it() {
        use TwitchSignInAction as A;
        use TwitchSignInEvent as E;
        let polling = vec![
            E::Start { at: at(0) },
            E::DeviceCode {
                at: at(0),
                status: 200,
                timing: timing(),
            },
            E::Tick { at: at(0) },
            E::Tick { at: at(5_000) },
        ];
        let mut network = polling.clone();
        network.push(E::PollUnanswered {
            at: at(6_000),
            held: false,
        });
        assert_eq!(
            actions(network)[4],
            A::Ended {
                failure: Some(auth(TwitchAuthFailure::Network))
            }
        );
        let mut paused = polling;
        paused.push(E::PollUnanswered {
            at: TwitchSignInMoment {
                now_ms: 6_000,
                foreground: true,
                pauses: 1,
            },
            held: false,
        });
        let applied = twitch_sign_in_apply(None, paused);
        let last = applied.outcomes.last().unwrap();
        assert_eq!(last.action, A::Wait { until_ms: 11_000 });
        assert_eq!(
            last.progress,
            vec![TwitchSignInProgress::Paused, TwitchSignInProgress::Waiting]
        );
    }

    #[test]
    fn a_poll_that_did_not_reach_twitch_is_repeated_for_30_seconds() {
        use TwitchSignInAction as A;
        use TwitchSignInEvent as E;
        let polling = vec![
            E::Start { at: at(0) },
            E::DeviceCode {
                at: at(0),
                status: 200,
                timing: timing(),
            },
            E::Tick { at: at(0) },
            E::Tick { at: at(5_000) },
            E::PollUnreached { at: at(5_100) },
            E::Tick { at: at(10_100) },
        ];
        // Each repeat's token has the whole acceptance budget.
        let mut accepted = polling.clone();
        accepted.extend([
            granted(39_000),
            E::Token {
                at: at(39_000),
                lifetime_ms: None,
            },
        ]);
        let applied = twitch_sign_in_apply(None, accepted);
        assert_eq!(applied.state.acceptance_deadline_ms, 40_100);
        assert_eq!(applied.outcomes.last().unwrap().action, A::Validate);
        let mut ended = polling;
        ended.push(E::PollUnreached { at: at(35_000) });
        assert_eq!(
            actions(ended)[4..],
            [
                A::Wait { until_ms: 10_100 },
                A::Poll,
                A::Ended {
                    failure: Some(auth(TwitchAuthFailure::Network))
                }
            ]
        );
    }

    #[test]
    fn deadlines_past_the_range_are_invalid_responses() {
        use TwitchSignInAction as A;
        use TwitchSignInEvent as E;
        let invalid = A::Ended {
            failure: Some(auth(TwitchAuthFailure::InvalidResponse)),
        };
        let late = i64::MAX - 1_000;
        assert_eq!(
            actions(vec![
                E::Start { at: at(late) },
                E::DeviceCode {
                    at: at(late),
                    status: 200,
                    timing: timing(),
                },
            ])[1],
            invalid
        );
        assert_eq!(
            actions(vec![
                E::Start { at: at(0) },
                E::DeviceCode {
                    at: at(0),
                    status: 200,
                    timing: timing(),
                },
                E::Tick { at: at(0) },
                E::Tick { at: at(5_000) },
                granted(5_000),
                E::Token {
                    at: at(5_000),
                    lifetime_ms: None,
                },
                E::Validation {
                    at: at(6_000),
                    lifetime_ms: Some(i64::MAX),
                },
            ])[6],
            invalid
        );
    }

    #[test]
    fn events_out_of_turn_change_nothing() {
        let applied = twitch_sign_in_apply(None, vec![granted(0), TwitchSignInEvent::Cancel]);
        assert_eq!(applied.state, TwitchSignInState::default());
        assert!(
            applied
                .outcomes
                .iter()
                .all(|o| o.action == TwitchSignInAction::None && o.progress.is_empty())
        );
    }
}
