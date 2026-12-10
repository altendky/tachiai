//! Find streams' choices outside paging, with Android's rules
//! (`StreamManagementController.kt` and `StreamManagementScreen.kt`): which
//! listing is shown, the Back label a child list gets, a child list's
//! heading, which Retry the notice offers, and why a linked stream is not
//! added.

use crate::{CatalogListingKind, CatalogNotice, CatalogPageFailure, SettingsLine, Text, export};

/// What the shown listing lists: a browsed parent's children, else an exact
/// lookup, else search results, else a tab's own listing.
#[export]
pub fn catalog_listing_kind(children: bool, lookup: bool, search: bool) -> CatalogListingKind {
    if children {
        CatalogListingKind::Children
    } else if lookup {
        CatalogListingKind::Lookup
    } else if search {
        CatalogListingKind::Search
    } else {
        CatalogListingKind::Tab
    }
}

/// The Back label of a child list opened from a listing of `kind`: back to
/// `place` (a child list's heading, or the tab's title) when it is known,
/// otherwise back to the items, the lookup results, the search results or
/// the results.
#[export]
pub fn catalog_back_line(kind: CatalogListingKind, place: Option<String>) -> SettingsLine {
    match (kind, place) {
        (CatalogListingKind::Lookup, _) => SettingsLine::BackToLookupResults,
        (CatalogListingKind::Search, _) => SettingsLine::BackToSearchResults,
        (CatalogListingKind::Children | CatalogListingKind::Tab, Some(place)) => {
            SettingsLine::BackTo { place }
        }
        (CatalogListingKind::Children, None) => SettingsLine::BackToItems,
        (CatalogListingKind::Tab, None) => SettingsLine::BackToResults,
    }
}

/// A child list's heading: the provider's prefix for the item's kind, such as
/// "Videos from", or "Items under", then the item's title.
#[export]
pub fn catalog_child_heading_text(heading_prefix: Option<String>, title: String) -> Text {
    Text::from(format!(
        "{} {title}",
        heading_prefix.as_deref().unwrap_or("Items under")
    ))
}

/// The retry Find streams' notice offers: Retry when the configured streams
/// could not be read; Retry catalog after a temporary, rate-limited or
/// access failure of the shown listing, or a refused input before the
/// catalog's capabilities were read; otherwise none.
#[export]
pub fn catalog_retry_line(
    streams_unreadable: bool,
    failure: Option<CatalogPageFailure>,
    capabilities_known: bool,
) -> Option<SettingsLine> {
    use CatalogPageFailure as F;
    if streams_unreadable {
        return Some(SettingsLine::Retry);
    }
    match failure? {
        F::Temporary | F::RateLimited | F::AccessRequired => Some(SettingsLine::RetryCatalog),
        F::InvalidInput if !capabilities_known => Some(SettingsLine::RetryCatalog),
        _ => None,
    }
}

/// Why a linked stream shown for Add by link cannot be added yet: it is
/// already configured, or the provider has as many streams as it may.
#[export]
pub fn catalog_link_notice(already_configured: bool, at_limit: bool) -> Option<CatalogNotice> {
    if already_configured {
        Some(CatalogNotice::AlreadyConfigured)
    } else if at_limit {
        Some(CatalogNotice::StreamLimit)
    } else {
        None
    }
}

/// Why Add refuses a linked stream: it is already configured, the provider
/// has as many streams as it may, or the stream is another provider's.
#[export]
pub fn catalog_add_refusal(
    already_configured: bool,
    at_limit: bool,
    other_provider: bool,
) -> Option<CatalogNotice> {
    if already_configured {
        Some(CatalogNotice::AlreadyConfigured)
    } else if at_limit {
        Some(CatalogNotice::StreamLimitReached)
    } else if other_provider {
        Some(CatalogNotice::OtherProvider)
    } else {
        None
    }
}
