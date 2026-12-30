//! The Twitch account section (#1244): which status line it shows for the
//! saved account, whether the account's failure follows it, and the sign-in
//! progress line. Android's `TwitchCatalogConnectionController` and
//! `TwitchCatalogConnectionScreen` are the spec; the texts are in
//! `text::accounts`.

use crate::export;

use super::{TwitchAuthFailure, TwitchSignInFailure};
use crate::TwitchPreparationStep;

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

/// The account section's operation in progress (Android's
/// `TwitchCatalogConnectionOperation`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchAccountOperation {
    /// Reading the saved account without a request.
    Read,
    /// A Connect or Reconnect: its device code, activation, polls and the new
    /// token's validation.
    Connect,
    /// Validating the saved account.
    Validate,
    Forget,
}

/// Which of the section's actions are enabled.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchAccountControls {
    /// Connect, or Reconnect when an account is saved.
    pub connect: bool,
    pub validate: bool,
    pub forget: bool,
    pub cancel: bool,
}

/// The section's enabled actions (Android's `TwitchCatalogConnectionScreen`):
/// Connect while `ready` and idle, Validate also only with a saved account,
/// Forget whenever `can_forget` unless Forget is running, and Cancel during a
/// Connect or a validation. `ready`: the route is usable, the app is in the
/// foreground and the saved account can be read and changed; `can_forget`:
/// an account is saved or the local record is uncertain. A host may also
/// disable every action while its own page is busy.
#[export]
pub fn twitch_account_controls(
    ready: bool,
    saved: bool,
    can_forget: bool,
    operation: Option<TwitchAccountOperation>,
) -> TwitchAccountControls {
    use TwitchAccountOperation as O;
    let idle = operation.is_none();
    TwitchAccountControls {
        connect: ready && idle,
        validate: ready && saved && idle,
        forget: can_forget && operation != Some(O::Forget),
        cancel: matches!(operation, Some(O::Connect | O::Validate)),
    }
}

/// Whether the page checks the saved account again after the user cancelled
/// its `operation` (#1618). A cancelled check stays cancelled: the page shows
/// the saved account, and checks it again when the user returns to the page or
/// chooses Validate.
#[export]
pub fn twitch_account_checks_after_cancel(operation: TwitchAccountOperation) -> bool {
    operation != TwitchAccountOperation::Validate
}

/// Whether a Connect's activation (its QR code, user code and Open action)
/// stays shown at the sign-in's `progress` (Android's
/// `TwitchCatalogConnectionController`): before any progress, while the
/// sign-in waits for approval, and when the browser could not open it; not
/// once the new token is being validated or the sign-in has ended.
#[export]
pub fn twitch_sign_in_shows_activation(progress: Option<TwitchSignInProgress>) -> bool {
    use TwitchSignInProgress as P;
    match progress {
        None => true,
        Some(P::Ready | P::Requesting | P::Waiting | P::Paused | P::BrowserUnavailable) => true,
        Some(P::Validating | P::Succeeded | P::Cancelled | P::Failed { .. }) => false,
    }
}

/// Whether the activation offers Open Twitch activation, which opens its link
/// in a browser on this device (Android's `TwitchCatalogConnectionScreen`):
/// phones and tablets do; a TV shows only the QR code and the code, which are
/// approved on another device.
#[export]
pub fn twitch_activation_offers_open(television: bool) -> bool {
    !television
}

/// A QR code's error correction level.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QrErrorCorrection {
    L,
    M,
    Q,
    H,
}

/// How the activation link is encoded as a QR code.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchActivationQr {
    /// The quiet zone around the code, in modules.
    pub margin: i64,
    pub error_correction: QrErrorCorrection,
}

/// The activation QR code's encoding (Android's `TwitchActivationQrCode`):
/// a four-module quiet zone and error correction M.
#[export]
pub fn twitch_activation_qr() -> TwitchActivationQr {
    TwitchActivationQr {
        margin: 4,
        error_correction: QrErrorCorrection::M,
    }
}

/// The playback preparation step a saved account's state ends in (Android's
/// `CatalogTwitchPreparation`): none saved is a missing login, an unreadable
/// one unavailable, one Twitch expired, replaced or paused an expired login,
/// another that needs reconnecting a rejected one, a temporary failure a
/// network failure, and a validated one its validation. `None` for an
/// account not yet validated: its validation decides.
#[export]
pub fn twitch_account_preparation_step(
    state: TwitchAccountState,
    failure: Option<TwitchAuthFailure>,
) -> Option<TwitchPreparationStep> {
    use TwitchAccountState as A;
    use TwitchPreparationStep as S;
    Some(match state {
        A::Missing => S::LoginMissing,
        A::StorageFailure => S::LoginUnavailable,
        A::ReconnectRequired if failure == Some(TwitchAuthFailure::Expired) => S::LoginExpired,
        A::ReconnectRequired => S::LoginRejected,
        A::Superseded | A::Paused => S::LoginExpired,
        A::TemporaryFailure => S::NetworkFailed,
        A::Connected => S::Validate,
        A::Unverified => return None,
    })
}
