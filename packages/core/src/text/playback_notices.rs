//! The picker's lines about starting and stopping playback and reading the
//! saved setup, with Android's wording (`A/feature/presentation/
//! PrototypeActivity.kt`).

use super::Text;
use crate::{ViewerStop, export};

/// A picker line about playback or the saved setup.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PlaybackNotice {
    /// Watch was accepted; provider connections are being checked.
    CheckingConnections,
    /// The user stopped playback.
    Stopped,
    /// Playback stopped because the app went to the background.
    StoppedInBackground,
    /// Playback stopped after its cleanup could not be confirmed.
    StoppedCleanupUnconfirmed,
    /// A playing viewer's cleanup could not be confirmed.
    PlaybackCleanupUnconfirmed,
    /// A route's cleanup could not be confirmed.
    RouteCleanupUnconfirmed,
    /// Preparing the routes failed.
    RoutePreparationFailed,
    /// Instances of a shared-route service resolved to different routes, found
    /// while checking connections.
    RoutesIncompatible,
    /// The same, found by the route engine.
    RoutesIncompatibleStopped,
    /// A provider connection stopped after it had selected a route.
    ProviderConnectionStopped,
    /// Watch was chosen while the previous route was stopping.
    RouteStoppingRetry,
    /// The previous route is stopping; Watch waits.
    RouteStoppingWait,
    /// Playback is blocked until recovery; `code` names the category.
    PlaybackBlocked { code: String },
    /// The recovery dialog's explanation after the incident's message.
    RecoveryDetails { code: String },
    /// The same where the app cannot start itself again: Restart closes it,
    /// and the user opens it.
    RecoveryDetailsClosing { code: String },
    /// Restart from recovery failed.
    RestartFailed,
    /// Watch was chosen without a read setup.
    SetupUnavailable,
    /// The saved setup could not be read.
    SetupUnreadable,
    /// The saved stream settings are from the previous catalogue.
    SetupObsolete,
    /// The obsolete stream settings are being reset.
    SetupResetting,
    /// Resetting them failed.
    SetupResetFailed,
    /// The A/B choices could not be saved.
    ChoicesUnsaved,
    /// The saved A/B choices could not be read.
    ChoicesUnreadable,
    /// A connection check waiting for a setup change ended without a plan.
    ConnectionCheckEnded,
}

/// The line for a notice.
#[export]
pub fn playback_notice_text(notice: PlaybackNotice) -> Text {
    Text::from(match notice {
        PlaybackNotice::CheckingConnections => "Checking provider connections…".to_owned(),
        PlaybackNotice::Stopped => "Playback stopped.".to_owned(),
        PlaybackNotice::StoppedInBackground => {
            "Playback stopped while the app was in the background.".to_owned()
        }
        PlaybackNotice::StoppedCleanupUnconfirmed => {
            "Playback stopped because cleanup could not be confirmed.".to_owned()
        }
        PlaybackNotice::PlaybackCleanupUnconfirmed => {
            "Playback cleanup could not be confirmed. Use Recovery options to restart.".to_owned()
        }
        PlaybackNotice::RouteCleanupUnconfirmed => {
            "Route cleanup could not be confirmed. Use Recovery options to restart.".to_owned()
        }
        PlaybackNotice::RoutePreparationFailed => {
            "Route preparation failed. Playback stopped.".to_owned()
        }
        PlaybackNotice::RoutesIncompatible => "Selected ABEMA instances need available, \
            identical routes. Their WebView proxy is shared."
            .to_owned(),
        PlaybackNotice::RoutesIncompatibleStopped => "Selected ABEMA instances need available, \
            identical routes. Their WebView proxy is shared; no route or playback was started."
            .to_owned(),
        PlaybackNotice::ProviderConnectionStopped => {
            "The provider connection stopped. Check its routes and retry.".to_owned()
        }
        PlaybackNotice::RouteStoppingRetry => {
            "The previous route is still stopping. Please retry shortly.".to_owned()
        }
        PlaybackNotice::RouteStoppingWait => {
            "The previous route is still stopping. Please wait.".to_owned()
        }
        PlaybackNotice::PlaybackBlocked { code } => {
            format!("Playback blocked. Recovery category: {code}.")
        }
        PlaybackNotice::RecoveryDetails { code } => format!(
            "Ignore dismisses this dialog; playback stays blocked. Restart returns to the main \
             menu and preserves your saved setup and picker choices.\n\nRecovery category: {code}."
        ),
        PlaybackNotice::RecoveryDetailsClosing { code } => format!(
            "Ignore dismisses this dialog; playback stays blocked. Restart closes Tachiai; open it \
             again to return to the main menu. Your saved setup and picker choices are kept.\n\n\
             Recovery category: {code}."
        ),
        PlaybackNotice::RestartFailed => "Restart could not be completed. Playback remains \
            blocked; your saved setup was not cleared."
            .to_owned(),
        PlaybackNotice::SetupUnavailable => {
            "Provider setup is unavailable; playback was not started.".to_owned()
        }
        PlaybackNotice::SetupUnreadable => "Provider, stream setup or quality preferences could \
            not be read. Nothing was replaced or routed through a fallback. Close and reopen to \
            retry."
            .to_owned(),
        PlaybackNotice::SetupObsolete => "Stream settings belong to the previous catalogue. \
            Reset stream settings to continue. Saved routes and provider configuration will be \
            kept. No playback started."
            .to_owned(),
        PlaybackNotice::SetupResetting => "Resetting obsolete stream settings… Saved routes and \
            provider configuration will be kept."
            .to_owned(),
        PlaybackNotice::SetupResetFailed => "Stream settings could not be reset. Playback remains \
            unavailable; saved routes and provider configuration were not changed. Close and \
            reopen to retry."
            .to_owned(),
        PlaybackNotice::ChoicesUnsaved => {
            "A/B choices could not be saved. Your current choices remain selected.".to_owned()
        }
        PlaybackNotice::ChoicesUnreadable => "Saved A/B choices could not be read. Choose \
            sources again; the saved record was not replaced."
            .to_owned(),
        PlaybackNotice::ConnectionCheckEnded => {
            "The saved connection check ended. Choose Watch to start again.".to_owned()
        }
    })
}

/// The picker's line when playback stops for `notice`, noting a cleanup that
/// reported a failure. A user's own Stop that cleaned up leaves no line
/// (#1496): the picker shows no "Playback stopped." after it, as on Android.
#[export]
pub fn playback_stopped_text(notice: PlaybackNotice, cleanup_failed: bool) -> Option<Text> {
    if cleanup_failed {
        Some(playback_notice_text(notice).push(" Playback cleanup reported a failure."))
    } else if notice == PlaybackNotice::Stopped {
        None
    } else {
        Some(playback_notice_text(notice))
    }
}

/// Why the route engine stopped the viewer, as a notice. A cleanup that could
/// not be confirmed names playback when the viewer was playing and retiring
/// feeds (`playback_retiring`), otherwise the route.
#[export]
pub fn viewer_stop_notice(stop: ViewerStop, playback_retiring: bool) -> PlaybackNotice {
    match stop {
        ViewerStop::RoutesIncompatible => PlaybackNotice::RoutesIncompatibleStopped,
        ViewerStop::ProviderConnectionStopped => PlaybackNotice::ProviderConnectionStopped,
        ViewerStop::CleanupUnconfirmed if playback_retiring => {
            PlaybackNotice::PlaybackCleanupUnconfirmed
        }
        ViewerStop::CleanupUnconfirmed => PlaybackNotice::RouteCleanupUnconfirmed,
    }
}
