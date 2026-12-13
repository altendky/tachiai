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
//! foreground.

use crate::export;

use super::twitch::{TwitchAuthFailure, TwitchValidatedExpiry, twitch_validated_expiry};
use super::twitch_device::{
    TwitchCodeField, TwitchDeviceBackoff, TwitchDevicePoll, TwitchDeviceTiming, TwitchDeviceWait,
    TwitchSignInFailure, twitch_device_acceptance, twitch_device_code_failure,
    twitch_device_deadline_ms, twitch_device_next_interval_ms, twitch_device_poll,
    twitch_device_poll_failure, twitch_device_wait,
};
use super::twitch_section::TwitchSignInProgress;

/// How long polls that do not reach Twitch are repeated, from the first one's
/// start.
const UNREACHED_MS: i64 = 30_000;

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

enum Ready {
    Go,
    Await,
    Expired,
}

const fn auth(failure: TwitchAuthFailure) -> TwitchSignInFailure {
    TwitchSignInFailure::Auth { failure }
}

struct Step<'a> {
    state: &'a mut TwitchSignInState,
    progress: Vec<TwitchSignInProgress>,
}

impl Step<'_> {
    fn publish(&mut self, progress: TwitchSignInProgress) {
        if self.state.progress != Some(progress) {
            self.state.progress = Some(progress);
            self.progress.push(progress);
        }
    }

    fn end(&mut self, failure: TwitchSignInFailure) -> TwitchSignInAction {
        self.publish(TwitchSignInProgress::Failed { failure });
        self.state.stage = TwitchSignInStage::Ended;
        TwitchSignInAction::Ended {
            failure: Some(failure),
        }
    }

    fn expired(&mut self) -> TwitchSignInAction {
        self.end(TwitchSignInFailure::ActivationExpired)
    }

    /// Android's `ready`: away, the step pauses; it goes on in the
    /// foreground before `deadline`.
    fn ready(
        &mut self,
        at: TwitchSignInMoment,
        deadline: Option<i64>,
        phase: TwitchSignInProgress,
    ) -> Ready {
        if !at.foreground {
            self.publish(TwitchSignInProgress::Paused);
        }
        if deadline.is_some_and(|deadline| at.now_ms >= deadline) {
            return Ready::Expired;
        }
        if !at.foreground {
            return Ready::Await;
        }
        self.publish(phase);
        Ready::Go
    }

    fn request(&mut self, at: TwitchSignInMoment) -> TwitchSignInAction {
        match self.ready(at, None, TwitchSignInProgress::Requesting) {
            Ready::Go => {
                self.state.requested_at_ms = at.now_ms;
                self.state.stage = TwitchSignInStage::Requesting;
                TwitchSignInAction::RequestDeviceCode
            }
            Ready::Await => {
                self.state.stage = TwitchSignInStage::Starting;
                TwitchSignInAction::AwaitForeground { until_ms: None }
            }
            Ready::Expired => self.expired(),
        }
    }

    /// The wait before the next poll, never past the challenge's deadline.
    fn wait(&mut self, at: TwitchSignInMoment) -> TwitchSignInAction {
        match twitch_device_wait(self.state.deadline_ms, at.now_ms, self.state.interval_ms) {
            TwitchDeviceWait::Expired => self.expired(),
            TwitchDeviceWait::Wait { ms } => {
                self.publish(TwitchSignInProgress::Waiting);
                let until_ms = at.now_ms.saturating_add(ms);
                self.state.next_poll_ms = Some(until_ms);
                self.state.stage = TwitchSignInStage::Waiting;
                TwitchSignInAction::Wait { until_ms }
            }
        }
    }

    fn poll(&mut self, at: TwitchSignInMoment) -> TwitchSignInAction {
        if let Some(until_ms) = self.state.next_poll_ms
            && at.now_ms < until_ms
        {
            return TwitchSignInAction::Wait { until_ms };
        }
        let deadline = self.state.deadline_ms;
        match self.ready(at, Some(deadline), TwitchSignInProgress::Waiting) {
            Ready::Go => {
                if at.pauses != self.state.started_pauses {
                    self.state.unreached_since_ms = None;
                }
                self.state.started_ms = at.now_ms;
                self.state.started_pauses = at.pauses;
                self.state.stage = TwitchSignInStage::Polling;
                TwitchSignInAction::Poll
            }
            Ready::Await => TwitchSignInAction::AwaitForeground {
                until_ms: Some(deadline),
            },
            Ready::Expired => self.expired(),
        }
    }

    /// A granted token is validated in the foreground within its acceptance
    /// deadline, never by polling its spent device code again.
    fn validate(&mut self, at: TwitchSignInMoment) -> TwitchSignInAction {
        let deadline = self.state.acceptance_deadline_ms;
        match self.ready(at, Some(deadline), TwitchSignInProgress::Validating) {
            Ready::Go => {
                self.state.started_ms = at.now_ms;
                self.state.started_pauses = at.pauses;
                self.state.stage = TwitchSignInStage::Validating;
                TwitchSignInAction::Validate
            }
            Ready::Await => {
                self.state.stage = TwitchSignInStage::Accepting;
                TwitchSignInAction::AwaitForeground {
                    until_ms: Some(deadline),
                }
            }
            Ready::Expired => self.expired(),
        }
    }

    /// Whether a request that got no answer was interrupted by a pause.
    fn interrupted(&self, at: TwitchSignInMoment, held: bool) -> bool {
        held || !at.foreground || at.pauses != self.state.started_pauses
    }

    fn apply(&mut self, event: TwitchSignInEvent) -> TwitchSignInAction {
        use TwitchSignInEvent as E;
        use TwitchSignInStage as S;
        let stage = self.state.stage;
        match event {
            E::Start { at } if matches!(stage, S::Idle | S::Ended) => {
                *self.state = TwitchSignInState::default();
                self.request(at)
            }
            E::Tick { at } => match stage {
                S::Starting => self.request(at),
                S::Activating => self.wait(at),
                S::Waiting => self.poll(at),
                S::Accepting => self.validate(at),
                _ => TwitchSignInAction::None,
            },
            E::DeviceCode { at, status, timing } if stage == S::Requesting => {
                if let Some(failure) = twitch_device_code_failure(status) {
                    return self.end(failure);
                }
                let Some(timing) = timing else {
                    return self.end(auth(TwitchAuthFailure::InvalidResponse));
                };
                let Some(deadline) =
                    twitch_device_deadline_ms(self.state.requested_at_ms, timing.expires_ms)
                else {
                    return self.end(auth(TwitchAuthFailure::InvalidResponse));
                };
                if at.now_ms >= deadline {
                    return self.expired();
                }
                self.state.expires_ms = timing.expires_ms;
                self.state.interval_ms = timing.interval_ms;
                self.state.deadline_ms = deadline;
                self.state.stage = S::Activating;
                TwitchSignInAction::ShowActivation
            }
            E::PollAnswer {
                at,
                status,
                error,
                message,
            } if stage == S::Polling => {
                self.state.unreached_since_ms = None;
                if at.now_ms >= self.state.deadline_ms {
                    return self.expired();
                }
                match twitch_device_poll(status, error, message) {
                    TwitchDevicePoll::Granted => {
                        self.state.stage = S::Granted;
                        TwitchSignInAction::ReadToken
                    }
                    TwitchDevicePoll::Pending => self.wait(at),
                    TwitchDevicePoll::SlowDown => {
                        self.state.interval_ms = twitch_device_next_interval_ms(
                            self.state.interval_ms,
                            self.state.expires_ms,
                            TwitchDeviceBackoff::SlowDown,
                        );
                        self.wait(at)
                    }
                    poll => self.end(
                        twitch_device_poll_failure(poll)
                            .unwrap_or(auth(TwitchAuthFailure::Rejected)),
                    ),
                }
            }
            E::PollUnanswered { at, held } if stage == S::Polling => {
                if !self.interrupted(at, held) {
                    return self.end(auth(TwitchAuthFailure::Network));
                }
                self.publish(TwitchSignInProgress::Paused);
                self.wait(at)
            }
            E::PollUnreached { at } if stage == S::Polling => {
                let since = *self
                    .state
                    .unreached_since_ms
                    .get_or_insert(self.state.started_ms);
                if self.interrupted(at, false) {
                    self.publish(TwitchSignInProgress::Paused);
                } else if at.now_ms.saturating_sub(since) >= UNREACHED_MS {
                    return self.end(auth(TwitchAuthFailure::Network));
                }
                self.wait(at)
            }
            E::Token { at, lifetime_ms } if stage == S::Granted => {
                let Some(acceptance) = twitch_device_acceptance(self.state.started_ms, lifetime_ms)
                else {
                    return self.end(auth(TwitchAuthFailure::InvalidResponse));
                };
                self.state.token_deadline_ms = acceptance.token_deadline_ms;
                self.state.acceptance_deadline_ms = acceptance.acceptance_deadline_ms;
                self.validate(at)
            }
            E::Validation { at, lifetime_ms } if stage == S::Validating => {
                if at.now_ms >= self.state.acceptance_deadline_ms {
                    return self.expired();
                }
                // Only Twitch bounds the grant's lifetime; without a stated
                // expiry it lasts until Twitch rejects it.
                let provider_deadline_ms = match twitch_validated_expiry(
                    self.state.token_deadline_ms,
                    self.state.started_ms,
                    lifetime_ms,
                    at.now_ms,
                    at.now_ms,
                ) {
                    None => return self.end(auth(TwitchAuthFailure::InvalidResponse)),
                    Some(TwitchValidatedExpiry::Expired) => return self.expired(),
                    Some(TwitchValidatedExpiry::Current {
                        provider_deadline_ms,
                        ..
                    }) => provider_deadline_ms,
                };
                // A validation that straddled a pause is repeated in the
                // foreground.
                if !at.foreground || at.pauses != self.state.started_pauses {
                    return self.validate(at);
                }
                self.publish(TwitchSignInProgress::Succeeded);
                self.state.stage = S::Ended;
                TwitchSignInAction::Approved {
                    validated_at_ms: self.state.started_ms,
                    provider_deadline_ms,
                }
            }
            E::ValidationUnanswered { at, held } if stage == S::Validating => {
                if self.interrupted(at, held) {
                    self.validate(at)
                } else {
                    self.end(auth(TwitchAuthFailure::Network))
                }
            }
            E::Failed { failure } if !matches!(stage, S::Idle | S::Ended) => self.end(failure),
            E::Cancel if !matches!(stage, S::Idle | S::Ended) => {
                self.publish(TwitchSignInProgress::Cancelled);
                self.state.stage = S::Ended;
                TwitchSignInAction::Ended { failure: None }
            }
            _ => TwitchSignInAction::None,
        }
    }
}

/// Applies events to a sign-in in order, with one outcome per event.
#[export]
pub fn twitch_sign_in_apply(
    state: Option<TwitchSignInState>,
    events: Vec<TwitchSignInEvent>,
) -> TwitchSignInApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events
        .into_iter()
        .map(|event| {
            let mut step = Step {
                state: &mut state,
                progress: Vec::new(),
            };
            let action = step.apply(event);
            TwitchSignInOutcome {
                progress: step.progress,
                action,
            }
        })
        .collect();
    TwitchSignInApplied { state, outcomes }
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
