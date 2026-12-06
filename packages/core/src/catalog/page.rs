//! A listing's pages: merging, deduplication, the result limit, the
//! continuation guards, which failures clear the listing and when the next
//! page is read as the user nears the end of the shown entries (#1179).

use crate::export;

use super::MAX_RESULTS;

/// Pages a rebuild reads before it gives up.
const MAX_REBUILD_PAGES: i32 = 500;

/// A catalog entry's full public identity. Entries with equal keys are the
/// same entry; a listing shows each key once.
///
/// The fields are the provider's own identifiers, compared exactly:
/// `provider` (for example `twitch`), the resource `kind`, its `identity`
/// and its `intent` (`CHANNEL`, `BROADCAST`, `VIDEO` or `COLLECTION`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CatalogResourceKey {
    pub provider: String,
    pub kind: String,
    pub identity: String,
    pub intent: String,
}

/// A rebuild in progress: the shown listing's continuation expired, so its
/// pages are read again from the first until they show more than it did.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CatalogRebuild {
    /// The entries read so far, in order.
    pub keys: Vec<CatalogResourceKey>,
    /// Every continuation the rebuild received.
    pub cursors: Vec<String>,
    /// Pages read.
    pub pages: i32,
}

/// A shown listing. Start from `None` (nothing shown).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CatalogPageState {
    /// The shown entries, in order.
    pub keys: Vec<CatalogResourceKey>,
    /// The continuation for more entries; `None` when the listing is
    /// complete or truncated.
    pub next_cursor: Option<String>,
    /// More entries exist than the listing shows.
    pub truncated: bool,
    /// The rebuild in progress, if any.
    pub rebuild: Option<CatalogRebuild>,
    /// The continuation of the next page being read, after
    /// [`CatalogPageOutcome::Request`]. Nearing the end again requests
    /// nothing until it is answered.
    pub requested: Option<String>,
    /// Why the last request for the next page failed. The next page is not
    /// read automatically again; the end of the listing offers a retry.
    pub failed: Option<CatalogPageFailure>,
}

/// Why a catalog request failed, as the host's adapter reported it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogPageFailure {
    AccessRequired,
    Unsupported,
    NotVerified,
    NotFound,
    RateLimited,
    Temporary,
    InvalidInput,
}

/// One input to a listing.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogPageEvent {
    /// A page answered a request for the listing. `cursor` is the
    /// continuation the request sent: `None` for a new listing's first page,
    /// which replaces the shown entries; otherwise the page adds to them.
    Page {
        cursor: Option<String>,
        keys: Vec<CatalogResourceKey>,
        next_cursor: Option<String>,
    },
    /// A page of a rebuild. `cursor` is the continuation the request sent;
    /// `None` starts the rebuild from the first page. The shown entries stay
    /// until the rebuild lists more of them.
    RebuildPage {
        cursor: Option<String>,
        keys: Vec<CatalogResourceKey>,
        next_cursor: Option<String>,
    },
    /// A catalog request failed. `cursor` is the continuation it sent.
    Failed {
        failure: CatalogPageFailure,
        cursor: Option<String>,
    },
    /// The user is near the end of the shown entries: the last
    /// [`CatalogLimits::near_end_entries`](super::CatalogLimits) entries, or
    /// the end of the listing, are on screen or hold focus.
    NearEnd,
    /// The user chose to retry the failed next page.
    RetryPage,
}

/// Where a listed entry comes from.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogEntrySource {
    /// The entry at `index` of the list before this event: the shown
    /// entries, or during a rebuild the entries rebuilt so far.
    Previous { index: i32 },
    /// The entry at `index` of this event's page.
    Page { index: i32 },
}

/// The result of one [`CatalogPageEvent`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogPageOutcome {
    /// Show these entries, in order. The state holds their keys, the next
    /// continuation and whether results are truncated.
    Listed { entries: Vec<CatalogEntrySource> },
    /// Keep these entries as the rebuild's list so far (nothing new is shown
    /// yet) and request its next page with `cursor`.
    RebuildNext {
        cursor: String,
        entries: Vec<CatalogEntrySource>,
    },
    /// The provider repeated a continuation. The request fails as
    /// temporary; the shown entries stay.
    RepeatedCursor,
    /// The rebuild read its page limit without completing. It fails as
    /// temporary; the shown entries stay.
    PageLimit,
    /// Show the failure; the shown entries stay.
    FailureShown,
    /// Lost access or a refused continuation: clear every listing, Back step
    /// and kept tab listing, then show the failure.
    Cleared,
    /// Read the next page with `cursor`: a page of the listing, or a rebuild
    /// from its first page when the host knows the continuation may have
    /// expired.
    Request { cursor: String },
    /// Nothing to read now: the next page is being read, it failed and waits
    /// for a retry, or the listing has no next page.
    NotRequested,
}

/// A listing after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogPageApplied {
    pub state: CatalogPageState,
    pub outcomes: Vec<CatalogPageOutcome>,
}

fn index(value: usize) -> i32 {
    // Lists hold at most a few hundred entries plus one page.
    i32::try_from(value).unwrap_or(i32::MAX)
}

/// More than the limit, or exactly the limit with another page, is truncated.
fn truncated(count: usize, next_cursor: Option<&String>) -> bool {
    count > MAX_RESULTS || count == MAX_RESULTS && next_cursor.is_some()
}

/// Adds `page` to `keys`. A key already listed keeps its place; with
/// `replace`, its entry becomes the page's (the last read wins), otherwise
/// the first read stays.
fn merge(
    keys: &mut Vec<CatalogResourceKey>,
    sources: &mut Vec<CatalogEntrySource>,
    page: Vec<CatalogResourceKey>,
    replace: bool,
) {
    for (position, key) in page.into_iter().enumerate() {
        let source = CatalogEntrySource::Page {
            index: index(position),
        };
        match keys.iter().position(|existing| *existing == key) {
            Some(found) if replace => sources[found] = source,
            Some(_) => {}
            None => {
                keys.push(key);
                sources.push(source);
            }
        }
    }
}

fn previous(count: usize) -> Vec<CatalogEntrySource> {
    (0..count)
        .map(|position| CatalogEntrySource::Previous {
            index: index(position),
        })
        .collect()
}

fn listed(
    state: &mut CatalogPageState,
    mut keys: Vec<CatalogResourceKey>,
    mut sources: Vec<CatalogEntrySource>,
    next_cursor: Option<String>,
) -> CatalogPageOutcome {
    let truncated = truncated(keys.len(), next_cursor.as_ref());
    keys.truncate(MAX_RESULTS);
    sources.truncate(MAX_RESULTS);
    *state = CatalogPageState {
        keys,
        next_cursor: if truncated { None } else { next_cursor },
        truncated,
        rebuild: None,
        requested: None,
        failed: None,
    };
    CatalogPageOutcome::Listed { entries: sources }
}

fn page(
    state: &mut CatalogPageState,
    cursor: Option<String>,
    page: Vec<CatalogResourceKey>,
    next_cursor: Option<String>,
) -> CatalogPageOutcome {
    // A continuation that leads back to itself would repeat the page forever.
    if next_cursor.is_some() && next_cursor == cursor {
        refused(state);
        return CatalogPageOutcome::RepeatedCursor;
    }
    let (mut keys, mut sources) = if cursor.is_some() {
        // Shown entries are unique already; merging them again keeps the rule
        // exact for any list a host passes.
        let shown = std::mem::take(&mut state.keys);
        let count = shown.len();
        let mut keys = Vec::with_capacity(count + page.len());
        let mut sources = Vec::with_capacity(count + page.len());
        for (position, key) in shown.into_iter().enumerate() {
            if !keys.contains(&key) {
                keys.push(key);
                sources.push(CatalogEntrySource::Previous {
                    index: index(position),
                });
            }
        }
        (keys, sources)
    } else {
        (Vec::new(), Vec::new())
    };
    merge(&mut keys, &mut sources, page, false);
    listed(state, keys, sources, next_cursor)
}

fn rebuild_page(
    state: &mut CatalogPageState,
    cursor: Option<String>,
    page: Vec<CatalogResourceKey>,
    next_cursor: Option<String>,
) -> CatalogPageOutcome {
    let mut rebuild = match (cursor, state.rebuild.take()) {
        (Some(_), Some(rebuild)) => rebuild,
        _ => CatalogRebuild::default(),
    };
    let mut sources = previous(rebuild.keys.len());
    merge(&mut rebuild.keys, &mut sources, page, true);
    if let Some(next) = &next_cursor {
        if rebuild.cursors.contains(next) {
            refused(state);
            return CatalogPageOutcome::RepeatedCursor;
        }
        rebuild.cursors.push(next.clone());
    }
    rebuild.pages = rebuild.pages.saturating_add(1);
    let count = rebuild.keys.len();
    if count > state.keys.len() || truncated(count, next_cursor.as_ref()) {
        return listed(state, rebuild.keys, sources, next_cursor);
    }
    let Some(next) = next_cursor else {
        return listed(state, rebuild.keys, sources, None);
    };
    if rebuild.pages >= MAX_REBUILD_PAGES {
        refused(state);
        return CatalogPageOutcome::PageLimit;
    }
    state.rebuild = Some(rebuild);
    CatalogPageOutcome::RebuildNext {
        cursor: next,
        entries: sources,
    }
}

/// A refused page fails as temporary; a requested next page waits for a
/// retry.
fn refused(state: &mut CatalogPageState) {
    if state.requested.take().is_some() {
        state.failed = Some(CatalogPageFailure::Temporary);
    }
}

fn failed(
    state: &mut CatalogPageState,
    failure: CatalogPageFailure,
    cursor: Option<String>,
) -> CatalogPageOutcome {
    // A rebuild's own continuations are not the shown listing's, so only lost
    // access clears it.
    let rebuilding = state.rebuild.take().is_some();
    let clear = failure == CatalogPageFailure::AccessRequired
        || !rebuilding && cursor.is_some() && failure == CatalogPageFailure::InvalidInput;
    if clear {
        *state = CatalogPageState::default();
        return CatalogPageOutcome::Cleared;
    }
    // The next page failed, directly or while its listing was rebuilt.
    if state.requested.take().is_some() {
        state.failed = Some(failure);
    }
    CatalogPageOutcome::FailureShown
}

/// Whether a failed next page offers a retry: a temporary failure or a rate
/// limit. Other failures need another listing or provider access.
fn retryable(failure: CatalogPageFailure) -> bool {
    matches!(
        failure,
        CatalogPageFailure::Temporary | CatalogPageFailure::RateLimited
    )
}

fn request(state: &mut CatalogPageState, retry: bool) -> CatalogPageOutcome {
    let ready = match state.failed {
        None => !retry,
        Some(failure) => retry && retryable(failure),
    };
    match &state.next_cursor {
        Some(cursor) if ready && state.requested.is_none() && state.rebuild.is_none() => {
            state.failed = None;
            state.requested = Some(cursor.clone());
            CatalogPageOutcome::Request {
                cursor: cursor.clone(),
            }
        }
        _ => CatalogPageOutcome::NotRequested,
    }
}

/// Apply events in order to a listing (`None`: nothing shown) and return its
/// state with one outcome per event.
///
/// Entries are deduplicated by their full key. A listing shows at most 500;
/// more than 500, or exactly 500 with another page, is truncated and offers
/// no continuation. A page whose continuation is the one its request sent,
/// or a rebuild continuation received before, is refused. A failure keeps
/// the shown entries unless access was lost or the provider refused the
/// listing's continuation.
///
/// Nearing the end of a listing with a next page requests it once: until it
/// is answered or fails, nearing the end again requests nothing. A failed
/// next page (including a refused or rebuilt one) is not requested again
/// automatically; a retry requests it when the failure was temporary or a
/// rate limit. The host waits for a rate limit's retry time.
#[export]
pub fn catalog_page_apply(
    state: Option<CatalogPageState>,
    events: Vec<CatalogPageEvent>,
) -> CatalogPageApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            CatalogPageEvent::Page {
                cursor,
                keys,
                next_cursor,
            } => page(&mut state, cursor, keys, next_cursor),
            CatalogPageEvent::RebuildPage {
                cursor,
                keys,
                next_cursor,
            } => rebuild_page(&mut state, cursor, keys, next_cursor),
            CatalogPageEvent::Failed { failure, cursor } => failed(&mut state, failure, cursor),
            CatalogPageEvent::NearEnd => request(&mut state, false),
            CatalogPageEvent::RetryPage => request(&mut state, true),
        })
        .collect();
    CatalogPageApplied { state, outcomes }
}

/// How a listing that reads no further pages ends.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogPageEnd {
    /// Every entry is shown.
    Complete,
    /// The listing shows the result limit; more were withheld.
    Truncated,
}

/// What the end of a shown listing offers, below its last entry.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogPageTail {
    /// No entries: the host shows its empty or reading state.
    Empty,
    /// A next page exists. It is read when the user nears the end.
    More,
    /// The next page is being read.
    Reading,
    /// The next page failed, with a retry when `retry`.
    Failed {
        failure: CatalogPageFailure,
        retry: bool,
    },
    /// No further pages: the end of the listing.
    Ended { end: CatalogPageEnd },
}

/// What the end of a listing shows: the next page's progress or failure, or
/// that the listing is complete or truncated.
#[export]
pub fn catalog_page_tail(state: CatalogPageState) -> CatalogPageTail {
    if let Some(failure) = state.failed {
        return CatalogPageTail::Failed {
            failure,
            retry: retryable(failure),
        };
    }
    if state.requested.is_some() || state.rebuild.is_some() {
        return CatalogPageTail::Reading;
    }
    if state.next_cursor.is_some() {
        return CatalogPageTail::More;
    }
    if state.truncated {
        return CatalogPageTail::Ended {
            end: CatalogPageEnd::Truncated,
        };
    }
    if state.keys.is_empty() {
        return CatalogPageTail::Empty;
    }
    CatalogPageTail::Ended {
        end: CatalogPageEnd::Complete,
    }
}
