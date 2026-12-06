//! What a failed catalog request tells the user.

use crate::{CatalogPageFailure, export};

/// A failed catalog request as Find streams shows it. A rate limit may name
/// when to retry.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CatalogFailureNotice {
    pub failure: CatalogPageFailure,
    pub retry_at_epoch_ms: Option<i64>,
}

/// A catalog failure's notice. Only a rate limit keeps a retry time, and
/// only one at or after the epoch.
#[export]
pub fn catalog_failure_notice(
    failure: CatalogPageFailure,
    retry_at_epoch_ms: Option<i64>,
) -> CatalogFailureNotice {
    CatalogFailureNotice {
        failure,
        retry_at_epoch_ms: retry_at_epoch_ms
            .filter(|at| failure == CatalogPageFailure::RateLimited && *at >= 0),
    }
}

/// Why a collection's episodes could not be listed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CollectionEpisodesFailure {
    /// "This collection was not found."
    NotFound,
    /// "The provider is limiting requests. Try again shortly."
    RateLimited,
    /// "Episodes are not available for this collection now. Check its route in Providers."
    Unavailable,
    /// "Episodes could not be loaded."
    NotLoaded,
}

/// A collection's episode listing failure. Lost access, a temporary failure
/// (including a load interrupted by leaving the app) and invalid input read
/// the same.
#[export]
pub fn collection_episodes_failure(failure: CatalogPageFailure) -> CollectionEpisodesFailure {
    use CatalogPageFailure as F;
    match failure {
        F::NotFound => CollectionEpisodesFailure::NotFound,
        F::RateLimited => CollectionEpisodesFailure::RateLimited,
        F::Unsupported | F::NotVerified => CollectionEpisodesFailure::Unavailable,
        F::AccessRequired | F::Temporary | F::InvalidInput => CollectionEpisodesFailure::NotLoaded,
    }
}
