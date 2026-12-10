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
