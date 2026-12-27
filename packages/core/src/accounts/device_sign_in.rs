//! A device sign-in (RFC 8628) as a state machine, for any provider that
//! signs a device in by a code the user approves elsewhere (#1989): when to
//! ask for the device code, when to poll and when to check the new grant;
//! pausing while the app is away and going on when it returns; and how each
//! answer ends or continues the sign-in. Twitch's (`twitch_sign_in.rs`) and
//! ABEMA's (`abema_device_sign_in.rs`) sign-ins both run on it, each with its
//! own progress lines and failures.
//!
//! The host makes the requests and reads their answers: codes and tokens stay
//! with it. Times are the host's monotonic milliseconds.

/// How long polls that do not reach the provider are repeated, from the first
/// one's start.
const UNREACHED_MS: i64 = 30_000;

/// What a provider's sign-in publishes and how it fails.
pub(super) trait DeviceProvider {
    type Progress: Copy + PartialEq;
    type Failure: Copy;

    fn progress(phase: DevicePhase) -> Self::Progress;
    fn failed(failure: Self::Failure) -> Self::Progress;
    /// The device code's lifetime, or the new grant's acceptance budget, ran
    /// out.
    fn expired() -> Self::Failure;
    /// A request got no answer.
    fn network() -> Self::Failure;
    /// An answer did not parse or broke the rules.
    fn invalid() -> Self::Failure;
}

/// A progress line every provider has.
#[derive(Clone, Copy)]
pub(super) enum DevicePhase {
    Requesting,
    Waiting,
    Paused,
    Validating,
    Succeeded,
    Cancelled,
}

/// When an event happened, as the host sees it.
#[derive(Clone, Copy)]
pub(super) struct Moment {
    pub now_ms: i64,
    pub foreground: bool,
    pub pauses: i64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Stage {
    Idle,
    Starting,
    Requesting,
    Activating,
    Waiting,
    Polling,
    Granted,
    Accepting,
    Validating,
    Ended,
}

/// A sign-in; each provider's exported state holds the same fields.
#[derive(Clone, Copy)]
pub(super) struct State<P> {
    pub stage: Stage,
    pub progress: Option<P>,
    pub requested_at_ms: i64,
    pub expires_ms: i64,
    pub deadline_ms: i64,
    pub interval_ms: i64,
    pub next_poll_ms: Option<i64>,
    pub started_ms: i64,
    pub started_pauses: i64,
    pub unreached_since_ms: Option<i64>,
    pub token_deadline_ms: Option<i64>,
    pub acceptance_deadline_ms: i64,
}

impl<P> Default for State<P> {
    fn default() -> Self {
        Self {
            stage: Stage::Idle,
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

/// What a poll answer means, as the provider reads it.
pub(super) enum Poll<F> {
    Granted,
    Pending,
    /// Keep polling at this longer interval.
    SlowDown {
        interval_ms: i64,
    },
    End(F),
}

/// What the grant's check found, as the provider reads it.
pub(super) enum Checked<F> {
    Ended(F),
    Expired,
    /// The grant is good until `provider_deadline_ms` (`None`: no stated
    /// expiry).
    Current {
        provider_deadline_ms: Option<i64>,
    },
}

/// A granted token's deadlines.
pub(super) struct Acceptance {
    pub token_deadline_ms: Option<i64>,
    pub acceptance_deadline_ms: i64,
}

pub(super) enum Event<F> {
    Start {
        at: Moment,
    },
    Tick {
        at: Moment,
    },
    /// The device code's answer: a refusal, or the challenge's lifetime and
    /// poll interval (`None`: it did not parse).
    DeviceCode {
        at: Moment,
        refused: Option<F>,
        timing: Option<(i64, i64)>,
    },
    PollAnswer {
        at: Moment,
        poll: Poll<F>,
    },
    PollUnanswered {
        at: Moment,
        held: bool,
    },
    PollUnreached {
        at: Moment,
    },
    /// The granted token's deadlines (`None`: past the range).
    Token {
        at: Moment,
        acceptance: Option<Acceptance>,
    },
    /// The grant's check answered.
    Validation {
        at: Moment,
        checked: Checked<F>,
    },
    ValidationUnanswered {
        at: Moment,
        held: bool,
    },
    Failed {
        failure: F,
    },
    Cancel,
}

pub(super) enum Action<F> {
    None,
    AwaitForeground {
        until_ms: Option<i64>,
    },
    RequestDeviceCode,
    ShowActivation,
    Wait {
        until_ms: i64,
    },
    Poll,
    ReadToken,
    Validate,
    Approved {
        validated_at_ms: i64,
        provider_deadline_ms: Option<i64>,
    },
    Ended {
        failure: Option<F>,
    },
}

enum Ready {
    Go,
    Await,
    Expired,
}

pub(super) struct Step<'a, D: DeviceProvider> {
    pub state: &'a mut State<D::Progress>,
    pub progress: Vec<D::Progress>,
}

impl<'a, D: DeviceProvider> Step<'a, D> {
    pub fn new(state: &'a mut State<D::Progress>) -> Self {
        Self {
            state,
            progress: Vec::new(),
        }
    }

    fn publish(&mut self, progress: D::Progress) {
        if self.state.progress != Some(progress) {
            self.state.progress = Some(progress);
            self.progress.push(progress);
        }
    }

    fn phase(&mut self, phase: DevicePhase) {
        self.publish(D::progress(phase));
    }

    fn end(&mut self, failure: D::Failure) -> Action<D::Failure> {
        self.publish(D::failed(failure));
        self.state.stage = Stage::Ended;
        Action::Ended {
            failure: Some(failure),
        }
    }

    fn expired(&mut self) -> Action<D::Failure> {
        self.end(D::expired())
    }

    /// Android's `ready`: away, the step pauses; it goes on in the
    /// foreground before `deadline`.
    fn ready(&mut self, at: Moment, deadline: Option<i64>, phase: DevicePhase) -> Ready {
        if !at.foreground {
            self.phase(DevicePhase::Paused);
        }
        if deadline.is_some_and(|deadline| at.now_ms >= deadline) {
            return Ready::Expired;
        }
        if !at.foreground {
            return Ready::Await;
        }
        self.phase(phase);
        Ready::Go
    }

    fn request(&mut self, at: Moment) -> Action<D::Failure> {
        match self.ready(at, None, DevicePhase::Requesting) {
            Ready::Go => {
                self.state.requested_at_ms = at.now_ms;
                self.state.stage = Stage::Requesting;
                Action::RequestDeviceCode
            }
            Ready::Await => {
                self.state.stage = Stage::Starting;
                Action::AwaitForeground { until_ms: None }
            }
            Ready::Expired => self.expired(),
        }
    }

    /// The wait before the next poll, never past the challenge's deadline.
    fn wait(&mut self, at: Moment) -> Action<D::Failure> {
        let Some(ms) = wait_ms(self.state.deadline_ms, at.now_ms, self.state.interval_ms) else {
            return self.expired();
        };
        self.phase(DevicePhase::Waiting);
        let until_ms = at.now_ms.saturating_add(ms);
        self.state.next_poll_ms = Some(until_ms);
        self.state.stage = Stage::Waiting;
        Action::Wait { until_ms }
    }

    fn poll(&mut self, at: Moment) -> Action<D::Failure> {
        if let Some(until_ms) = self.state.next_poll_ms
            && at.now_ms < until_ms
        {
            return Action::Wait { until_ms };
        }
        let deadline = self.state.deadline_ms;
        match self.ready(at, Some(deadline), DevicePhase::Waiting) {
            Ready::Go => {
                if at.pauses != self.state.started_pauses {
                    self.state.unreached_since_ms = None;
                }
                self.state.started_ms = at.now_ms;
                self.state.started_pauses = at.pauses;
                self.state.stage = Stage::Polling;
                Action::Poll
            }
            Ready::Await => Action::AwaitForeground {
                until_ms: Some(deadline),
            },
            Ready::Expired => self.expired(),
        }
    }

    /// A granted token is checked in the foreground within its acceptance
    /// deadline, never by polling its spent device code again.
    fn validate(&mut self, at: Moment) -> Action<D::Failure> {
        let deadline = self.state.acceptance_deadline_ms;
        match self.ready(at, Some(deadline), DevicePhase::Validating) {
            Ready::Go => {
                self.state.started_ms = at.now_ms;
                self.state.started_pauses = at.pauses;
                self.state.stage = Stage::Validating;
                Action::Validate
            }
            Ready::Await => {
                self.state.stage = Stage::Accepting;
                Action::AwaitForeground {
                    until_ms: Some(deadline),
                }
            }
            Ready::Expired => self.expired(),
        }
    }

    /// Whether a request that got no answer was interrupted by a pause.
    fn interrupted(&self, at: Moment, held: bool) -> bool {
        held || !at.foreground || at.pauses != self.state.started_pauses
    }

    pub fn apply(&mut self, event: Event<D::Failure>) -> Action<D::Failure> {
        use Event as E;
        use Stage as S;
        let stage = self.state.stage;
        match event {
            E::Start { at } if matches!(stage, S::Idle | S::Ended) => {
                *self.state = State::default();
                self.request(at)
            }
            E::Tick { at } => match stage {
                S::Starting => self.request(at),
                S::Activating => self.wait(at),
                S::Waiting => self.poll(at),
                S::Accepting => self.validate(at),
                _ => Action::None,
            },
            E::DeviceCode {
                at,
                refused,
                timing,
            } if stage == S::Requesting => {
                if let Some(failure) = refused {
                    return self.end(failure);
                }
                let Some((expires_ms, interval_ms)) = timing else {
                    return self.end(D::invalid());
                };
                let Some(deadline) = self.state.requested_at_ms.checked_add(expires_ms) else {
                    return self.end(D::invalid());
                };
                if at.now_ms >= deadline {
                    return self.expired();
                }
                self.state.expires_ms = expires_ms;
                self.state.interval_ms = interval_ms;
                self.state.deadline_ms = deadline;
                self.state.stage = S::Activating;
                Action::ShowActivation
            }
            E::PollAnswer { at, poll } if stage == S::Polling => {
                self.state.unreached_since_ms = None;
                if at.now_ms >= self.state.deadline_ms {
                    return self.expired();
                }
                match poll {
                    Poll::Granted => {
                        self.state.stage = S::Granted;
                        Action::ReadToken
                    }
                    Poll::Pending => self.wait(at),
                    Poll::SlowDown { interval_ms } => {
                        self.state.interval_ms = interval_ms;
                        self.wait(at)
                    }
                    Poll::End(failure) => self.end(failure),
                }
            }
            E::PollUnanswered { at, held } if stage == S::Polling => {
                if !self.interrupted(at, held) {
                    return self.end(D::network());
                }
                self.phase(DevicePhase::Paused);
                self.wait(at)
            }
            E::PollUnreached { at } if stage == S::Polling => {
                let since = *self
                    .state
                    .unreached_since_ms
                    .get_or_insert(self.state.started_ms);
                if self.interrupted(at, false) {
                    self.phase(DevicePhase::Paused);
                } else if at.now_ms.saturating_sub(since) >= UNREACHED_MS {
                    return self.end(D::network());
                }
                self.wait(at)
            }
            E::Token { at, acceptance } if stage == S::Granted => {
                let Some(acceptance) = acceptance else {
                    return self.end(D::invalid());
                };
                self.state.token_deadline_ms = acceptance.token_deadline_ms;
                self.state.acceptance_deadline_ms = acceptance.acceptance_deadline_ms;
                self.validate(at)
            }
            E::Validation { at, checked } if stage == S::Validating => {
                if at.now_ms >= self.state.acceptance_deadline_ms {
                    return self.expired();
                }
                let provider_deadline_ms = match checked {
                    Checked::Ended(failure) => return self.end(failure),
                    Checked::Expired => return self.expired(),
                    Checked::Current {
                        provider_deadline_ms,
                    } => provider_deadline_ms,
                };
                // A check that straddled a pause is repeated in the
                // foreground.
                if !at.foreground || at.pauses != self.state.started_pauses {
                    return self.validate(at);
                }
                self.phase(DevicePhase::Succeeded);
                self.state.stage = S::Ended;
                Action::Approved {
                    validated_at_ms: self.state.started_ms,
                    provider_deadline_ms,
                }
            }
            E::ValidationUnanswered { at, held } if stage == S::Validating => {
                if self.interrupted(at, held) {
                    self.validate(at)
                } else {
                    self.end(D::network())
                }
            }
            E::Failed { failure } if !matches!(stage, S::Idle | S::Ended) => self.end(failure),
            E::Cancel if !matches!(stage, S::Idle | S::Ended) => {
                self.phase(DevicePhase::Cancelled);
                self.state.stage = S::Ended;
                Action::Ended { failure: None }
            }
            _ => Action::None,
        }
    }
}

/// The wait before a poll at `now_ms`: the interval, but never past the
/// challenge's deadline. `None`: the challenge expired.
pub(super) fn wait_ms(deadline_ms: i64, now_ms: i64, interval_ms: i64) -> Option<i64> {
    let remaining = deadline_ms.wrapping_sub(now_ms);
    (remaining > 0).then(|| interval_ms.min(remaining))
}

/// A granted token's deadlines from the poll that received it at
/// `poll_started_ms`: its stated lifetime (`None`: none stated), and the
/// acceptance budget or the token's expiry if sooner. `None` when a deadline
/// is past the range.
pub(super) fn acceptance(
    poll_started_ms: i64,
    token_lifetime_ms: Option<i64>,
    budget_ms: i64,
) -> Option<Acceptance> {
    let token_deadline_ms = match token_lifetime_ms {
        Some(lifetime) => Some(poll_started_ms.checked_add(lifetime)?),
        None => None,
    };
    let budget = poll_started_ms.checked_add(budget_ms)?;
    Some(Acceptance {
        token_deadline_ms,
        acceptance_deadline_ms: token_deadline_ms.unwrap_or(i64::MAX).min(budget),
    })
}
