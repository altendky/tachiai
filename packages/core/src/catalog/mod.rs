//! Catalog paging: the listing a provider catalog shows while the user finds
//! streams (#991 phase 3). Ported from Android's stream management.
//!
//! Decisions only. Hosts call their provider adapters, keep the entries
//! (titles, availability and other metadata) and their navigation frames,
//! and pass each entry's [`CatalogResourceKey`]. The core decides which
//! entries are shown, when results are truncated, which continuations are
//! refused, when a failure clears the listing, how deep child lists stack
//! and which tab listings are kept, and when the next page is read.
//!
//! The Find streams session ([`find_streams_next`], #1555) composes these
//! rules and keeps the entries and navigation itself, so its hosts only read,
//! write and render.

mod duration;
mod episodes;
mod failure;
mod find_streams;
mod labels;
mod navigation;
mod page;
mod replay_length;
mod session;
mod startup;

pub use duration::*;
pub use episodes::*;
pub use failure::*;
pub use find_streams::*;
pub use labels::*;
pub use navigation::*;
pub use page::*;
pub use replay_length::*;
pub use session::*;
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
/// The longest wait between redraws of a retry countdown.
const RETRY_TICK_MS: i64 = 1_000;
/// Collections, child-list kinds or child groups a catalog names.
const MAX_COLLECTIONS: usize = 16;
/// The longest continuation, in UTF-16 units.
const MAX_CURSOR_UNITS: usize = 2_048;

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
    /// The longest search, in UTF-16 units; the search field takes no more.
    pub search_units: i32,
    /// While Retry waits for a rate limit's retry time, the screen redraws
    /// at least this often, and when the time is reached.
    pub retry_tick_ms: i64,
    /// Collections a catalog names, and kinds of child list, and groups a
    /// parent's children are listed in.
    pub max_collections: i32,
}

/// The catalog listing limits.
#[export]
pub fn catalog_limits() -> CatalogLimits {
    CatalogLimits {
        max_results: MAX_RESULTS as i32,
        max_child_lists: MAX_CHILD_LISTS as i32,
        max_retained_tabs: MAX_RETAINED_TABS as i32,
        near_end_entries: NEAR_END_ENTRIES as i32,
        search_units: crate::MAX_SEARCH_UNITS as i32,
        retry_tick_ms: RETRY_TICK_MS,
        max_collections: MAX_COLLECTIONS as i32,
    }
}

/// Whether a catalog collection's ID is valid: a lowercase ASCII letter, then
/// up to 31 lowercase ASCII letters, digits, `_` or `-`.
#[export]
pub fn catalog_collection_id_valid(id: String) -> bool {
    let mut characters = id.chars();
    characters
        .next()
        .is_some_and(|first| first.is_ascii_lowercase())
        && id.len() <= 32
        && characters.all(|character| {
            character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || character == '_'
                || character == '-'
        })
}

/// Whether a parent's child group ID is valid: an ASCII letter or digit, then
/// up to 127 ASCII letters, digits, `.`, `_` or `-`.
#[export]
pub fn catalog_child_group_id_valid(id: String) -> bool {
    let mut characters = id.chars();
    characters
        .next()
        .is_some_and(|first| first.is_ascii_alphanumeric())
        && id.len() <= 128
        && characters.all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-')
        })
}

/// Whether a catalog continuation is valid: 1 to 2,048 UTF-16 units without
/// a control character.
#[export]
pub fn catalog_cursor_valid(cursor: String) -> bool {
    (1..=MAX_CURSOR_UNITS).contains(&cursor.encode_utf16().count())
        && !cursor.chars().any(char::is_control)
}
