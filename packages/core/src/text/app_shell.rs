//! The web and desktop app's own lines (#1382 follow-up): states only that
//! host has, such as a page served without account, discovery or playback
//! support, and the desktop app's Check for updates dialogs. Android has no
//! equivalent for these; where it has one, the hosts use Android's line
//! instead (`catalog_failure_text`, `SettingsLine`).

use super::Text;
use crate::export;

/// A line of the web or desktop app's shell.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AppShellLine {
    /// A provider's name dialog could not reread the saved setup on Done.
    ChangesUnreadable,
    /// An account action failed without a message of its own.
    AccountActionFailed,
    /// The account row of a page without account support.
    NotConnected,
    AccountsUnavailable,
    /// ABEMA's account help on a page without ABEMA account support.
    AbemaAccountHelp,
    DiscoveryUnavailable,
    PlaybackUnavailable,
    /// Watch ended without a startup status of its own.
    PlaybackStartFailed,
    /// The page heading for a provider that no longer exists.
    ProviderUnavailable,
}

/// The line's English.
#[export]
pub fn app_shell_text(line: AppShellLine) -> Text {
    use AppShellLine as L;
    Text::from(match line {
        L::ChangesUnreadable => "Changes could not be read. Try again.",
        L::AccountActionFailed => {
            "Provider account action could not finish. Review its status and retry."
        }
        L::NotConnected => "Not connected",
        L::AccountsUnavailable => "Account connection is not available yet.",
        L::AbemaAccountHelp => {
            "Connect this provider for stream discovery and playback. Each provider instance \
             keeps its own account. Approval happens on the provider’s own page; Tachiai never \
             collects your password. Forget disconnects this provider while keeping configured \
             streams, routes and other instances."
        }
        L::DiscoveryUnavailable => "Stream discovery is not available yet.",
        L::PlaybackUnavailable => "Playback is not connected yet.",
        L::PlaybackStartFailed => {
            "Playback could not start. Review the selected provider connection."
        }
        L::ProviderUnavailable => "Provider unavailable",
    })
}

/// A line of the desktop app's Check for updates.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DesktopUpdateLine {
    /// The menu item and the first dialog's title.
    CheckForUpdates,
    Checking,
    Uncheckable,
    UpToDate {
        version: String,
    },
    UpdateAvailable,
    /// An update the user installs from the download.
    Available {
        version: String,
        current: String,
    },
    /// An update the system's software updates install.
    AvailableFromSystem {
        version: String,
        current: String,
    },
    Later,
    Update,
    DownloadPageOpened,
    DownloadPageFailed,
    Updating,
    Downloading {
        version: String,
    },
    DownloadFailed,
    UpdateReady,
    InstallsOnRestart {
        version: String,
    },
    OnNextLaunch,
    RestartNow,
    RestartFailed,
}

/// The line's English.
#[export]
pub fn desktop_update_text(line: DesktopUpdateLine) -> Text {
    use DesktopUpdateLine as L;
    Text::from(match line {
        L::CheckForUpdates => "Check for updates".to_owned(),
        L::Checking => "Checking for a newer version…".to_owned(),
        L::Uncheckable => "Updates could not be checked. Try again later.".to_owned(),
        L::UpToDate { version } => format!("Tachiai is up to date ({version})."),
        L::UpdateAvailable => "Update available".to_owned(),
        L::Available { version, current } => {
            format!("Version {version} is available. You have {current}.")
        }
        L::AvailableFromSystem { version, current } => format!(
            "Version {version} is available through your system's software updates. You have {current}."
        ),
        L::Later => "Later".to_owned(),
        L::Update => "Update".to_owned(),
        L::DownloadPageOpened => {
            "The download page opened in your browser. Install the new version from there."
                .to_owned()
        }
        L::DownloadPageFailed => {
            "The download page could not be opened. Try again later.".to_owned()
        }
        L::Updating => "Updating".to_owned(),
        L::Downloading { version } => format!("Downloading version {version}…"),
        L::DownloadFailed => "The update could not be downloaded. Try again later.".to_owned(),
        L::UpdateReady => "Update ready".to_owned(),
        L::InstallsOnRestart { version } => {
            format!("Version {version} installs when Tachiai restarts.")
        }
        L::OnNextLaunch => "On next launch".to_owned(),
        L::RestartNow => "Restart now".to_owned(),
        L::RestartFailed => {
            "Tachiai could not restart. The update installs when you next quit.".to_owned()
        }
    })
}
