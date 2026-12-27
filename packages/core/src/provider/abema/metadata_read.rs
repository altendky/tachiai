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

/// The failure a read ends with, from the guest's result `category`
/// ([`crate::abema_metadata_refusal`]): only this read's own
/// `GUEST_<read>_HTTP_<status>` carries a status, for
/// [`abema_metadata_read_failure`]. Every other category (another read's, a
/// status class such as `HTTP_5XX`, a timeout) ended without one.
#[export]
pub fn abema_metadata_category_failure(
    read: AbemaMetadataRead,
    category: String,
) -> CatalogPageFailure {
    let name = match read {
        AbemaMetadataRead::Series => "SERIES",
        AbemaMetadataRead::Episode => "EPISODE",
        AbemaMetadataRead::Slot => "SLOT",
        AbemaMetadataRead::Schedule => "SCHEDULE",
        AbemaMetadataRead::Search => "SEARCH",
        AbemaMetadataRead::ReplayLengths => "REPLAY",
    };
    let status = category
        .strip_prefix("GUEST_")
        .and_then(|rest| rest.strip_prefix(name))
        .and_then(|rest| rest.strip_prefix("_HTTP_"))
        .filter(|status| status.len() == 3 && status.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|status| status.parse().ok());
    abema_metadata_read_failure(read, status)
}
