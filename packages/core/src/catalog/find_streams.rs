//! Find streams' choices outside paging, with Android's rules
//! (`StreamManagementController.kt` and `StreamManagementScreen.kt`): which
//! listing is shown, the Back label a child list gets, a child list's
//! heading, which Retry the notice offers, and why a linked stream is not
//! added.

use crate::provider::kotlin_space;
use crate::{
    CatalogAccess, CatalogListingKind, CatalogNotice, CatalogPageFailure, MAX_SEARCH_UNITS,
    SettingsLine, Text, export,
};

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
    Text::from(child_heading(heading_prefix.as_deref(), &title))
}

pub(super) fn child_heading(heading_prefix: Option<&str>, title: &str) -> String {
    format!("{} {title}", heading_prefix.unwrap_or("Items under"))
}

/// The retry Find streams' notice offers: Retry when the configured streams
/// could not be read; Retry catalog beside any failure while none of the
/// provider's routes worked (#1709), and after a temporary, rate-limited or
/// access failure of the shown listing, or a refused input before the
/// catalog's capabilities were read; otherwise none.
#[export]
pub fn catalog_retry_line(
    streams_unreadable: bool,
    failure: Option<CatalogPageFailure>,
    capabilities_known: bool,
    no_route: bool,
) -> Option<SettingsLine> {
    use CatalogPageFailure as F;
    if streams_unreadable {
        return Some(SettingsLine::Retry);
    }
    match failure? {
        _ if no_route => Some(SettingsLine::RetryCatalog),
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

/// Find streams' refusal of a list it may not read, before any request
/// (Android's `unavailable`): an unsupported list is unsupported, an
/// unverified one not verified, and any other denial needs access. `None`
/// when the list is available.
#[export]
pub fn catalog_access_failure(access: CatalogAccess) -> Option<CatalogPageFailure> {
    match access {
        CatalogAccess::Available => None,
        CatalogAccess::Unsupported => Some(CatalogPageFailure::Unsupported),
        CatalogAccess::NotVerified => Some(CatalogPageFailure::NotVerified),
        CatalogAccess::AuthorizationRequired
        | CatalogAccess::ReconnectRequired
        | CatalogAccess::ScopeRequired => Some(CatalogPageFailure::AccessRequired),
    }
}

/// The access of the list a Find streams query reads (Android's `access`):
/// not verified until the catalog's capabilities are known; once they are,
/// `access` is the access the capabilities give the list (a parent's child
/// list, a collection, search or the browse list), and a list they do not
/// name is unsupported.
#[export]
pub fn catalog_listing_access(
    capabilities_known: bool,
    access: Option<CatalogAccess>,
) -> CatalogAccess {
    if !capabilities_known {
        CatalogAccess::NotVerified
    } else {
        access.unwrap_or(CatalogAccess::Unsupported)
    }
}

/// What Find streams knows when the user asks it to retry.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CatalogRetryState {
    /// A listing is being read, or the configured streams are being saved.
    pub busy: bool,
    /// The shown failure's retry time has not been reached.
    pub waiting: bool,
    /// The configured streams were read.
    pub streams_read: bool,
    /// The configured streams could not be read.
    pub streams_unreadable: bool,
    /// The failure interrupted a configured stream's refresh.
    pub refresh_failed: bool,
    /// The catalog's capabilities are known.
    pub capabilities_known: bool,
    /// The failure interrupted a link lookup shown as the listing.
    pub lookup_failed: bool,
    /// The shown listing's next page failed.
    pub page_failed: bool,
    /// The shown listing has a next page whose continuation another catalog
    /// call may have discarded.
    pub continuation_stale: bool,
    /// None of the provider's routes worked when last tried (#1709).
    pub no_route: bool,
}

/// What Retry does.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogRetryAction {
    /// Look for a working route of the provider again, then load (#1709).
    FindRoute,
    /// Read the configured streams and the catalog's capabilities again, then
    /// the shown listing.
    Load,
    /// Refresh the configured stream again.
    Refresh,
    /// Look the link up again.
    Lookup,
    /// Read the failed next page again.
    RetryPage,
    /// Read the next page, rebuilding the listing from its first page.
    NextPage,
    /// Read the shown listing again.
    Reload,
}

/// What Retry does (Android's `retry`), in this order: nothing while busy or
/// before the retry time; load everything again when the configured streams
/// are unread or unreadable; look for a working route when none worked; the
/// interrupted refresh; load again without capabilities; the interrupted
/// lookup; the failed next page; the next page of a listing whose
/// continuation may be discarded; otherwise the shown listing again.
#[export]
pub fn catalog_retry_action(state: CatalogRetryState) -> Option<CatalogRetryAction> {
    use CatalogRetryAction as A;
    Some(if state.busy || state.waiting {
        return None;
    } else if state.streams_unreadable || !state.streams_read {
        A::Load
    } else if state.no_route {
        A::FindRoute
    } else if state.refresh_failed {
        A::Refresh
    } else if !state.capabilities_known {
        A::Load
    } else if state.lookup_failed {
        A::Lookup
    } else if state.page_failed {
        A::RetryPage
    } else if state.continuation_stale {
        A::NextPage
    } else {
        A::Reload
    })
}

/// Find streams' search field, as the user submits it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum CatalogSearchInput {
    /// Empty or only white space; Search stays unavailable.
    Blank,
    /// Refused: longer than the search limit, or holding a control character.
    Refused,
    /// The search to send, trimmed.
    Search { text: String },
}

/// Find streams' search (Android's `search` and its `CatalogQuery`): the
/// field's text trimmed of white space as Kotlin trims it; then up to
/// [`CatalogLimits::search_units`] UTF-16 units without a control character.
#[export]
pub fn catalog_search_input(text: String) -> CatalogSearchInput {
    let trimmed = text.trim_matches(kotlin_space);
    if trimmed.is_empty() {
        CatalogSearchInput::Blank
    } else if trimmed.encode_utf16().count() > MAX_SEARCH_UNITS
        || trimmed.chars().any(char::is_control)
    {
        CatalogSearchInput::Refused
    } else {
        CatalogSearchInput::Search {
            text: trimmed.to_owned(),
        }
    }
}
