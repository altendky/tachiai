//! Find streams and Episodes notices, with Android's wording
//! (`A/feature/connections/StreamManagementScreen.kt`,
//! `StreamManagementController.kt` and
//! `A/feature/presentation/CollectionEpisodes.kt`).

use super::Text;
use crate::export;

/// Whether a catalog list can be read with the provider's current access.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogAccess {
    Available,
    AuthorizationRequired,
    ReconnectRequired,
    ScopeRequired,
    Unsupported,
    NotVerified,
}

/// A Find streams or Episodes line that is not a failed request.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogNotice {
    /// The listing is empty.
    NoItems,
    /// A collection lists no episodes.
    NoEpisodes,
    /// A link names a stream the provider already has.
    AlreadyConfigured,
    /// The provider has as many streams as it may.
    StreamLimit,
    /// Add was pressed with as many streams as the provider may have.
    StreamLimitReached,
    /// A link resolved to another provider's stream.
    OtherProvider,
    /// A linked stream could not be saved.
    StreamSaveFailed,
    /// The configured streams could not be saved.
    StreamsSaveFailed,
    /// The configured streams could not be read.
    StreamsUnreadable,
    /// The configured streams could not be read when listed.
    StreamsUnreadableRetry,
}

/// A list's access, as its tab's description.
#[export]
pub fn catalog_access_text(access: CatalogAccess) -> Text {
    Text::from(match access {
        CatalogAccess::Available => "Available",
        CatalogAccess::AuthorizationRequired => "Connect a catalog account to access this list.",
        CatalogAccess::ReconnectRequired => "Reconnect the catalog account to access this list.",
        CatalogAccess::ScopeRequired => "Additional catalog permission is required for this list.",
        CatalogAccess::Unsupported => "This list is not supported.",
        CatalogAccess::NotVerified => "Access to this list has not been verified.",
    })
}

/// Why Refresh metadata is unavailable for the provider's access; `None`
/// before the access is checked, nothing when it is available.
#[export]
pub fn catalog_metadata_refresh_text(access: Option<CatalogAccess>) -> Option<Text> {
    Some(Text::from(match access {
        Some(CatalogAccess::Available) => return None,
        Some(CatalogAccess::AuthorizationRequired) => {
            "Refresh metadata: Connect a catalog account."
        }
        Some(CatalogAccess::ReconnectRequired) => {
            "Refresh metadata: Reconnect the catalog account."
        }
        Some(CatalogAccess::ScopeRequired) => {
            "Refresh metadata: Additional catalog permission is required."
        }
        Some(CatalogAccess::Unsupported) => "Refresh metadata is not supported by this provider.",
        Some(CatalogAccess::NotVerified) => "Refresh metadata access is not verified.",
        None => "Refresh metadata is unavailable until provider access is checked.",
    }))
}

/// A Find streams or Episodes line.
#[export]
pub fn catalog_notice_text(notice: CatalogNotice) -> Text {
    Text::from(match notice {
        CatalogNotice::NoItems => "No catalog items found.",
        CatalogNotice::NoEpisodes => "This collection has no episodes.",
        CatalogNotice::AlreadyConfigured => "This stream is already configured.",
        CatalogNotice::StreamLimit => "Remove a configured stream before adding another.",
        CatalogNotice::StreamLimitReached => {
            "Stream limit reached. Remove a stream before adding another."
        }
        CatalogNotice::OtherProvider => "This stream belongs to another provider.",
        CatalogNotice::StreamSaveFailed => "This stream could not be saved. Try Add again.",
        CatalogNotice::StreamsSaveFailed => {
            "Configured streams could not be saved. Retry; the list was not replaced."
        }
        CatalogNotice::StreamsUnreadable => {
            "Configured streams could not be read. Nothing was replaced. Retry to continue."
        }
        CatalogNotice::StreamsUnreadableRetry => {
            "Configured streams could not be read. Retry to continue."
        }
    })
}
