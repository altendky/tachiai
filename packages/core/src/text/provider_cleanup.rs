//! What provider details and Manage streams show while a provider's startup
//! waits for an earlier connection's cleanup (#764), with Android's wording
//! (`A/feature/connections/ProviderCleanupNotice.kt`).

use super::Text;
use crate::{AbemaAccountReadiness, abema_account_readiness_text, export};

/// Why a provider's new connection is not admitted yet.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderCleanupWait {
    /// The previous connection is still closing; time may admit it.
    Deadline,
    /// Its cleanup could not be confirmed; only a restart admits it.
    CleanupUnconfirmed,
}

/// The notice, its status line, and whether it offers Restart (otherwise
/// Retry).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ProviderCleanupNotice {
    pub message: Text,
    pub status: Text,
    pub restart: bool,
}

/// The notice for `wait`: a deadline keeps Retry, since it can pass with
/// time; an unconfirmed cleanup stays blocked until the app restarts, so it
/// offers the viewer's restart recovery.
#[export]
pub fn provider_cleanup_notice(wait: ProviderCleanupWait) -> ProviderCleanupNotice {
    match wait {
        ProviderCleanupWait::Deadline => ProviderCleanupNotice {
            message: Text::from("The previous connection has not finished closing. Retry shortly."),
            status: Text::from("Waiting for connection cleanup"),
            restart: false,
        },
        ProviderCleanupWait::CleanupUnconfirmed => ProviderCleanupNotice {
            message: abema_account_readiness_text(AbemaAccountReadiness::CleanupUnconfirmed)
                .unwrap_or_default(),
            status: Text::from("Connection cleanup unconfirmed"),
            restart: true,
        },
    }
}

/// The notice after that restart could not be completed.
#[export]
pub fn provider_cleanup_restart_failed_text() -> Text {
    Text::from(
        "Restart could not be completed. This provider stays blocked; saved app data was not cleared.",
    )
}
