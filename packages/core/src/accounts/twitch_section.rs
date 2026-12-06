//! The Twitch account section (#1244): which status line it shows for the
//! saved account, whether the account's failure follows it, and the sign-in
//! progress line. Android's `TwitchCatalogConnectionController` and
//! `TwitchCatalogConnectionScreen` are the spec; the texts are in
//! `text::accounts`.

use crate::export;

use super::TwitchSignInFailure;

/// The saved Twitch account as the section reads it (Android's
/// `TwitchCatalogSessionState`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchAccountState {
    Missing,
    /// Saved, and not validated since the app (or its screen) started.
    Unverified,
    /// Validated in this foreground session.
    Connected,
    /// The app is in the background; account requests are paused.
    Paused,
    /// Twitch could not be reached, or answered unusably; the grant is kept.
    TemporaryFailure,
    /// Twitch refused or expired the grant, or it belongs to another client,
    /// user or scope.
    ReconnectRequired,
    StorageFailure,
    /// Another connection replaced this one's grant.
    Superseded,
}

/// The section's status line.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchAccountStatus {
    /// Before the saved account was first read.
    Reading,
    /// The provider instance's saved route cannot carry Twitch here.
    RouteUnavailable,
    Missing,
    Connected,
    NeedsValidation,
    TemporaryFailure,
    StorageFailure,
    NeedsReconnection,
    /// Forget could not clear the saved account.
    NotCleared,
    /// Forget could not clear it, and this screen keeps return blocked until
    /// a local Forget succeeds.
    NotClearedLocally,
    /// The saved provider instance or route changed under an accepted
    /// connection.
    Blocked,
    /// The selected provider instance no longer exists.
    InstanceUnavailable,
    /// The account section could not be opened for the saved instance and
    /// route.
    OpenFailed,
}

/// The status line for the saved account: the route's unavailability first,
/// then the account's state (Android's `summary`).
#[export]
pub fn twitch_account_status(route_usable: bool, state: TwitchAccountState) -> TwitchAccountStatus {
    use TwitchAccountState as A;
    use TwitchAccountStatus as S;
    if !route_usable {
        return S::RouteUnavailable;
    }
    match state {
        A::Missing => S::Missing,
        A::Connected => S::Connected,
        A::Unverified | A::Paused => S::NeedsValidation,
        A::TemporaryFailure => S::TemporaryFailure,
        A::StorageFailure => S::StorageFailure,
        A::ReconnectRequired | A::Superseded => S::NeedsReconnection,
    }
}

/// Whether the account's authorization failure (`twitch_auth_failure_text`)
/// follows the status line: only for a temporary failure or one that needs
/// reconnecting.
#[export]
pub fn twitch_account_shows_failure(state: TwitchAccountState) -> bool {
    matches!(
        state,
        TwitchAccountState::TemporaryFailure | TwitchAccountState::ReconnectRequired
    )
}

/// The sign-in's progress line, below the actions and the activation
/// (Android's `DeviceAuthPhase` line). It stays after the sign-in ends,
/// until the next Connect.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchSignInProgress {
    Ready,
    Requesting,
    Waiting,
    /// Polling waits while the app is away.
    Paused,
    Validating,
    Succeeded,
    /// The user cancelled a Connect or a validation.
    Cancelled,
    /// The chosen browser could not open the activation page.
    BrowserUnavailable,
    Failed {
        failure: TwitchSignInFailure,
    },
}

/// A line below the progress: what an action that ended without a sign-in
/// failure or Forget notice means.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchAccountNotice {
    /// A Connect that ended cancelled.
    ConnectionCancelled,
    /// A Connect that ended without a failure the core names.
    NotAccepted,
    /// The account could not be read or checked before an action.
    ActionFailed,
    /// A background check of the saved account failed.
    CheckFailed,
    /// The saved provider instance or route changed or could not be read.
    OwnerChanged,
}
