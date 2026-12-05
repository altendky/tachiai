//! Find streams and Episodes notices, with Android's wording
//! (`A/feature/connections/StreamManagementScreen.kt`,
//! `StreamManagementController.kt` and
//! `A/feature/presentation/CollectionEpisodes.kt`).

use super::{Text, TextPart};
use crate::{CatalogPageFailure, export};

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

/// A failed catalog request or link lookup. A rate limit names the time the
/// provider gave, as a local date and time.
#[export]
pub fn catalog_failure_text(failure: CatalogPageFailure, retry_at_epoch_ms: Option<i64>) -> Text {
    match failure {
        CatalogPageFailure::AccessRequired => {
            "Catalog account access is required. Your configured streams are retained.".into()
        }
        CatalogPageFailure::Unsupported => "This catalog operation is not supported.".into(),
        CatalogPageFailure::NotVerified => "Provider catalog access has not been verified.".into(),
        CatalogPageFailure::NotFound => {
            "No matching item was found. Your configured streams are retained.".into()
        }
        CatalogPageFailure::InvalidInput => "The input or catalog selection is invalid.".into(),
        CatalogPageFailure::RateLimited => match retry_at_epoch_ms {
            Some(epoch_ms) => Text::from("The provider asked us to wait. Retry after ")
                .hole(TextPart::DateTime { epoch_ms })
                .push("."),
            None => "The provider asked us to wait. Try again later.".into(),
        },
        CatalogPageFailure::Temporary => {
            "The catalog could not be loaded. Retry; your configured streams are retained.".into()
        }
    }
}

/// A listing that withheld results beyond the first `max_results`.
#[export]
pub fn catalog_truncated_text(max_results: i32) -> Text {
    Text::from(format!(
        "Showing the first {max_results} results. More results were withheld; narrow your \
         search or choose another collection."
    ))
}

/// A collection's episodes that could not be listed.
#[export]
pub fn collection_episodes_failure_text(failure: CatalogPageFailure) -> Text {
    Text::from(match failure {
        CatalogPageFailure::NotFound => "This collection was not found.",
        CatalogPageFailure::RateLimited => "The provider is limiting requests. Try again shortly.",
        CatalogPageFailure::Unsupported | CatalogPageFailure::NotVerified => {
            "Episodes are not available for this collection now. Check its route in Providers."
        }
        // Includes a load interrupted by leaving the app.
        CatalogPageFailure::AccessRequired
        | CatalogPageFailure::Temporary
        | CatalogPageFailure::InvalidInput => "Episodes could not be loaded.",
    })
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
