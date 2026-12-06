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
