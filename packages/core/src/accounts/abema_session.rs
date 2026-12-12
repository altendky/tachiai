//! A saved ABEMA account's connection status, as Android's
//! `AbemaAccountSession` keeps it: the status with nothing in flight, the
//! wall-clock rule that keeps a validated grant usable (expiry and clock
//! rollback), and what a failed action leaves. The account screens on every
//! platform show these statuses (`abema_account_status_text`).
//!
//! Hosts keep the saved grant, its store revision and the session's
//! generation; only public times enter here. Wall-clock values are epoch
//! milliseconds.

use crate::export;

/// A saved ABEMA account's connection status.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountStatus {
    Missing,
    /// Saved, and not validated since the app (or its screen) started.
    Unverified,
    /// The app is in the background; account requests are paused.
    Paused,
    /// Validated in this run and still usable.
    Connected,
    ReconnectRequired,
    NotVerified,
    Temporary,
    StorageFailed,
}

/// Why an account action failed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountFailure {
    Refused,
    NotVerified,
    Temporary,
    TimeLimitReached,
    Expired,
    Cancelled,
    CleanupFailed,
    StorageFailed,
}

/// An automatic renewal's limit, in the approval browser and in the
/// readiness memo ([`crate::abema_readiness_config`]).
pub(crate) const ABEMA_RENEWAL_MS: i64 = 90_000;

/// The time limits on a saved ABEMA account's work, as Android's account
/// code sets them (`AbemaAccountConnectionController`,
/// `AbemaAccountTransport`, `AbemaMyListHttpTransport`, the renewal browser
/// and its readiness). Running out fails the work as having reached its
/// time limit.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaAccountLimits {
    /// A sign-in, from opening ABEMA's page to saving the account.
    pub sign_in_ms: i64,
    /// An automatic renewal, from its start to saving the renewed grant.
    pub renewal_ms: i64,
    /// Checking a saved account, all its requests together.
    pub check_ms: i64,
    /// One account request (the profile or the email registration).
    pub request_ms: i64,
    /// One read of the account's My List.
    pub my_list_ms: i64,
    /// How often a caller waiting for a renewal in progress, or for the
    /// renewal retry loop's backoff, looks again.
    pub renewal_poll_ms: i64,
    /// The longest a section showing a connected account waits before it
    /// reads the status again ([`abema_account_expiry_wait_ms`]); a device
    /// asleep may stop a longer wait's clock.
    pub expiry_recheck_ms: i64,
}

/// The time limits on a saved ABEMA account's work: 10 min to sign in,
/// 90 s to renew, 30 s to check, 15 s for one request and 30 s for one My
/// List read; a waiting renewal looks again every 500 ms, and a connected
/// account's section reads its status again at least every 5 min.
#[export]
pub fn abema_account_limits() -> AbemaAccountLimits {
    AbemaAccountLimits {
        sign_in_ms: 600_000,
        renewal_ms: ABEMA_RENEWAL_MS,
        check_ms: 30_000,
        request_ms: 15_000,
        my_list_ms: 30_000,
        renewal_poll_ms: 500,
        expiry_recheck_ms: 5 * 60_000,
    }
}

/// The status with nothing validated: paused in the background, else
/// missing without a saved account, else unverified (Android's `load`,
/// `setForeground` and `invalidateValidation`).
#[export]
pub fn abema_account_base_status(foreground: bool, saved: bool) -> AbemaAccountStatus {
    if !foreground {
        AbemaAccountStatus::Paused
    } else if saved {
        AbemaAccountStatus::Unverified
    } else {
        AbemaAccountStatus::Missing
    }
}

/// What the account section does when its screen comes to the foreground
/// (opened, or resumed after the app was in the background; #1245).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountForegroundAction {
    /// Verify the grant a sign-in captured before the screen returned.
    FinishSignIn,
    /// Check the saved account again (Reading…, then its status).
    Check,
    /// Leave the account as it is.
    Nothing,
}

/// On opening or resuming the account section (Android's `load` and
/// `setForeground(true)`): a sign-in whose browser returned with a grant is
/// finished; otherwise, unless a sign-in or renewal is in progress or Forget
/// runs, the saved account is checked again, since leaving the foreground
/// dropped its validation.
#[export]
pub fn abema_account_foreground_action(
    returned_grant: bool,
    sign_in: bool,
    forgetting: bool,
) -> AbemaAccountForegroundAction {
    if returned_grant {
        AbemaAccountForegroundAction::FinishSignIn
    } else if sign_in || forgetting {
        AbemaAccountForegroundAction::Nothing
    } else {
        AbemaAccountForegroundAction::Check
    }
}

/// Whether the account section is in the foreground (#1249): its app is
/// shown and no ABEMA sign-in page covers it. Android's sign-in browser takes
/// the app to the background; desktop's separate sign-in window does the same
/// for its accounts, and a hidden or minimized window or tab is the
/// background too.
#[export]
pub fn abema_account_in_foreground(app_shown: bool, sign_in_shown: bool) -> bool {
    app_shown && !sign_in_shown
}

/// What a sign-in does when ABEMA's sign-in page returns to Tachiai (#1249).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSignInReturn {
    /// Verify the captured grant once the section is in the foreground.
    Verify,
    /// End the sign-in at once, leaving the status as it was.
    End,
    /// An automatic renewal ends unverified; the user must sign in.
    RenewalNotVerified,
}

/// On the sign-in page's return: a captured grant is verified at the next
/// foreground; without one, a sign-in the user started ends at once with its
/// status unchanged (no wait for a late grant), and an automatic renewal
/// ends unverified.
#[export]
pub fn abema_sign_in_return(grant_captured: bool, automatic_renewal: bool) -> AbemaSignInReturn {
    if grant_captured {
        AbemaSignInReturn::Verify
    } else if automatic_renewal {
        AbemaSignInReturn::RenewalNotVerified
    } else {
        AbemaSignInReturn::End
    }
}

/// Whether the account section offers **Finish connection** for a sign-in
/// (#1249; Android's `canContinue`): it holds a captured grant that is not
/// being verified (its page did not return with it, leaving the foreground
/// interrupted its verification, or its automatic finish did not start), the
/// section is in the foreground, and the sign-in's deadline has not passed.
#[export]
pub fn abema_sign_in_offers_finish(
    grant_captured: bool,
    busy: bool,
    foreground: bool,
    before_deadline: bool,
) -> bool {
    grant_captured && !busy && foreground && before_deadline
}

/// What an account section is doing when an action is asked for (Android's
/// `AbemaAccountConnectionController`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaAccountActivity {
    /// The section has closed.
    pub closed: bool,
    pub foreground: bool,
    /// An action is running.
    pub busy: bool,
    /// Forget is running.
    pub forgetting: bool,
    /// A device-link approval is prepared or waiting.
    pub device_link: bool,
    /// An email sign-in is waiting for ABEMA's page.
    pub sign_in: bool,
    /// The waiting sign-in renews the saved account automatically.
    pub sign_in_renewal: bool,
    /// An automatic renewal holds the section.
    pub renewal: bool,
}

/// An action the account section is asked to start.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountAction {
    /// Read and check the saved account as the section opens (Reading…).
    Load,
    /// Check connection (Checking…).
    Check,
    /// Connect by email, or Sign in again.
    SignIn,
    /// Verify the grant a waiting sign-in captured (Finish connection); the
    /// host has found the grant.
    FinishSignIn,
    /// An automatic renewal through the sign-in page.
    AutomaticRenewal,
    /// A step of the device-link approval.
    DeviceLink,
}

/// What a new sign-in does to the one already waiting: it ends (the host
/// unregisters its nonce and drops any grant it captured), and an automatic
/// renewal joined to it is cancelled.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSignInReplacement {
    pub end_waiting: bool,
    pub cancel_renewal: bool,
}

/// Whether an action starts, and what it replaces.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountStart {
    /// Nothing starts; nothing changes.
    Refused,
    /// The action starts and the section is busy.
    Start { replacement: AbemaSignInReplacement },
}

/// Whether the saved account may be read or checked, or renewed through the
/// sign-in page (Android's `maintenanceAllowed`): no device link, sign-in or
/// automatic renewal is in progress and Forget is not running.
#[export]
pub fn abema_account_maintenance_allowed(activity: AbemaAccountActivity) -> bool {
    !activity.device_link && !activity.sign_in && !activity.renewal && !activity.forgetting
}

/// A new sign-in replaces the waiting one (Android's `beginEmail`).
#[export]
pub fn abema_sign_in_replacement(waiting: bool, waiting_renewal: bool) -> AbemaSignInReplacement {
    AbemaSignInReplacement {
        end_waiting: waiting,
        cancel_renewal: waiting && waiting_renewal,
    }
}

/// Whether an account action starts (Android's `runAction` and its
/// callers). Nothing starts once the section has closed, in the
/// background, while another action runs or while Forget runs. Reading,
/// checking and an automatic renewal also wait for any sign-in or renewal
/// in progress. A new sign-in starts while another waits, and replaces it;
/// Finish connection verifies the waiting sign-in's grant.
#[export]
pub fn abema_account_action_start(
    activity: AbemaAccountActivity,
    action: AbemaAccountAction,
) -> AbemaAccountStart {
    use AbemaAccountAction as A;
    let refused = match action {
        A::Load | A::Check | A::AutomaticRenewal => !abema_account_maintenance_allowed(activity),
        A::SignIn | A::FinishSignIn | A::DeviceLink => false,
    };
    if refused || activity.closed || !activity.foreground || activity.busy || activity.forgetting {
        return AbemaAccountStart::Refused;
    }
    AbemaAccountStart::Start {
        replacement: if action == A::SignIn {
            abema_sign_in_replacement(activity.sign_in, activity.sign_in_renewal)
        } else {
            abema_sign_in_replacement(false, false)
        },
    }
}

/// What the section shows when an action ends (Android's `runAction`): one
/// still busy stops and shows Idle; one that already stopped being busy
/// (a sign-in handed to ABEMA's page shows Waiting for approval) keeps the
/// progress it last showed.
#[export]
pub fn abema_account_action_end(
    still_busy: bool,
    shown: AbemaAccountProgress,
) -> AbemaAccountProgress {
    if still_busy {
        AbemaAccountProgress::Idle
    } else {
        shown
    }
}

/// How long a section showing a connected account waits before reading its
/// status again, so it shows "Reconnect needed" when the grant expires
/// (#1245): until the expiry, at most `maximum_wait_ms` (but at least a
/// millisecond) at a time, so a longer wait is split; `None` once it has
/// expired.
#[export]
pub fn abema_account_expiry_wait_ms(
    expires_wall_ms: i64,
    now_wall_ms: i64,
    maximum_wait_ms: i64,
) -> Option<i64> {
    let remaining = expires_wall_ms.saturating_sub(now_wall_ms);
    (remaining > 0).then(|| remaining.min(maximum_wait_ms.max(1)))
}

/// The status when the account section could not open the saved account
/// (#1244): an invalid provider instance cannot be verified; otherwise its
/// storage could not be read (Android's `AbemaAccountSettingsOwner.load`).
#[export]
pub fn abema_account_unopened_status(instance_valid: bool) -> AbemaAccountStatus {
    if instance_valid {
        AbemaAccountStatus::StorageFailed
    } else {
        AbemaAccountStatus::NotVerified
    }
}

/// Whether a saved grant may be used at `now_wall_ms`: not before it was
/// accepted, not before the latest time this session validated or accepted
/// a grant (`last_wall_ms`; an earlier time means the clock was rolled
/// back), and before it expires.
#[export]
pub fn abema_account_wall_usable(
    accepted_wall_ms: i64,
    expires_wall_ms: i64,
    last_wall_ms: i64,
    now_wall_ms: i64,
) -> bool {
    now_wall_ms >= accepted_wall_ms.max(last_wall_ms) && now_wall_ms < expires_wall_ms
}

/// A status as read: a connected account whose grant is no longer usable
/// ([`abema_account_wall_usable`], or its stored revision is gone) needs
/// reconnection; any other status stays (Android's `status()`).
#[export]
pub fn abema_account_observed_status(
    status: AbemaAccountStatus,
    usable: bool,
) -> AbemaAccountStatus {
    if status == AbemaAccountStatus::Connected && !usable {
        AbemaAccountStatus::ReconnectRequired
    } else {
        status
    }
}

/// The status a failed action leaves when no validated grant remains usable
/// (one that does is kept): an expired grant needs reconnection, a storage
/// failure stays one, a refused or unverified answer is not verified, and
/// anything else is temporary.
#[export]
pub fn abema_account_failure_status(failure: AbemaAccountFailure) -> AbemaAccountStatus {
    use AbemaAccountFailure as F;
    match failure {
        F::Expired => AbemaAccountStatus::ReconnectRequired,
        F::StorageFailed => AbemaAccountStatus::StorageFailed,
        F::NotVerified | F::Refused => AbemaAccountStatus::NotVerified,
        F::Temporary | F::TimeLimitReached | F::Cancelled | F::CleanupFailed => {
            AbemaAccountStatus::Temporary
        }
    }
}

/// What an account action is doing, as the account screens show it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountProgress {
    Idle,
    Reading,
    Preparing,
    Checking,
    /// A check found the saved grant expired and waits for its renewal.
    Renewing,
    ApprovalReady,
    WaitingApproval,
    Polling,
    Forgetting,
    EnforcementProven,
    EnforcementNotProven,
}

/// The account's one-line status beside its actions.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountCompact {
    Unavailable,
    Reading,
    OpeningSignIn,
    Checking,
    Renewing,
    Forgetting,
    SignInInProgress,
    Working,
    Status { status: AbemaAccountStatus },
}

/// The one-line status: unavailable until the section is ready (except while
/// reading), then what is in progress, then busy, then the status.
#[export]
pub fn abema_account_compact(
    status: AbemaAccountStatus,
    progress: AbemaAccountProgress,
    busy: bool,
    ready: bool,
) -> AbemaAccountCompact {
    use AbemaAccountCompact as C;
    use AbemaAccountProgress as P;
    match progress {
        _ if !ready && progress != P::Reading => C::Unavailable,
        P::Reading => C::Reading,
        P::Preparing => C::OpeningSignIn,
        P::Checking | P::Polling => C::Checking,
        P::Renewing => C::Renewing,
        P::Forgetting => C::Forgetting,
        P::WaitingApproval | P::ApprovalReady => C::SignInInProgress,
        _ if busy => C::Working,
        _ => C::Status { status },
    }
}

/// How long a sign-in has been pending before the account's main button
/// becomes its Cancel.
const PENDING_REVEAL_MS: i64 = 500;

/// The account section's controls (Android's `AbemaAccountConnectionScreen`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaAccountControls {
    /// The main button is the pending sign-in's Cancel, with a progress
    /// indicator beside the status.
    pub show_cancel: bool,
    /// The main button's label: Cancel, Open account or Connect by email.
    pub main_line: crate::SettingsLine,
    pub main_enabled: bool,
    /// The actions menu itself.
    pub menu_enabled: bool,
    /// Sign in again and Check connection.
    pub actions_enabled: bool,
    /// Forget account… and its confirmation.
    pub forget_enabled: bool,
    /// While a pending sign-in's Cancel is not shown yet, how much longer
    /// until it is: the host asks again after this long.
    pub pending_reveal_ms: Option<i64>,
}

/// The account section's controls. `ready`: the section has its account
/// (and route); `enabled`: the screen accepts input. `pending`: a sign-in
/// this section started is in progress while the section is in the
/// foreground (Android's `connectionFlow && foreground`), for
/// `pending_elapsed_ms` so far (0 when not pending). After half a second
/// pending, the main button becomes Cancel; until then, and otherwise, it
/// opens the account when connected and connects by email when not. Sign
/// in again, Check connection and connecting need the section idle (not
/// reading, busy or pending); Forget needs only that it is not forgetting.
#[export]
pub fn abema_account_controls(
    status: AbemaAccountStatus,
    progress: AbemaAccountProgress,
    busy: bool,
    ready: bool,
    enabled: bool,
    pending: bool,
    pending_elapsed_ms: i64,
) -> AbemaAccountControls {
    use crate::SettingsLine as L;
    let show_cancel = pending && pending_elapsed_ms >= PENDING_REVEAL_MS;
    let open = enabled && ready;
    let idle = open && progress != AbemaAccountProgress::Reading && !busy && !pending;
    let not_forgetting = open && progress != AbemaAccountProgress::Forgetting;
    AbemaAccountControls {
        show_cancel,
        main_line: if show_cancel {
            L::Cancel
        } else if status == AbemaAccountStatus::Connected {
            L::OpenAccount
        } else {
            L::ConnectByEmail
        },
        main_enabled: if show_cancel { not_forgetting } else { idle },
        menu_enabled: open,
        actions_enabled: idle,
        forget_enabled: not_forgetting,
        pending_reveal_ms: (pending && !show_cancel)
            .then(|| PENDING_REVEAL_MS - pending_elapsed_ms.max(0)),
    }
}

/// A saved grant's public times (epoch milliseconds).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaAccountGrantTimes {
    pub accepted_wall_ms: i64,
    pub expires_wall_ms: i64,
}

/// A saved ABEMA account's session (Android's `AbemaAccountSession`, #1374):
/// its status, whether the loaded grant was validated or accepted in this run
/// (never saved), and the latest wall time a grant was found usable or
/// accepted at, so a clock rolled back before it is refused. Start from
/// [`abema_account_session_start`].
///
/// Hosts keep the grant itself, its store revision and the session's
/// generation (which work is stale), and send each grant's public times and
/// what their own checks found.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaAccountSessionState {
    pub status: AbemaAccountStatus,
    pub validated: bool,
    pub last_wall_ms: i64,
}

/// One input to a session.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountSessionEvent {
    /// Reading the saved account begins: any validation is dropped.
    Loading,
    /// Validation is dropped and the status becomes the base status
    /// ([`abema_account_base_status`]): the saved account was read (`saved`:
    /// one was found), the section left or returned to the foreground, or a
    /// check of the saved account begins.
    Unvalidated { saved: bool, foreground: bool },
    /// The saved account could not be read, saved or forgotten.
    StorageFailed,
    /// The loaded grant's stored revision is gone (replaced, rolled back or
    /// forgotten by another owner): it needs reconnection.
    RevisionLost,
    /// The status is read (Android's `status()`): a connected account whose
    /// grant is no longer usable at `now_wall_ms`
    /// ([`abema_account_wall_usable`]), or whose stored revision is gone,
    /// needs reconnection. `grant`: the loaded grant, if any.
    Observed {
        grant: Option<AbemaAccountGrantTimes>,
        now_wall_ms: i64,
        revision_usable: bool,
    },
    /// The loaded grant is to be used at `now_wall_ms` (a check, a lease or
    /// an acceptance). `admitted`: the host's own checks passed (Android: its
    /// route owner is current and the bearer still decodes to the saved
    /// expiry). Usable, it raises the latest usable time; otherwise the
    /// account needs reconnection.
    Used {
        grant: AbemaAccountGrantTimes,
        now_wall_ms: i64,
        admitted: bool,
    },
    /// The loaded grant passed the account checks: connected.
    Validated,
    /// A new grant replaces the loaded one (a sign-in). It is accepted, and
    /// connected, when `admitted` (Android: in the foreground and its stored
    /// revision current) and usable at `now_wall_ms`; otherwise nothing
    /// changes.
    Replaced {
        grant: AbemaAccountGrantTimes,
        now_wall_ms: i64,
        admitted: bool,
    },
    /// A saved grant is adopted as `validated` or not: Android's prior grant
    /// restored after a refused replacement, desktop's sign-in saved while
    /// its verification was interrupted. Accepted when `admitted` and usable
    /// at `now_wall_ms`: connected if validated, else unverified; otherwise
    /// nothing changes.
    Adopted {
        grant: AbemaAccountGrantTimes,
        now_wall_ms: i64,
        validated: bool,
        admitted: bool,
    },
    /// Forget removed the saved account.
    Forgotten,
    /// An action failed. A validated `grant` still `admitted` and usable at
    /// `now_wall_ms` keeps its status (a refused new connection leaves the
    /// prior usable grant intact); otherwise its validation is dropped and
    /// the failure sets the status ([`abema_account_failure_status`]). With
    /// `grant` `None` (the host found none to keep), only the status changes.
    Failed {
        failure: AbemaAccountFailure,
        grant: Option<AbemaAccountGrantTimes>,
        now_wall_ms: i64,
        admitted: bool,
    },
}

/// The result of one [`AbemaAccountSessionEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaAccountSessionStep {
    pub state: AbemaAccountSessionState,
    /// `Used`: the grant may be used. `Replaced` and `Adopted`: the grant was
    /// accepted. `Failed`: the status was kept. Otherwise false.
    pub usable: bool,
}

/// A session before the saved account is read: missing, not validated.
#[export]
pub fn abema_account_session_start() -> AbemaAccountSessionState {
    AbemaAccountSessionState {
        status: AbemaAccountStatus::Missing,
        validated: false,
        last_wall_ms: 0,
    }
}

/// Applies one event to a session.
#[export]
pub fn abema_account_session_step(
    state: AbemaAccountSessionState,
    event: AbemaAccountSessionEvent,
) -> AbemaAccountSessionStep {
    use AbemaAccountSessionEvent as E;
    let mut next = state;
    let usable_at = |grant: AbemaAccountGrantTimes, now_wall_ms: i64| {
        abema_account_wall_usable(
            grant.accepted_wall_ms,
            grant.expires_wall_ms,
            state.last_wall_ms,
            now_wall_ms,
        )
    };
    fn reconnect(next: &mut AbemaAccountSessionState) {
        next.validated = false;
        next.status = AbemaAccountStatus::ReconnectRequired;
    }
    let usable = match event {
        E::Loading => {
            next.validated = false;
            false
        }
        E::Unvalidated { saved, foreground } => {
            next.validated = false;
            next.status = abema_account_base_status(foreground, saved);
            false
        }
        E::StorageFailed => {
            next.status = AbemaAccountStatus::StorageFailed;
            false
        }
        E::RevisionLost => {
            reconnect(&mut next);
            false
        }
        E::Observed {
            grant,
            now_wall_ms,
            revision_usable,
        } => {
            if let Some(grant) = grant.filter(|_| state.status == AbemaAccountStatus::Connected) {
                let usable = revision_usable && usable_at(grant, now_wall_ms);
                if abema_account_observed_status(state.status, usable) != state.status {
                    reconnect(&mut next);
                }
            }
            false
        }
        E::Used {
            grant,
            now_wall_ms,
            admitted,
        } => {
            let usable = admitted && usable_at(grant, now_wall_ms);
            if usable {
                next.last_wall_ms = now_wall_ms;
            } else {
                reconnect(&mut next);
            }
            usable
        }
        E::Validated => {
            next.validated = true;
            next.status = AbemaAccountStatus::Connected;
            false
        }
        E::Replaced {
            grant,
            now_wall_ms,
            admitted,
        } => {
            let accepted = admitted && usable_at(grant, now_wall_ms);
            if accepted {
                next.validated = true;
                next.last_wall_ms = now_wall_ms;
                next.status = AbemaAccountStatus::Connected;
            }
            accepted
        }
        E::Adopted {
            grant,
            now_wall_ms,
            validated,
            admitted,
        } => {
            let accepted = admitted && usable_at(grant, now_wall_ms);
            if accepted {
                next.validated = validated;
                next.last_wall_ms = now_wall_ms;
                next.status = if validated {
                    AbemaAccountStatus::Connected
                } else {
                    AbemaAccountStatus::Unverified
                };
            }
            accepted
        }
        E::Forgotten => {
            next.validated = false;
            next.status = AbemaAccountStatus::Missing;
            false
        }
        E::Failed {
            failure,
            grant,
            now_wall_ms,
            admitted,
        } => {
            let kept = grant
                .is_some_and(|grant| state.validated && admitted && usable_at(grant, now_wall_ms));
            if kept {
                next.last_wall_ms = now_wall_ms;
            } else {
                if grant.is_some() {
                    next.validated = false;
                }
                next.status = abema_account_failure_status(failure);
            }
            kept
        }
    };
    AbemaAccountSessionStep {
        state: next,
        usable,
    }
}
