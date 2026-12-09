//! Catalog paging: the listing a provider catalog shows while the user finds
//! streams (#991 phase 3). Ported from Android's stream management.
//!
//! Decisions only. Hosts call their provider adapters, keep the entries
//! (titles, availability and other metadata) and their navigation frames,
//! and pass each entry's [`CatalogResourceKey`]. The core decides which
//! entries are shown, when results are truncated, which continuations are
//! refused, when a failure clears the listing, how deep child lists stack
//! and which tab listings are kept, and when the next page is read.

mod duration;
mod episodes;
mod failure;
mod find_streams;
mod labels;
mod navigation;
mod page;
mod replay_length;
mod startup;

pub use duration::*;
pub use episodes::*;
pub use failure::*;
pub use find_streams::*;
pub use labels::*;
pub use navigation::*;
pub use page::*;
pub use replay_length::*;
pub use startup::*;

use crate::export;

/// Shown entries per listing.
const MAX_RESULTS: usize = 500;
/// Child lists open at once; each is a Back step.
const MAX_CHILD_LISTS: usize = 8;
/// Tab listings kept for when their tab is chosen again.
const MAX_RETAINED_TABS: usize = 17;
/// The last entries of a listing that count as near its end (#1179).
const NEAR_END_ENTRIES: usize = 5;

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
    /// The user is near a listing's end, and its next page is read, once one
    /// of its last this many entries or its end is on screen or holds focus.
    pub near_end_entries: i32,
}

/// The catalog listing limits.
#[export]
pub fn catalog_limits() -> CatalogLimits {
    CatalogLimits {
        max_results: MAX_RESULTS as i32,
        max_child_lists: MAX_CHILD_LISTS as i32,
        max_retained_tabs: MAX_RETAINED_TABS as i32,
        near_end_entries: NEAR_END_ENTRIES as i32,
    }
}
