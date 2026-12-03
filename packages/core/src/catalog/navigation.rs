//! Moving between listings: child lists, and the tab listings kept for when
//! their tab is chosen again.

use crate::export;

use super::{MAX_CHILD_LISTS, MAX_RETAINED_TABS};

/// What a listing lists.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogListingKind {
    /// A tab's own listing: its collection, or everything the provider lists.
    Tab,
    /// Search results.
    Search,
    /// An exact lookup.
    Lookup,
    /// A browsed parent's children.
    Children,
}

/// The listing shown when the user moves.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogShownListing {
    /// The selected tab, if any.
    pub tab: Option<String>,
    pub kind: CatalogListingKind,
    pub loading: bool,
    pub has_entries: bool,
    /// The kind of the first Back step (the listing the child lists were
    /// opened from), if any.
    pub root: Option<CatalogListingKind>,
}

/// The host's navigation: its Back steps and kept tab listings. Start from
/// `None` (no Back steps, no kept tabs).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CatalogNavigationState {
    /// Child lists open, each a Back step.
    pub child_lists: i32,
    /// Tabs whose listing is kept, least recently kept first.
    pub tabs: Vec<String>,
}

/// One move between listings.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogNavigationEvent {
    /// Open a parent's children from the shown listing.
    OpenChildren,
    /// The user leaves the shown listing for a new one outside the tabs (a
    /// search): keep its tab's listing. Back steps are cleared.
    Leave { shown: CatalogShownListing },
    /// The user chooses a tab.
    SelectTab {
        tab: String,
        shown: CatalogShownListing,
    },
}

/// The result of one [`CatalogNavigationEvent`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogNavigationOutcome {
    /// The shown listing becomes a Back step; load the children.
    ChildrenOpened,
    /// Too many child lists are open: the request is invalid input and
    /// nothing changes.
    TooDeep,
    /// `kept`: keep the shown tab's listing under its tab, as the most
    /// recent. Forget the `evicted` tabs' kept listings (oldest first). Back
    /// steps are cleared.
    Left { kept: bool, evicted: Vec<String> },
    /// The shown tab was chosen again: reload it in place.
    Reload,
    /// Show the chosen tab's kept listing, after keeping the shown tab's
    /// listing as `Left` describes. Back steps are cleared.
    Restore { kept: bool, evicted: Vec<String> },
    /// Load the chosen tab, after keeping the shown tab's listing as `Left`
    /// describes. Back steps are cleared.
    Load { kept: bool, evicted: Vec<String> },
}

/// A navigation after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogNavigationApplied {
    pub state: CatalogNavigationState,
    pub outcomes: Vec<CatalogNavigationOutcome>,
}

/// Keeps the shown tab's root listing: the first Back step under a child
/// list, otherwise the shown listing unless it is still loading with nothing
/// shown. Only a tab's own listing is kept.
fn keep(state: &mut CatalogNavigationState, shown: &CatalogShownListing) -> (bool, Vec<String>) {
    let Some(tab) = &shown.tab else {
        return (false, Vec::new());
    };
    let root = if shown.kind == CatalogListingKind::Children {
        shown.root
    } else if !shown.loading || shown.has_entries {
        Some(shown.kind)
    } else {
        None
    };
    if root != Some(CatalogListingKind::Tab) {
        return (false, Vec::new());
    }
    state.tabs.retain(|kept| kept != tab);
    state.tabs.push(tab.clone());
    let excess = state.tabs.len().saturating_sub(MAX_RETAINED_TABS);
    (true, state.tabs.drain(..excess).collect())
}

/// Apply moves in order to a navigation (`None`: a new one) and return its
/// state with one outcome per event.
///
/// At most 8 child lists stack. Choosing the shown tab again, outside a
/// child list or lookup and when not loading, reloads it. Leaving a tab
/// keeps its listing; the 17 most recently kept are retained.
#[export]
pub fn catalog_navigation_apply(
    state: Option<CatalogNavigationState>,
    events: Vec<CatalogNavigationEvent>,
) -> CatalogNavigationApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            CatalogNavigationEvent::OpenChildren => {
                if usize::try_from(state.child_lists).unwrap_or(0) >= MAX_CHILD_LISTS {
                    CatalogNavigationOutcome::TooDeep
                } else {
                    state.child_lists += 1;
                    CatalogNavigationOutcome::ChildrenOpened
                }
            }
            CatalogNavigationEvent::Leave { shown } => {
                let (kept, evicted) = keep(&mut state, &shown);
                state.child_lists = 0;
                CatalogNavigationOutcome::Left { kept, evicted }
            }
            CatalogNavigationEvent::SelectTab { tab, shown } => {
                if shown.tab.as_ref() == Some(&tab)
                    && !matches!(
                        shown.kind,
                        CatalogListingKind::Children | CatalogListingKind::Lookup
                    )
                    && !shown.loading
                {
                    return CatalogNavigationOutcome::Reload;
                }
                let (kept, evicted) = keep(&mut state, &shown);
                state.child_lists = 0;
                if state.tabs.contains(&tab) {
                    CatalogNavigationOutcome::Restore { kept, evicted }
                } else {
                    CatalogNavigationOutcome::Load { kept, evicted }
                }
            }
        })
        .collect();
    CatalogNavigationApplied { state, outcomes }
}
