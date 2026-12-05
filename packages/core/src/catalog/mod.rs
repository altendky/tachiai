//! Catalog paging: the listing a provider catalog shows while the user finds
//! streams (#991 phase 3). Ported from Android's stream management.
//!
//! Decisions only. Hosts call their provider adapters, keep the entries
//! (titles, availability and other metadata) and their navigation frames,
//! and pass each entry's [`CatalogResourceKey`]. The core decides which
//! entries are shown, when results are truncated, which continuations are
//! refused, when a failure clears the listing, how deep child lists stack
//! and which tab listings are kept.

mod duration;
mod failure;
mod navigation;
mod page;

pub use duration::*;
pub use failure::*;
pub use navigation::*;
pub use page::*;

use crate::export;

/// Shown entries per listing.
const MAX_RESULTS: usize = 500;
/// Child lists open at once; each is a Back step.
const MAX_CHILD_LISTS: usize = 8;
/// Tab listings kept for when their tab is chosen again.
const MAX_RETAINED_TABS: usize = 17;

/// The catalog listing limits, for hosts that show them.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CatalogLimits {
    /// Entries a listing shows; more are withheld as truncated.
    pub max_results: i32,
    /// Child lists open at once.
    pub max_child_lists: i32,
    /// Tab listings kept for reselection.
    pub max_retained_tabs: i32,
}

/// The catalog listing limits.
#[export]
pub fn catalog_limits() -> CatalogLimits {
    CatalogLimits {
        max_results: MAX_RESULTS as i32,
        max_child_lists: MAX_CHILD_LISTS as i32,
        max_retained_tabs: MAX_RETAINED_TABS as i32,
    }
}
