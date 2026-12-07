//! What a failed ABEMA metadata read tells the catalog (#1229): the guest
//! reads Android's metadata runtime makes (a series page, an episode, a
//! broadcast slot, the schedule, a search, a replay's lengths) and the
//! web's series content list.

use crate::{CatalogPageFailure, export};

/// One of ABEMA's metadata reads.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaMetadataRead {
    /// A series page: its structure, sections and contents.
    Series,
    /// An episode's program.
    Episode,
    /// A broadcast slot.
    Slot,
    /// The schedule.
    Schedule,
    /// A search.
    Search,
    /// A replay's lengths.
    ReplayLengths,
}

/// The failure a read ends with, from the HTTP status ABEMA refused it with
/// (`None` when it ended without one, or answered but was unusable): a 429
/// is rate limited; a 404 or 410 is not found, except for a replay's
/// lengths; anything else is temporary.
#[export]
pub fn abema_metadata_read_failure(
    read: AbemaMetadataRead,
    http_status: Option<i32>,
) -> CatalogPageFailure {
    match http_status {
        Some(429) => CatalogPageFailure::RateLimited,
        Some(404 | 410) if read != AbemaMetadataRead::ReplayLengths => CatalogPageFailure::NotFound,
        _ => CatalogPageFailure::Temporary,
    }
}
