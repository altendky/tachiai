//! The saved ABEMA account's texts: its status on the account screen, its
//! help, the notices every screen shows while readiness renews it, and the
//! approval browser's lines. Android's wording. Then the Twitch account's
//! account section: its status, sign-in progress and failures, notices and
//! Forget notices.

use super::Text;
use crate::{
    AbemaAccountCompact, AbemaAccountFailure, AbemaAccountProgress, AbemaAccountStatus,
    AbemaDeviceSignInProgress, AbemaOneTimeSignInFailure, AbemaOneTimeSignInProgress,
    TwitchAccountNotice, TwitchAccountStatus, TwitchAuthFailure, TwitchForgetNotice,
    TwitchSignInFailure, TwitchSignInProgress, export,
};

const RENEWING: &str = "Renewing the remembered ABEMA account…";

/// The account's one-line status.
#[export]
pub fn abema_account_compact_text(compact: AbemaAccountCompact) -> Text {
    use AbemaAccountCompact as C;
    use AbemaAccountStatus as S;
    Text::from(match compact {
        C::Unavailable => "Unavailable",
        C::Reading => "Reading…",
        C::OpeningSignIn => "Opening sign-in…",
        C::Checking => "Checking…",
        C::Renewing => RENEWING,
        C::Forgetting => "Forgetting…",
        C::SignInInProgress => "Sign-in in progress",
        C::Working => "Working…",
        C::Status { status } => match status {
            S::Missing => "Not connected",
            S::Unverified => "Check connection",
            S::Paused => "Paused",
            S::Connected => "Connected",
            S::ReconnectRequired => "Reconnect needed",
            S::NotVerified => "Not verified",
            S::Temporary => "Connection unavailable",
            S::StorageFailed => "Storage unavailable",
        },
    })
}

/// The account's status in a sentence.
#[export]
pub fn abema_account_status_text(status: AbemaAccountStatus) -> Text {
    use AbemaAccountStatus as S;
    Text::from(match status {
        S::Missing => "No ABEMA account is connected.",
        S::Unverified => "Saved ABEMA account needs fresh validation.",
        S::Paused => "ABEMA requests are paused.",
        S::Connected => "ABEMA account validated for this instance.",
        S::ReconnectRequired => "ABEMA account needs reconnection.",
        S::NotVerified => "ABEMA authorization could not be verified. No new account was saved.",
        S::Temporary => "ABEMA could not be reached or the action was cancelled.",
        S::StorageFailed => {
            "ABEMA account storage could not be confirmed. Retry validation or Forget."
        }
    })
}

/// What an action in progress is doing, in a sentence; empty when idle.
#[export]
pub fn abema_account_progress_text(progress: AbemaAccountProgress) -> Text {
    use AbemaAccountProgress as P;
    Text::from(match progress {
        P::Idle => "",
        P::Reading => "Reading protected account setup…",
        P::Preparing => "Opening ABEMA email sign-in…",
        P::Checking => "Checking ABEMA authorization…",
        P::Renewing => RENEWING,
        P::WaitingApproval => "Complete email sign-in in ABEMA, then return here.",
        P::Forgetting => "Forgetting ABEMA account…",
    })
}

/// The account section's help: what each action does, then the status and
/// the progress sentences on their own lines.
#[export]
pub fn abema_account_help_text(status: AbemaAccountStatus, progress: AbemaAccountProgress) -> Text {
    Text::from(ABEMA_ACCOUNT_HELP)
        .append(abema_account_status_text(status))
        .push("\n")
        .append(abema_account_progress_text(progress))
}

const ABEMA_ACCOUNT_HELP: &str = "Connect your existing account using ABEMA’s email sign-in. Enter your email address and emailed code only on ABEMA’s pages.\n\n\
     ABEMA uses this provider’s selected connection. If Account management already shows your email, return to Tachiai. Otherwise choose Switch account → Email address and sign in. Tachiai verifies the account when you return.\n\n\
     Open account uses the same provider-controlled browser and verifies the account when you return.\n\n\
     Sign in again clears only ABEMA’s sign-in browser session. Saved accounts, routes and streams are retained until a new connection completes.\n\n\
     Check connection validates the saved account. Forget disconnects this provider’s saved account access. Configured streams, routes, other provider instances and browser login are retained.\n\n";

/// The section's help without ABEMA's email page (Apple TV, which has no web
/// view, #2039): Sign in again with QR code, Check connection and Forget.
const ABEMA_ACCOUNT_QR_ONLY_HELP: &str = "ABEMA uses this provider’s selected connection.\n\n\
     Sign in again with QR code shows a new code. Saved accounts, routes and streams are retained until a new connection completes.\n\n\
     Check connection validates the saved account. Forget disconnects this provider’s saved account access. Configured streams, routes and other provider instances are retained.\n\n";

/// The help's paragraph on the ID and one-time password sign-in (#2040).
const ABEMA_ONE_TIME_PASSWORD_HELP: &str = "Sign in with ID and one-time password asks for your ABEMA ID and a one-time password you issue in ABEMA’s Account management on a phone or computer signed in to ABEMA. It works once; Tachiai sends it to ABEMA once and never saves it.\n\n";

/// The account section's help on a device that offers ABEMA's QR code
/// sign-in (`abema_sign_in_methods`, #1989): how it works, then how the ID
/// and one-time password sign-in works where the host has it
/// (`one_time_password`, #2040), then the email sign-in's help, or with no
/// `web_view` for ABEMA's email page only the other actions', and the status.
/// The progress line is the running TV sign-in's: the QR code's (`device`)
/// or the ID and one-time password's (`one_time`); else the section's.
#[export]
pub fn abema_account_device_help_text(
    status: AbemaAccountStatus,
    progress: AbemaAccountProgress,
    device: Option<AbemaDeviceSignInProgress>,
    one_time: Option<AbemaOneTimeSignInProgress>,
    web_view: bool,
    one_time_password: bool,
) -> Text {
    Text::from(
        "Sign in with QR code shows a QR code and a code. Scan it with your phone and approve the sign-in in the ABEMA app. Tachiai checks the account and keeps its sign-in on this device. Tachiai never asks for your account password.\n\n",
    )
    .push(if one_time_password {
        ABEMA_ONE_TIME_PASSWORD_HELP
    } else {
        ""
    })
    .push(if web_view {
        ABEMA_ACCOUNT_HELP
    } else {
        ABEMA_ACCOUNT_QR_ONLY_HELP
    })
    .append(abema_account_status_text(status))
    .push("\n")
    .append(match (device, one_time) {
        (Some(device), _) => abema_device_sign_in_progress_text(device),
        (None, Some(one_time)) => abema_one_time_sign_in_progress_text(one_time),
        (None, None) => abema_account_progress_text(progress),
    })
}

/// A TV sign-in's progress line below its QR code (#1989), as Twitch's is.
/// A failure says how it ended; nothing was saved.
#[export]
pub fn abema_device_sign_in_progress_text(progress: AbemaDeviceSignInProgress) -> Text {
    use AbemaAccountFailure as F;
    use AbemaDeviceSignInProgress as P;
    Text::from(match progress {
        P::Requesting => "Requesting an ABEMA sign-in code…",
        P::Waiting => "Waiting for approval in the ABEMA app.",
        P::Paused => "ABEMA sign-in paused.",
        P::Validating => "Checking the ABEMA account…",
        P::Succeeded => "ABEMA account connected.",
        P::Cancelled => "ABEMA sign-in cancelled.",
        P::Failed { failure } => match failure {
            F::Cancelled => "ABEMA sign-in cancelled.",
            F::TimeLimitReached | F::Expired => {
                "The code expired before approval. Sign in again for a new code."
            }
            F::Refused => "ABEMA did not approve a usable sign-in. No account was saved.",
            F::NotVerified => "The ABEMA account could not be verified. No account was saved.",
            F::Temporary => "ABEMA could not be reached. No account was saved; try again.",
            F::CleanupFailed => {
                "Connection cleanup could not be confirmed. Restart Tachiai before signing in again."
            }
            F::StorageFailed => "The ABEMA account could not be saved.",
        },
    })
}

/// The lines of a TV's ID and one-time password sign-in dialog (#2040).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaOneTimeSignInLine {
    Title,
    /// Where to issue the password and what to enter.
    Instructions,
    /// The ID field's label.
    Id,
    /// The password field's label.
    Password,
    SignIn,
    Cancel,
}

/// The ID and one-time password dialog's title, instructions, field labels
/// and buttons (the owner's 2027-01-01 decision, #2040).
#[export]
pub fn abema_one_time_sign_in_text(line: AbemaOneTimeSignInLine) -> Text {
    use AbemaOneTimeSignInLine as L;
    Text::from(match line {
        L::Title => "Sign in with ID and one-time password",
        L::Instructions => {
            "On a phone or computer signed in to ABEMA, open Account management (アカウント管理) → Issue one-time password (ワンタイムパスワード発行) and set 6 to 10 letters and digits. It works once, for 10 minutes. Then enter the ID shown there and that password here."
        }
        L::Id => "ABEMA ID",
        L::Password => "One-time password",
        L::SignIn => "Sign in",
        L::Cancel => "Cancel",
    })
}

/// An ID and one-time password sign-in's progress line (#2040). ABEMA's
/// refusals say what to do; a sign-in whose answer was lost or expired asks
/// for a new password, as the one sent may be spent. Other failures are the
/// QR sign-in's. Nothing was saved.
#[export]
pub fn abema_one_time_sign_in_progress_text(progress: AbemaOneTimeSignInProgress) -> Text {
    use AbemaAccountFailure as A;
    use AbemaOneTimeSignInFailure as F;
    use AbemaOneTimeSignInProgress as P;
    Text::from(match progress {
        P::SigningIn => "Signing in to ABEMA…",
        P::Validating => "Checking the ABEMA account…",
        P::Succeeded => "ABEMA account connected.",
        P::Cancelled => "ABEMA sign-in cancelled.",
        P::Failed { failure } => match failure {
            F::WrongCredentials => "The ID or one-time password is wrong.",
            F::AlreadySignedIn => "This account is already signed in.",
            F::PasswordUsed => "This one-time password was already used. Issue a new one.",
            F::Account {
                failure: A::Temporary,
            } => {
                "ABEMA could not be reached. No account was saved. Issue a new one-time password and try again."
            }
            F::Account {
                failure: A::TimeLimitReached | A::Expired,
            } => {
                "The sign-in expired. No account was saved. Issue a new one-time password and try again."
            }
            F::Account { failure } => {
                return abema_device_sign_in_progress_text(AbemaDeviceSignInProgress::Failed {
                    failure,
                });
            }
        },
    })
}

/// The lines of the dialog that finishes an ABEMA sign-in by hand (#1249;
/// Android's `AbemaAccountConnectionFlow`), around its detail line.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSignInFinishLine {
    Title,
    Instructions,
    Finish,
    Cancel,
}

/// The Finish connection dialog's title, instructions and buttons.
#[export]
pub fn abema_sign_in_finish_text(line: AbemaSignInFinishLine) -> Text {
    use AbemaSignInFinishLine as L;
    Text::from(match line {
        L::Title => "ABEMA sign-in",
        L::Instructions => {
            "Enter your email address and code only on ABEMA’s page. Tachiai checks the account when you return."
        }
        L::Finish => "Finish connection",
        L::Cancel => "Cancel",
    })
}

/// The sign-in dialog's line: the progress, or the status when idle.
#[export]
pub fn abema_account_detail_text(
    status: AbemaAccountStatus,
    progress: AbemaAccountProgress,
) -> Text {
    if progress == AbemaAccountProgress::Idle {
        abema_account_status_text(status)
    } else {
        abema_account_progress_text(progress)
    }
}

/// A screen's readiness for the saved ABEMA account (Android's
/// `AbemaAccountReadinessResult`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountReadiness {
    Ready,
    /// A renewal runs or waits to retry.
    Handoff,
    /// Only after the renewal's retries are exhausted.
    TemporaryFailure,
    /// A different account, or a renewal that cannot continue by itself.
    InteractionRequired,
    StorageFailure,
    Failure,
    CleanupUnconfirmed,
}

/// What every screen (Watch, Episodes, feeds, Providers) shows for the saved
/// account's readiness; nothing when ready.
#[export]
pub fn abema_account_readiness_text(readiness: AbemaAccountReadiness) -> Option<Text> {
    use AbemaAccountReadiness as R;
    Some(Text::from(match readiness {
        R::Ready => return None,
        R::Handoff => RENEWING,
        R::TemporaryFailure => {
            "ABEMA connection is temporarily unavailable. Retry when the selected connection is available."
        }
        R::InteractionRequired => {
            "ABEMA is signed in to a different account. Open ABEMA account in Providers and choose the saved account."
        }
        R::StorageFailure => {
            "The saved ABEMA account could not be read or updated. Open ABEMA account in Providers to retry validation or Forget."
        }
        R::Failure => {
            "ABEMA account could not be renewed. Open ABEMA account in Providers to check the connection."
        }
        // The notice provider details and Manage streams show with Restart.
        R::CleanupUnconfirmed => {
            "Connection cleanup could not be confirmed. Restart Tachiai before using this provider again. Saved app data will be kept."
        }
    }))
}

/// What provider details show in place of the account section before it
/// opens: while the saved account is checked (and renewed) first, or while
/// the provider has no saved connection (#1245).
#[export]
pub fn account_actions_pending_text(checking: bool) -> Text {
    Text::from(if checking {
        "Account actions will be available after the connection check."
    } else {
        "Account actions will be available when the connection is saved."
    })
}

/// What the ABEMA account section says where ABEMA's sign-in cannot run:
/// iPhone and iPad before iOS 18.4, whose web views have no extension to
/// observe the sign-in (#1777).
#[export]
pub fn abema_sign_in_unavailable_text() -> Text {
    Text::from("ABEMA sign-in needs iOS 18.4 or later. Free ABEMA content still plays.")
}

/// While a screen checks the saved account.
#[export]
pub fn abema_account_checking_text() -> Text {
    Text::from("Checking account connection…")
}

/// A line of the ABEMA approval browser.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaApprovalLine {
    Title,
    /// The back control's label.
    Return,
    /// The back control's label when the browser returns by itself.
    CancelAutomatic,
    Preparing,
    Clearing,
    /// Signing in to an account by email.
    Instructions,
    /// An automatic renewal's browser.
    InstructionsAutomatic,
    /// Any other approval.
    InstructionsApproval,
    Destination,
    Downloads,
    Network,
    Http,
    Region,
    Returning,
    /// This WebView cannot clear the browser's remembered login.
    FreshSignInUnavailable,
}

/// The approval browser's title, controls and status lines.
#[export]
pub fn abema_approval_text(line: AbemaApprovalLine) -> Text {
    use AbemaApprovalLine as L;
    Text::from(match line {
        L::Title => "ABEMA sign-in",
        L::Return => "Return to Tachiai",
        L::CancelAutomatic => "Cancel ABEMA sign-in",
        L::Preparing => "Preparing ABEMA’s browser through the selected connection…",
        L::Clearing => "Clearing ABEMA’s remembered browser login…",
        L::Instructions => {
            "If already signed in, stay on Account management and return to Tachiai. Otherwise choose Switch account → Email address and sign in, then return."
        }
        L::InstructionsAutomatic => {
            "ABEMA will return to Tachiai automatically after account confirmation. Sign in here if requested."
        }
        L::InstructionsApproval => "Complete approval on ABEMA’s pages, then return to Tachiai.",
        L::Destination => "This destination is unavailable in ABEMA account approval.",
        L::Downloads => "Downloads are unavailable in account approval.",
        L::Network => {
            "ABEMA’s page could not be loaded through this route. Return to Tachiai to retry."
        }
        L::Http => "ABEMA returned an error page. Return to Tachiai to retry.",
        L::Region => "ABEMA rejected this route’s region. Return to Tachiai.",
        L::Returning => "Returning the protected ABEMA account connection…",
        L::FreshSignInUnavailable => {
            "Fresh sign-in is unavailable with this WebView. Return to Tachiai."
        }
    })
}

/// What Forget says about a Twitch account (Android's Forget messages; the
/// web's wording for an unconfirmed revocation).
#[export]
pub fn twitch_forget_notice_text(notice: TwitchForgetNotice) -> Text {
    Text::from(match notice {
        TwitchForgetNotice::Forgotten => "Twitch account forgotten on this device.",
        TwitchForgetNotice::RevocationUnconfirmed => {
            "Account cleared locally; Twitch revocation could not be confirmed."
        }
        TwitchForgetNotice::NotCleared => {
            "Twitch account could not be cleared. Access remains blocked. Retry Forget."
        }
    })
}

/// The first of a failed Twitch sign-in's two lines: what happened (Android's
/// `catalogPhaseMessage` for the failed phase).
#[export]
pub fn twitch_sign_in_outcome_text(failure: TwitchSignInFailure) -> Text {
    use TwitchAuthFailure as A;
    Text::from(match failure {
        TwitchSignInFailure::Denied => "Twitch authorization declined.",
        TwitchSignInFailure::ActivationExpired
        | TwitchSignInFailure::Auth {
            failure: A::Expired,
        } => "Activation expired. Connect again for a new code.",
        TwitchSignInFailure::InvalidCode => "Activation code rejected. Connect again.",
        TwitchSignInFailure::Auth {
            failure: A::Network,
        } => "Twitch could not be reached. Check the saved route and retry.",
        TwitchSignInFailure::Auth { .. } => {
            "Twitch authorization could not be accepted. Reconnect to retry."
        }
    })
}

/// The second line: what to do (Android's `catalogFailureMessage`, or
/// `catalogFailedPhaseMessage` without an authorization failure).
#[export]
pub fn twitch_sign_in_failure_text(failure: TwitchSignInFailure) -> Text {
    match failure {
        TwitchSignInFailure::Denied => {
            Text::from("Twitch authorization was declined. Connect again when ready.")
        }
        TwitchSignInFailure::ActivationExpired => {
            Text::from("Twitch activation expired. Connect again for a new code.")
        }
        TwitchSignInFailure::InvalidCode => {
            Text::from("Twitch activation code was rejected. Connect again for a new code.")
        }
        TwitchSignInFailure::Auth { failure } => twitch_auth_failure_text(failure),
    }
}

/// What to do about a Twitch authorization or validation failure (Android's
/// `catalogFailureMessage`): the sign-in's second line, and the saved
/// account's when its validation failed.
#[export]
pub fn twitch_auth_failure_text(failure: TwitchAuthFailure) -> Text {
    use TwitchAuthFailure as A;
    Text::from(match failure {
        A::InvalidResponse => {
            "Twitch returned an authorization response Tachiai could not validate. Reconnect to try again."
        }
        A::Rejected => "Twitch rejected the authorization request. Reconnect to try again.",
        A::ClientMismatch => {
            "Twitch authorization belongs to a different application. Reconnect this account."
        }
        A::UserMismatch => {
            "Twitch authorization belongs to a different account. Reconnect this account."
        }
        A::ScopeMismatch => {
            "Twitch did not grant exactly the required Following permission. Reconnect this account."
        }
        A::Expired => "Twitch authorization expired. Reconnect this account.",
        A::Network => "Twitch authorization could not be checked. Check the saved route and retry.",
    })
}

/// The Twitch account section's status line (Android's
/// `TwitchCatalogConnectionController`).
#[export]
pub fn twitch_account_status_text(status: TwitchAccountStatus) -> Text {
    use TwitchAccountStatus as S;
    Text::from(match status {
        S::Reading => "Reading Twitch account…",
        S::RouteUnavailable => {
            "Saved route unavailable. Catalog access is blocked; local Forget remains available."
        }
        S::Missing => "No saved Twitch account.",
        S::Connected => "Twitch account validated for this foreground session.",
        S::NeedsValidation => "Saved Twitch account needs validation.",
        S::TemporaryFailure => {
            "Twitch account unavailable temporarily. Check the saved route and retry."
        }
        S::StorageFailure => {
            "Twitch account storage failed. Access remains blocked; retry Forget or reopen."
        }
        S::NeedsReconnection => "Twitch account needs reconnection.",
        S::NotCleared => {
            "Twitch account could not be cleared. Access remains blocked. Retry Forget."
        }
        S::NotClearedLocally => {
            "Twitch account could not be cleared. Access and return remain blocked. Retry Forget locally."
        }
        S::Blocked => "Catalog access is blocked until this connection is reopened.",
        S::InstanceUnavailable => "Selected provider instance is unavailable.",
        S::OpenFailed => {
            "Twitch connection could not be opened. Check the saved instance and route, then retry opening."
        }
    })
}

/// The sign-in's progress line (Android's `catalogPhaseMessage`); a failure
/// is its outcome line (`twitch_sign_in_outcome_text`).
#[export]
pub fn twitch_sign_in_progress_text(progress: TwitchSignInProgress) -> Text {
    use TwitchSignInProgress as P;
    Text::from(match progress {
        P::Ready => "Ready to connect.",
        P::Requesting => "Requesting Twitch activation…",
        P::Waiting => "Waiting for Twitch approval.",
        P::Paused => "Twitch polling paused.",
        P::Validating => "Validating Twitch authorization…",
        P::Succeeded => "Twitch authorization validated.",
        P::Cancelled => "Twitch action cancelled.",
        P::BrowserUnavailable => "Selected browser unavailable. Use another installed browser.",
        P::Failed { failure } => return twitch_sign_in_outcome_text(failure),
    })
}

/// A Twitch account notice (Android's controller messages).
#[export]
pub fn twitch_account_notice_text(notice: TwitchAccountNotice) -> Text {
    use TwitchAccountNotice as N;
    Text::from(match notice {
        N::ConnectionCancelled => "Twitch connection cancelled.",
        N::NotAccepted => "Twitch authorization could not be accepted. Reconnect to try again.",
        N::ActionFailed => {
            "Catalog action could not complete. Check the saved route and reopen or retry."
        }
        N::CheckFailed => {
            "Catalog authorization could not be checked. Check the saved route and reopen or retry."
        }
        N::OwnerChanged => {
            "Saved provider instance or route changed or could not be read. Close and reopen this connection."
        }
    })
}
