//! An ABEMA device sign-in (#1989): the TV's QR code and code, approved in
//! ABEMA's phone app, as ABEMA's web client signs in. It runs on the shared
//! device sign-in (`device_sign_in.rs`) that Twitch's uses: when to ask for
//! the device code, when to poll, and when to check the new account.
//!
//! The host makes the requests and reads their answers with the provider
//! functions (`abema_device_challenge_expires_in`,
//! `abema_device_token_refusal`, `reveal_abema_device_token_value`,
//! `abema_bearer_expiry_ms`, then the account's profile and email checks):
//! the device code, user code and tokens stay with it. Times are the host's
//! monotonic milliseconds.
//!
//! Polls are answered 400 `AUTHORIZATION_PENDING` (abema-metadata-runtime.md)
//! until an approval, which three runs on 2026-12-26 answered 200 with the
//! grant (#1989). The other codes' meanings are read from ABEMA's code list
//! and have not been seen.

use crate::export;
use crate::{
    AbemaAccountProgress, AbemaDeviceTokenRefusal, AbemaOneTimeSignInFailure, SettingsLine,
};

use super::abema_session::AbemaAccountFailure;
use super::device_sign_in::{
    self, Action, Checked, DevicePhase, DeviceProvider, Event, Moment, Poll, Stage, State, Step,
};

/// The poll interval: ABEMA's challenge states none, so RFC 8628's default.
const INTERVAL_MS: i64 = 5_000;
/// `RESOURCE_EXHAUSTED` lengthens the poll interval by this, as RFC 8628's
/// `slow_down` does.
const SLOW_DOWN_MS: i64 = 5_000;
/// How long after the granting poll's start the new account must be checked.
const ACCEPTANCE_MS: i64 = 30_000;

/// What a device poll answer means.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDevicePoll {
    /// 200: a token answer (`reveal_abema_device_token_value`). The device
    /// code is spent and never polled again.
    Granted,
    /// 400 `AUTHORIZATION_PENDING`: keep polling at the interval.
    Pending,
    /// `RESOURCE_EXHAUSTED`: keep polling at a longer interval.
    SlowDown,
    /// `DEVICE_AUTHORIZATION_EXPIRED`, `EXPIRED` or `SYNC_CODE_FLOW_EXPIRED`.
    Expired,
    /// 429 or 5xx without one of the codes above: no usable answer, so the
    /// poll is repeated as one that did not reach ABEMA is.
    Unanswered,
    /// Another status or code, or a body that is not ABEMA's flat refusal.
    Rejected,
}

/// Classify a device poll answer by its status and, for a refusal, what
/// `abema_device_token_refusal` read from its body (`None` when not read).
/// A refusal's code counts only for a 4xx in ABEMA's flat shape with a
/// listed `code`, and pending only with status 400, as seen. Otherwise a 429
/// or 5xx is unanswered and anything else rejected.
#[export]
pub fn abema_device_poll(status: i32, refusal: Option<AbemaDeviceTokenRefusal>) -> AbemaDevicePoll {
    if status == 200 {
        return AbemaDevicePoll::Granted;
    }
    let retryable = matches!(status, 429 | 500..=599);
    let refusal = refusal.filter(|refusal| refusal.schema.starts_with("FLAT_"));
    let code = match &refusal {
        Some(refusal) if (400..=499).contains(&status) => refusal.code.as_str(),
        _ => "",
    };
    match code {
        "AUTHORIZATION_PENDING" if status == 400 => AbemaDevicePoll::Pending,
        "RESOURCE_EXHAUSTED" => AbemaDevicePoll::SlowDown,
        "DEVICE_AUTHORIZATION_EXPIRED" | "EXPIRED" | "SYNC_CODE_FLOW_EXPIRED" => {
            AbemaDevicePoll::Expired
        }
        _ if retryable => AbemaDevicePoll::Unanswered,
        _ => AbemaDevicePoll::Rejected,
    }
}

/// When a sign-in event happened, as the host sees it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaDeviceSignInMoment {
    pub now_ms: i64,
    /// The app is in the foreground.
    pub foreground: bool,
    /// How many times the app has left the foreground. A request that began
    /// at another count was interrupted by a pause.
    pub pauses: i64,
}

/// What a sign-in shows.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceSignInProgress {
    Requesting,
    /// The host shows the QR code and the code, and polls.
    Waiting,
    /// Polling waits while the app is away.
    Paused,
    /// The new account is checked.
    Validating,
    Succeeded,
    Cancelled,
    Failed {
        failure: AbemaAccountFailure,
    },
}

/// Where a sign-in is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceSignInStage {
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
    /// Waiting for the foreground before checking the new account.
    Accepting,
    /// The new account's check is in flight.
    Validating,
    Ended,
}

/// A sign-in. Start from `None`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaDeviceSignInState {
    pub stage: AbemaDeviceSignInStage,
    /// The progress line last published.
    pub progress: Option<AbemaDeviceSignInProgress>,
    /// When the device code was requested.
    pub requested_at_ms: i64,
    /// The challenge's lifetime, deadline and poll interval.
    pub expires_ms: i64,
    pub deadline_ms: i64,
    pub interval_ms: i64,
    /// When the next poll is due, once waiting.
    pub next_poll_ms: Option<i64>,
    /// When the poll or check in flight started, and the pause count then.
    pub started_ms: i64,
    pub started_pauses: i64,
    /// When the first of the polls that did not reach ABEMA, or that it
    /// answered 429 or 5xx, started, until one is answered or the app leaves
    /// the foreground.
    pub unreached_since_ms: Option<i64>,
    /// The new bearer's expiry, and the deadline for accepting it.
    pub token_deadline_ms: Option<i64>,
    pub acceptance_deadline_ms: i64,
}

impl Default for AbemaDeviceSignInState {
    fn default() -> Self {
        to_abema(State::default())
    }
}

/// One input to a sign-in.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaDeviceSignInEvent {
    /// Begin a sign-in. A sign-in in progress is not restarted.
    Start { at: AbemaDeviceSignInMoment },
    /// A wait the sign-in asked for ended, or the app returned to the
    /// foreground.
    Tick { at: AbemaDeviceSignInMoment },
    /// The device code request's answer: its status and, when it parsed,
    /// the challenge's lifetime in seconds
    /// (`abema_device_challenge_expires_in`).
    DeviceCode {
        at: AbemaDeviceSignInMoment,
        status: i32,
        expires_in: Option<i64>,
    },
    /// A poll's answer: its status and, for a refusal, what
    /// `abema_device_token_refusal` read from its body. One that
    /// `abema_device_poll` reads as unanswered (429 or 5xx) counts as
    /// `PollUnreached`.
    PollAnswer {
        at: AbemaDeviceSignInMoment,
        status: i32,
        refusal: Option<AbemaDeviceTokenRefusal>,
    },
    /// A poll got no answer. `held`: the host did not send it because the
    /// app had left the foreground.
    PollUnanswered {
        at: AbemaDeviceSignInMoment,
        held: bool,
    },
    /// A poll did not reach ABEMA, or its connection broke. Another poll
    /// follows at the interval, for 30 seconds from the start of the first
    /// such poll and not past the code's expiry.
    PollUnreached { at: AbemaDeviceSignInMoment },
    /// A granted token's answer parsed, with the bearer's remaining lifetime
    /// (its `abema_bearer_expiry_ms` less the wall time it was read at).
    Token {
        at: AbemaDeviceSignInMoment,
        lifetime_ms: i64,
    },
    /// The new account's profile and email checks ended: `None` when both
    /// passed, else `abema_account_check_failure` of the failed step.
    Validation {
        at: AbemaDeviceSignInMoment,
        failure: Option<AbemaAccountFailure>,
    },
    /// The check got no answer.
    ValidationUnanswered {
        at: AbemaDeviceSignInMoment,
        held: bool,
    },
    /// The host ended the sign-in: a request got no answer that ends it, or
    /// an answer did not parse.
    Failed { failure: AbemaAccountFailure },
    /// The user cancelled the sign-in.
    Cancel,
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceSignInAction {
    /// Nothing now: an answer is awaited, or the event did not apply.
    None,
    /// Wait for the app to return to the foreground, at most until
    /// `until_ms` (`None`: no limit), then send `Tick`.
    AwaitForeground { until_ms: Option<i64> },
    /// Ask for a device code, then send `DeviceCode`.
    RequestDeviceCode,
    /// Show the QR code and the code, then send `Tick`.
    ShowActivation,
    /// Wait until `until_ms`, then send `Tick`.
    Wait { until_ms: i64 },
    /// Poll, then send `PollAnswer`, `PollUnanswered` or `PollUnreached`.
    Poll,
    /// Read the granted token's answer, then send `Token` or `Failed`.
    ReadToken,
    /// Check the new account, then send `Validation`,
    /// `ValidationUnanswered` or `Failed`.
    Validate,
    /// The account is accepted: save it. `provider_deadline_ms`: when its
    /// bearer expires. `validated_at_ms`: when its accepted check started.
    Approved {
        validated_at_ms: i64,
        provider_deadline_ms: Option<i64>,
    },
    /// The sign-in ended without an account: its failure, or `None` when it
    /// was cancelled.
    Ended {
        failure: Option<AbemaAccountFailure>,
    },
}

/// The result of one [`AbemaDeviceSignInEvent`]: the progress lines
/// published, in order, and the host's next action.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaDeviceSignInOutcome {
    pub progress: Vec<AbemaDeviceSignInProgress>,
    pub action: AbemaDeviceSignInAction,
}

/// A sign-in after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaDeviceSignInApplied {
    pub state: AbemaDeviceSignInState,
    pub outcomes: Vec<AbemaDeviceSignInOutcome>,
}

impl DeviceProvider for AbemaDeviceSignInProgress {
    type Progress = Self;
    type Failure = AbemaAccountFailure;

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

    fn failed(failure: AbemaAccountFailure) -> Self {
        Self::Failed { failure }
    }

    /// The code ran out before approval, as the email sign-in's time limit
    /// does.
    fn expired() -> AbemaAccountFailure {
        AbemaAccountFailure::TimeLimitReached
    }

    fn network() -> AbemaAccountFailure {
        AbemaAccountFailure::Temporary
    }

    fn invalid() -> AbemaAccountFailure {
        AbemaAccountFailure::Refused
    }
}

const fn moment(at: AbemaDeviceSignInMoment) -> Moment {
    Moment {
        now_ms: at.now_ms,
        foreground: at.foreground,
        pauses: at.pauses,
    }
}

const fn stage(stage: AbemaDeviceSignInStage) -> Stage {
    use AbemaDeviceSignInStage as A;
    match stage {
        A::Idle => Stage::Idle,
        A::Starting => Stage::Starting,
        A::Requesting => Stage::Requesting,
        A::Activating => Stage::Activating,
        A::Waiting => Stage::Waiting,
        A::Polling => Stage::Polling,
        A::Granted => Stage::Granted,
        A::Accepting => Stage::Accepting,
        A::Validating => Stage::Validating,
        A::Ended => Stage::Ended,
    }
}

const fn abema_stage(stage: Stage) -> AbemaDeviceSignInStage {
    use AbemaDeviceSignInStage as A;
    match stage {
        Stage::Idle => A::Idle,
        Stage::Starting => A::Starting,
        Stage::Requesting => A::Requesting,
        Stage::Activating => A::Activating,
        Stage::Waiting => A::Waiting,
        Stage::Polling => A::Polling,
        Stage::Granted => A::Granted,
        Stage::Accepting => A::Accepting,
        Stage::Validating => A::Validating,
        Stage::Ended => A::Ended,
    }
}

fn from_abema(state: AbemaDeviceSignInState) -> State<AbemaDeviceSignInProgress> {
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

fn to_abema(state: State<AbemaDeviceSignInProgress>) -> AbemaDeviceSignInState {
    AbemaDeviceSignInState {
        stage: abema_stage(state.stage),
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

/// ABEMA's reading of an event, against the sign-in it applies to.
fn event(
    state: &State<AbemaDeviceSignInProgress>,
    event: AbemaDeviceSignInEvent,
) -> Event<AbemaAccountFailure> {
    use AbemaDeviceSignInEvent as E;
    match event {
        E::Start { at } => Event::Start { at: moment(at) },
        E::Tick { at } => Event::Tick { at: moment(at) },
        E::DeviceCode {
            at,
            status,
            expires_in,
        } => Event::DeviceCode {
            at: moment(at),
            refused: (status != 200).then_some(AbemaAccountFailure::Refused),
            // `abema_device_challenge_expires_in` bounds it to 1 to 3600.
            timing: expires_in
                .filter(|seconds| (1..=3600).contains(seconds))
                .map(|seconds| (seconds * 1000, INTERVAL_MS)),
        },
        E::PollAnswer {
            at,
            status,
            refusal,
        } => {
            let poll = match abema_device_poll(status, refusal) {
                AbemaDevicePoll::Granted => Poll::Granted,
                AbemaDevicePoll::Pending => Poll::Pending,
                AbemaDevicePoll::SlowDown => Poll::SlowDown {
                    interval_ms: state
                        .interval_ms
                        .saturating_add(SLOW_DOWN_MS)
                        .min(state.expires_ms),
                },
                AbemaDevicePoll::Expired => Poll::End(AbemaAccountFailure::TimeLimitReached),
                // Repeated at the interval for 30 seconds from the first
                // such poll, as one that did not reach ABEMA.
                AbemaDevicePoll::Unanswered => {
                    return Event::PollUnreached { at: moment(at) };
                }
                AbemaDevicePoll::Rejected => Poll::End(AbemaAccountFailure::Refused),
            };
            Event::PollAnswer {
                at: moment(at),
                poll,
            }
        }
        E::PollUnanswered { at, held } => Event::PollUnanswered {
            at: moment(at),
            held,
        },
        E::PollUnreached { at } => Event::PollUnreached { at: moment(at) },
        E::Token { at, lifetime_ms } => Event::Token {
            at: moment(at),
            acceptance: (lifetime_ms > 0)
                .then(|| {
                    device_sign_in::acceptance(state.started_ms, Some(lifetime_ms), ACCEPTANCE_MS)
                })
                .flatten(),
        },
        E::Validation { at, failure } => Event::Validation {
            at: moment(at),
            checked: match failure {
                Some(failure) => Checked::Ended(failure),
                None if state
                    .token_deadline_ms
                    .is_some_and(|deadline| at.now_ms >= deadline) =>
                {
                    Checked::Expired
                }
                None => Checked::Current {
                    provider_deadline_ms: state.token_deadline_ms,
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

fn action(action: Action<AbemaAccountFailure>) -> AbemaDeviceSignInAction {
    use AbemaDeviceSignInAction as A;
    match action {
        Action::None => A::None,
        Action::AwaitForeground { until_ms } => A::AwaitForeground { until_ms },
        Action::RequestDeviceCode => A::RequestDeviceCode,
        Action::ShowActivation => A::ShowActivation,
        Action::Wait { until_ms } => A::Wait { until_ms },
        Action::Poll => A::Poll,
        Action::ReadToken => A::ReadToken,
        Action::Validate => A::Validate,
        Action::Approved {
            validated_at_ms,
            provider_deadline_ms,
        } => A::Approved {
            validated_at_ms,
            provider_deadline_ms,
        },
        Action::Ended { failure } => A::Ended { failure },
    }
}

/// Applies events to a sign-in in order, with one outcome per event.
#[export]
pub fn abema_device_sign_in_apply(
    state: Option<AbemaDeviceSignInState>,
    events: Vec<AbemaDeviceSignInEvent>,
) -> AbemaDeviceSignInApplied {
    let mut state = from_abema(state.unwrap_or_default());
    let outcomes = events
        .into_iter()
        .map(|next| {
            let next = event(&state, next);
            let mut step = Step::<AbemaDeviceSignInProgress>::new(&mut state);
            let action = action(step.apply(next));
            AbemaDeviceSignInOutcome {
                progress: step.progress,
                action,
            }
        })
        .collect();
    AbemaDeviceSignInApplied {
        state: to_abema(state),
        outcomes,
    }
}

/// A way to sign in to ABEMA.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSignInMethod {
    /// A QR code and code shown on the TV, approved in ABEMA's phone app
    /// (`abema_device_sign_in_apply`).
    DeviceQr,
    /// The account's ID and a one-time password issued on a phone or
    /// computer signed in to it, typed on the TV (#2040;
    /// `abema_one_time_sign_in_check`).
    OneTimePassword,
    /// ABEMA's own sign-in page with the account's email.
    Email,
}

/// The ways to sign in to ABEMA a device offers, in the order shown (#1989):
/// TVs offer the QR code first, then the ID and one-time password (#2040), as
/// ABEMA's TV apps offer both, and ABEMA's email page after them; phones and
/// tablets offer ABEMA's email page. The email page needs a `web_view` to
/// open in: Apple TV has none, so it offers no email page (#2039). The ID and
/// one-time password needs a host that has it (`one_time_password`): Android
/// TV; Apple TV once its own follows (#2040).
#[export]
pub fn abema_sign_in_methods(
    television: bool,
    web_view: bool,
    one_time_password: bool,
) -> Vec<AbemaSignInMethod> {
    let mut methods = Vec::new();
    if television {
        methods.push(AbemaSignInMethod::DeviceQr);
        if one_time_password {
            methods.push(AbemaSignInMethod::OneTimePassword);
        }
    }
    if web_view {
        methods.push(AbemaSignInMethod::Email);
    }
    methods
}

/// What the account section's own progress shows for a TV sign-in's
/// (`abema_account_compact`, `abema_account_controls`): preparing while the
/// code is requested, waiting for approval while the QR code shows, and
/// checking while the new account is checked; idle once it has ended.
#[export]
pub fn abema_device_sign_in_account_progress(
    progress: AbemaDeviceSignInProgress,
) -> AbemaAccountProgress {
    use AbemaDeviceSignInProgress as P;
    match progress {
        P::Requesting => AbemaAccountProgress::Preparing,
        P::Waiting | P::Paused => AbemaAccountProgress::WaitingApproval,
        P::Validating => AbemaAccountProgress::Checking,
        P::Succeeded | P::Cancelled | P::Failed { .. } => AbemaAccountProgress::Idle,
    }
}

/// Whether a TV sign-in's QR code and code stay shown at its `progress`, as
/// Twitch's activation does (`twitch_sign_in_shows_activation`): while the
/// code is requested and shown, and while polling waits for the app; not
/// once the new account is checked or the sign-in has ended.
#[export]
pub fn abema_device_sign_in_shows_activation(progress: Option<AbemaDeviceSignInProgress>) -> bool {
    use AbemaDeviceSignInProgress as P;
    matches!(progress, Some(P::Requesting | P::Waiting | P::Paused))
}

/// One way to sign in, as the account section offers it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSignInChoice {
    pub method: AbemaSignInMethod,
    pub line: SettingsLine,
}

/// The account section's sign-in actions on a device (#1989).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSignInChoices {
    /// The main button is shown. Without a web view there is no Open
    /// account, which opens ABEMA's email page, and no main button while
    /// connected.
    pub main_shown: bool,
    /// The main button's line.
    pub main_line: SettingsLine,
    /// The sign-in the main button starts: `None` while it is a pending
    /// sign-in's Cancel or not shown. Open account opens ABEMA's email page.
    pub main_method: Option<AbemaSignInMethod>,
    /// The other ways to sign in, as buttons after the main one in this
    /// order, enabled as it is; none unless the main button signs in.
    pub more: Vec<AbemaSignInChoice>,
    /// The actions menu's Sign in again items, in this order.
    pub again: Vec<AbemaSignInChoice>,
}

/// The account section's sign-in actions, given the main button's line
/// from `abema_account_controls`, on a TV or not, with a web view for
/// ABEMA's email page or not, and with the ID and one-time password sign-in
/// or not ([`abema_sign_in_methods`]). While the main button connects, it
/// starts the first method, and the others follow it as buttons: a TV's main
/// button signs in with the QR code, and Sign in with ID and one-time
/// password and Connect by email follow. Cancel stays, and Open account where
/// the email page can open; without it, a connected account has no main
/// button. A device with the email page alone keeps Sign in again; otherwise
/// the menu signs in again with each method in order.
#[export]
pub fn abema_sign_in_choices(
    main_line: SettingsLine,
    television: bool,
    web_view: bool,
    one_time_password: bool,
) -> AbemaSignInChoices {
    use SettingsLine as L;
    let methods = abema_sign_in_methods(television, web_view, one_time_password);
    let connect = |method: AbemaSignInMethod| AbemaSignInChoice {
        method,
        line: match method {
            AbemaSignInMethod::DeviceQr => L::SignInWithQrCode,
            AbemaSignInMethod::OneTimePassword => L::SignInWithIdAndOneTimePassword,
            AbemaSignInMethod::Email => L::ConnectByEmail,
        },
    };
    let again = methods
        .iter()
        .map(|&method| AbemaSignInChoice {
            method,
            line: match method {
                AbemaSignInMethod::Email if methods.len() == 1 => L::SignInAgain,
                AbemaSignInMethod::DeviceQr => L::SignInAgainWithQrCode,
                AbemaSignInMethod::OneTimePassword => L::SignInAgainWithIdAndOneTimePassword,
                AbemaSignInMethod::Email => L::SignInAgainByEmail,
            },
        })
        .collect();
    // The main button: shown or not, with the method it starts.
    let (main_shown, main_line, main_method, more) = match main_line {
        L::ConnectByEmail => match methods.split_first() {
            Some((&first, rest)) => {
                let first = connect(first);
                let more = rest.iter().map(|&method| connect(method)).collect();
                (true, first.line, Some(first.method), more)
            }
            None => (false, main_line, None, Vec::new()),
        },
        L::Cancel => (true, main_line, None, Vec::new()),
        _ if web_view => (true, main_line, Some(AbemaSignInMethod::Email), Vec::new()),
        _ => (false, main_line, None, Vec::new()),
    };
    AbemaSignInChoices {
        main_shown,
        main_line,
        main_method,
        more,
        again,
    }
}

/// What a TV's ID and one-time password sign-in shows (#2040). It sends the
/// sign-in once, then checks the account as the QR sign-in does.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaOneTimeSignInProgress {
    /// A fresh guest is prepared and the sign-in sent.
    SigningIn,
    /// The new account is checked.
    Validating,
    Succeeded,
    Cancelled,
    Failed {
        failure: AbemaOneTimeSignInFailure,
    },
}

/// What the account section's own progress shows for an ID and one-time
/// password sign-in's: a sign-in in progress while it is sent, and checking
/// while the new account is checked; idle once it has ended.
#[export]
pub fn abema_one_time_sign_in_account_progress(
    progress: AbemaOneTimeSignInProgress,
) -> AbemaAccountProgress {
    use AbemaOneTimeSignInProgress as P;
    match progress {
        P::SigningIn => AbemaAccountProgress::WaitingApproval,
        P::Validating => AbemaAccountProgress::Checking,
        P::Succeeded | P::Cancelled | P::Failed { .. } => AbemaAccountProgress::Idle,
    }
}
