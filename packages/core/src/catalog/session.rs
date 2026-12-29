//! The Find streams session (#1555): Android's `StreamManagementController`
//! as one sans-IO machine, so every host keeps only its reads, writes and
//! rendering.
//!
//! The session holds the shown listing and its entries, the Back steps and
//! kept tab listings, the listings whose continuation may be discarded, the
//! rebuild of such a listing, the link dialog, the configured streams'
//! summary, the background replay-length requests (#672, #713) and which
//! actions are allowed while something reads or saves.
//!
//! The host starts a session with [`find_streams_start`], passes each user
//! action and each I/O result to [`find_streams_next`], keeps the returned
//! state, renders it and carries out the returned effects in order:
//!
//! - Every read or lookup effect (`ReadStreams`, `ReadCapabilities`,
//!   `Browse`, `Lookup`, `Refresh`) is answered exactly once with
//!   [`FindStreamsEvent::Answer`] and its `call`, `Cancelled` when the host
//!   stopped it after [`FindStreamsEffect::Cancel`]. Answers that are no
//!   longer current are ignored.
//! - A host whose page tries the provider's routes tells the session with
//!   [`FindStreamsEvent::NoRoute`] that none worked. Only then does Retry ask
//!   for [`FindStreamsEffect::FindRoute`], answered like a read with
//!   [`FindStreamsAnswer::Route`] (#1709).
//! - `Write` is answered with [`FindStreamsEvent::Written`],
//!   `ReadLengths` with [`FindStreamsEvent::LengthsAnswered`] and
//!   `StoreLengths` with [`FindStreamsEvent::LengthsStored`].
//! - `LookUpLengths` is answered at once, before any other event, with
//!   [`FindStreamsEvent::KnownLengths`]: the lengths the host's replay-length
//!   cache knows for those keys.
//! - A host whose configured streams can change elsewhere, such as the web
//!   app's provider screen, passes them with
//!   [`FindStreamsEvent::StreamsChanged`]. Changed capabilities are read
//!   again with [`FindStreamsEvent::Load`], as Android's controller does.

use crate::{
    CatalogAccess, CatalogBroadcastTimes, CatalogNotice, SettingsLine, StreamAvailability, export,
};

use super::find_streams::child_heading;
use super::{
    CatalogEntrySource, CatalogListingKind, CatalogNavigationEvent, CatalogNavigationOutcome,
    CatalogNavigationState, CatalogPageEvent, CatalogPageFailure, CatalogPageOutcome,
    CatalogPageState, CatalogResourceKey, CatalogRetryAction, CatalogRetryState,
    CatalogSearchInput, CatalogShownListing, ReplayLength, ReplayLengthCandidate,
    ReplayLengthOutcome, ReplayLengthRetry, catalog_access_failure, catalog_add_refusal,
    catalog_back_line, catalog_listing_access, catalog_listing_kind, catalog_navigation_apply,
    catalog_page_apply, catalog_retry_action, catalog_search_input, replay_length_accepted,
    replay_length_finish, replay_length_next,
};

/// A listed catalog entry: its identity and what its row shows.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsEntry {
    pub key: CatalogResourceKey,
    pub title: String,
    pub availability: StreamAvailability,
    pub scheduled_start_ms: Option<i64>,
    /// Display length; a known real replay length replaces a listed span.
    pub duration_seconds: Option<i64>,
    /// A listed broadcast's times, for its row (#1754); a saved stream keeps
    /// only their start, as its scheduled start ([`catalog_scheduled_start`]).
    pub broadcast_times: Option<CatalogBroadcastTimes>,
}

/// An entry's scheduled start, which a saved stream and the provider-data
/// store keep (#2028): its own, else the start of its broadcast times, as
/// ABEMA's schedule states a slot's start only as its times. Times that do
/// not span forward give none, as its details line leaves them out.
pub fn catalog_scheduled_start(
    scheduled_start_ms: Option<i64>,
    broadcast_times: Option<CatalogBroadcastTimes>,
) -> Option<i64> {
    scheduled_start_ms.or(broadcast_times
        .filter(|times| times.start_epoch_ms < times.end_epoch_ms)
        .map(|times| times.start_epoch_ms))
}

/// A field of a stream's metadata that a refresh can leave unread (#1990);
/// every refresh reads the title. The host saves the refresh by the shared
/// model's merge rule (`stream_merge_read`), which keeps an unread field.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FindStreamsField {
    Availability,
    ScheduledStart,
    Duration,
}

/// A configured stream of the session's provider instance.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsStream {
    pub id: String,
    /// The provider instance it belongs to.
    pub instance: String,
    pub entry: FindStreamsEntry,
    /// A broadcast's saved real replay length (#713).
    pub replay_length_seconds: Option<i64>,
}

/// A collection tab the catalog offers.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsCollection {
    pub id: String,
    pub title: String,
    pub access: CatalogAccess,
}

/// A kind of entry whose children can be listed, with the access its child
/// list has now (an aggregate denial already applied).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsChildren {
    pub kind: String,
    pub intent: String,
    pub access: CatalogAccess,
    /// Its child list's heading prefix, such as "Episodes from".
    pub heading_prefix: String,
}

/// What the provider catalog offers, as its adapter read it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsCapabilities {
    pub browse: CatalogAccess,
    pub search: CatalogAccess,
    pub lookup: CatalogAccess,
    pub refresh: CatalogAccess,
    pub collections: Vec<FindStreamsCollection>,
    pub children: Vec<FindStreamsChildren>,
    /// The browse list's title.
    pub browse_title: String,
    /// The collection listed first; `None` for the browse list.
    pub initial_collection: Option<String>,
}

/// A listing a session reads: the browse list (nothing set), a collection,
/// a search or a parent's children (one of its groups, newest first when
/// `newest`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FindStreamsQuery {
    pub collection: Option<String>,
    pub search: Option<String>,
    pub parent: Option<CatalogResourceKey>,
    pub newest: bool,
    pub group: Option<String>,
}

/// A failed request as the provider reported it, with when it may be tried
/// again.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FindStreamsFailure {
    pub failure: CatalogPageFailure,
    pub retry_at_ms: Option<i64>,
}

/// One of a parent's provider groups (#622).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsGroup {
    pub id: String,
    pub title: String,
}

/// A listing: the shown one, a Back step or a kept tab listing.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FindStreamsListing {
    /// Its context: a host keeps its scroll position under this.
    pub id: i64,
    pub query: FindStreamsQuery,
    /// The exact lookup input it shows the result of.
    pub lookup: Option<String>,
    pub entries: Vec<FindStreamsEntry>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
    /// The next page being read as the user nears the end (#1179).
    pub requested: Option<String>,
    /// Why the last next page failed.
    pub page_failure: Option<CatalogPageFailure>,
    /// The failure the listing shows.
    pub failure: Option<FindStreamsFailure>,
    /// A child list's heading, its parent's title when known, and its Back
    /// label.
    pub heading: Option<String>,
    pub title: Option<String>,
    pub back_label: Option<SettingsLine>,
    /// A parent's provider groups and the one listed.
    pub groups: Vec<FindStreamsGroup>,
    pub group: Option<String>,
}

/// A tab's kept listing.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsRoot {
    pub tab: String,
    pub listing: FindStreamsListing,
}

/// The Add link dialog.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FindStreamsLink {
    pub loading: bool,
    pub entry: Option<FindStreamsEntry>,
    pub failure: Option<FindStreamsFailure>,
    pub notice: Option<CatalogNotice>,
    pub saving: bool,
}

/// What a running read does.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FindStreamsStep {
    /// Looking for a working route again; `failure` is shown again when none
    /// works.
    Route { failure: Option<FindStreamsFailure> },
    /// Reading the configured streams, then the capabilities; `reload` is
    /// listed unless this is the session's first listing.
    Streams { reload: FindStreamsQuery },
    /// Reading the capabilities; `reload` is listed unless this is the
    /// session's first listing.
    Capabilities { reload: FindStreamsQuery },
    /// Reading a listing's first page.
    FirstPage,
    /// Reading the shown listing's next page.
    Page { cursor: String },
    /// Reading the shown listing again from its first page because its
    /// continuation may be discarded: `cursor` was sent, `paging` and
    /// `rebuilt` hold what was read before.
    Rebuild {
        cursor: Option<String>,
        paging: CatalogPageState,
        rebuilt: Vec<FindStreamsEntry>,
    },
    /// Looking up an exact link.
    Lookup,
    /// Reading a configured stream's metadata again.
    Refresh { id: String, key: CatalogResourceKey },
}

/// The running read.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsRead {
    pub call: i64,
    pub step: FindStreamsStep,
}

/// A write of the configured streams.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FindStreamsWrite {
    Add {
        entry: FindStreamsEntry,
    },
    Remove {
        id: String,
    },
    Move {
        id: String,
        delta: i32,
    },
    Reorder {
        ids: Vec<String>,
    },
    /// Save a refreshed stream's metadata; `unread` names the fields the
    /// refresh did not read.
    Refresh {
        id: String,
        entry: FindStreamsEntry,
        unread: Vec<FindStreamsField>,
    },
}

/// The write being saved.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsWriting {
    pub mutation: i64,
    /// The refreshed stream it saves.
    pub refresh: Option<String>,
    /// The link dialog it adds from.
    pub link: Option<i64>,
}

/// A replay-length request.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsLengthRequest {
    pub run: i64,
    /// It asks for configured streams rather than the shown listing.
    pub configured: bool,
    pub keys: Vec<CatalogResourceKey>,
}

/// Why known lengths were looked up.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FindStreamsLengthLookup {
    /// To save configured streams' lengths.
    Store,
    /// To show and request lengths, then save.
    Fetch,
}

/// Replay lengths (#672, #713): a browsed collection's listed broadcasts are
/// asked a page at a time, then configured broadcasts without a saved length,
/// once per session.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FindStreamsLengths {
    /// Broadcasts of the shown listing already asked for.
    pub listed: Vec<CatalogResourceKey>,
    /// Configured broadcasts already asked for.
    pub configured: Vec<CatalogResourceKey>,
    pub run: i64,
    /// The running request's run.
    pub active: Option<i64>,
    /// Requests not yet answered.
    pub requests: Vec<FindStreamsLengthRequest>,
    /// A lookup of known lengths not yet answered.
    pub lookup: Option<FindStreamsLengthLookup>,
    /// Lengths are being saved, and must be saved again after.
    pub storing: bool,
    pub store_again: bool,
}

/// A session's fixed parts.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsSetup {
    /// The catalog's provider, as entry keys name it.
    pub provider: String,
    /// The provider instance whose streams are configured.
    pub instance: String,
    /// The browse list's tab.
    pub all_tab: String,
    /// The most streams an instance may have.
    pub max_streams: i32,
    /// The first privacy revision and listing context; later ones count up.
    pub privacy: i64,
    pub context: i64,
}

/// A Find streams session.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsState {
    pub setup: FindStreamsSetup,
    pub closed: bool,
    /// The configured streams, once read.
    pub streams: Option<Vec<FindStreamsStream>>,
    /// The configured streams could not be read; nothing may change.
    pub streams_unreadable: bool,
    /// None of the provider's routes worked when last tried, so nothing can
    /// be listed until Retry finds one (#1709).
    pub no_route: bool,
    pub capabilities: Option<FindStreamsCapabilities>,
    pub loading: bool,
    pub saving: bool,
    pub notice: Option<CatalogNotice>,
    /// Changes whenever drafts and private results must be forgotten.
    pub privacy: i64,
    pub shown: FindStreamsListing,
    /// The chosen tab; none for search or lookup results.
    pub tab: Option<String>,
    /// Back steps, innermost last.
    pub parents: Vec<FindStreamsListing>,
    /// Kept tab listings, least recently kept first.
    pub roots: Vec<FindStreamsRoot>,
    /// Listings whose continuation may be discarded: another catalog call
    /// ran since their last page.
    pub stale: Vec<i64>,
    /// The configured stream a failed refresh read.
    pub last_refresh: Option<String>,
    pub initial_chosen: bool,
    /// The last listing context given out.
    pub contexts: i64,
    /// The last call given out, and the catalog calls under way.
    pub calls: i64,
    pub foreground: Vec<i64>,
    pub read: Option<FindStreamsRead>,
    pub link: Option<FindStreamsLink>,
    pub link_revision: i64,
    pub link_call: Option<i64>,
    pub mutation: i64,
    pub writing: Option<FindStreamsWriting>,
    pub lengths: FindStreamsLengths,
}

/// A read's result.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FindStreamsAnswer {
    /// Whether a route works.
    Route {
        found: bool,
    },
    Streams {
        streams: Vec<FindStreamsStream>,
    },
    /// The configured streams could not be read.
    Unreadable,
    Capabilities {
        capabilities: FindStreamsCapabilities,
    },
    /// A listing page: its entries (all the session's provider's), the next
    /// continuation and a parent's groups.
    Page {
        entries: Vec<FindStreamsEntry>,
        next_cursor: Option<String>,
        groups: Vec<FindStreamsGroup>,
        group: Option<String>,
    },
    /// A lookup's entry.
    Entry {
        entry: FindStreamsEntry,
    },
    /// A refresh's entry; `unread` names the fields the refresh did not
    /// read (#1990).
    Refreshed {
        entry: FindStreamsEntry,
        unread: Vec<FindStreamsField>,
    },
    /// The request failed; a thrown error is temporary.
    Failed {
        failure: CatalogPageFailure,
        retry_at_ms: Option<i64>,
    },
    /// The host stopped it.
    Cancelled,
}

/// A replay-length request's result.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FindStreamsLengthAnswer {
    Read {
        lengths: Vec<ReplayLength>,
    },
    Failed {
        failure: CatalogPageFailure,
    },
    /// It never reached the provider.
    NotSent,
}

/// A user action or an I/O result.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FindStreamsEvent {
    /// None of the provider's routes worked as its page opened; passed before
    /// [`FindStreamsEvent::Load`].
    NoRoute,
    /// Read the configured streams and the capabilities, then list.
    Load,
    /// Choose a tab: the browse list's or a collection's.
    SelectTab {
        tab: String,
    },
    Search {
        text: String,
    },
    /// Browse a listed or configured entry's children.
    Children {
        key: CatalogResourceKey,
    },
    /// List another of the browsed parent's groups.
    ChildGroup {
        group: String,
    },
    Back,
    /// The user nears the end of the shown entries.
    NearEnd,
    RetryPage {
        now_ms: i64,
    },
    Retry {
        now_ms: i64,
    },
    /// Look up an exact link; `valid` when the input is a link.
    Lookup {
        input: String,
        valid: bool,
    },
    /// Show a shared entry; `accepted` when shown.
    Preview {
        entry: FindStreamsEntry,
    },
    OpenLink,
    DismissLink,
    EditLink,
    /// Resolve the link dialog's input: the link, or `None` when refused.
    ResolveLink {
        link: Option<String>,
        now_ms: i64,
    },
    AddLink,
    Refresh {
        id: String,
        now_ms: i64,
    },
    Add {
        entry: FindStreamsEntry,
    },
    Remove {
        id: String,
    },
    Move {
        id: String,
        delta: i32,
    },
    Reorder {
        ids: Vec<String>,
    },
    Answer {
        call: i64,
        answer: FindStreamsAnswer,
    },
    /// A write ended: the configured streams it saved, or `None` when it
    /// failed.
    Written {
        mutation: i64,
        streams: Option<Vec<FindStreamsStream>>,
    },
    KnownLengths {
        lengths: Vec<ReplayLength>,
    },
    LengthsAnswered {
        run: i64,
        answer: FindStreamsLengthAnswer,
    },
    /// Saving lengths ended: the configured streams saved, or `None`.
    LengthsStored {
        saved: Option<Vec<FindStreamsStream>>,
    },
    /// The configured streams changed outside the session, such as on
    /// another screen; ignored until the session has read them.
    StreamsChanged {
        streams: Vec<FindStreamsStream>,
    },
    Close,
}

/// A configured stream's saved real length.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsStreamLength {
    pub id: String,
    pub seconds: i64,
}

/// What the host does.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FindStreamsEffect {
    /// Try the provider's saved routes again, in their order. The reads that
    /// follow use the one that works.
    FindRoute {
        call: i64,
    },
    /// Wait for accepted writes, then read the configured streams.
    ReadStreams {
        call: i64,
    },
    ReadCapabilities {
        call: i64,
    },
    Browse {
        call: i64,
        query: FindStreamsQuery,
        cursor: Option<String>,
    },
    Lookup {
        call: i64,
        input: String,
    },
    Refresh {
        call: i64,
        key: CatalogResourceKey,
    },
    /// Stop a read; answer it `Cancelled` unless it already ended.
    Cancel {
        call: i64,
    },
    /// Save a write. `length_of`: a broadcast whose known real length is
    /// saved with it.
    Write {
        mutation: i64,
        write: FindStreamsWrite,
        length_of: Option<CatalogResourceKey>,
    },
    /// Answer at once with the known lengths of these keys.
    LookUpLengths {
        keys: Vec<CatalogResourceKey>,
    },
    ReadLengths {
        run: i64,
        keys: Vec<CatalogResourceKey>,
    },
    /// End the running length request early.
    CancelLengths,
    /// Keep these lengths in the replay-length cache.
    CacheLengths {
        lengths: Vec<ReplayLength>,
    },
    /// Save configured broadcasts' known lengths, in the background.
    StoreLengths {
        lengths: Vec<ReplayLength>,
    },
    /// Show these configured streams with their saved lengths.
    StreamLengths {
        lengths: Vec<FindStreamsStreamLength>,
    },
}

/// A session after one event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindStreamsUpdate {
    pub state: FindStreamsState,
    pub effects: Vec<FindStreamsEffect>,
    /// Back returned to a Back step, a preview was shown, a write started,
    /// or an answer was current.
    pub accepted: bool,
}

/// A new session, before it loads.
#[export]
pub fn find_streams_start(setup: FindStreamsSetup) -> FindStreamsState {
    FindStreamsState {
        closed: false,
        streams: None,
        streams_unreadable: false,
        no_route: false,
        capabilities: None,
        loading: false,
        saving: false,
        notice: None,
        privacy: setup.privacy,
        shown: FindStreamsListing {
            id: setup.context,
            ..FindStreamsListing::default()
        },
        tab: None,
        parents: Vec::new(),
        roots: Vec::new(),
        stale: Vec::new(),
        last_refresh: None,
        initial_chosen: false,
        contexts: setup.context,
        calls: 0,
        foreground: Vec::new(),
        read: None,
        link: None,
        link_revision: 0,
        link_call: None,
        mutation: 0,
        writing: None,
        lengths: FindStreamsLengths::default(),
        setup,
    }
}

const INVALID: FindStreamsFailure = FindStreamsFailure {
    failure: CatalogPageFailure::InvalidInput,
    retry_at_ms: None,
};
const TEMPORARY: FindStreamsFailure = FindStreamsFailure {
    failure: CatalogPageFailure::Temporary,
    retry_at_ms: None,
};

fn failure(failure: CatalogPageFailure) -> FindStreamsFailure {
    FindStreamsFailure {
        failure,
        retry_at_ms: None,
    }
}

/// One event's work on a session.
struct Session {
    s: FindStreamsState,
    effects: Vec<FindStreamsEffect>,
    accepted: bool,
}

fn len(value: usize) -> i32 {
    i32::try_from(value).unwrap_or(i32::MAX)
}

fn kind(listing: &FindStreamsListing) -> CatalogListingKind {
    catalog_listing_kind(
        listing.query.parent.is_some(),
        listing.lookup.is_some(),
        listing.query.search.is_some(),
    )
}

fn resolve(
    sources: &[CatalogEntrySource],
    previous: &[FindStreamsEntry],
    page: &[FindStreamsEntry],
) -> Vec<FindStreamsEntry> {
    let at = |list: &[FindStreamsEntry], index: i32| {
        list[usize::try_from(index).unwrap_or_default()].clone()
    };
    sources
        .iter()
        .map(|source| match *source {
            CatalogEntrySource::Previous { index } => at(previous, index),
            CatalogEntrySource::Page { index } => at(page, index),
        })
        .collect()
}

fn keys(entries: &[FindStreamsEntry]) -> Vec<CatalogResourceKey> {
    entries.iter().map(|entry| entry.key.clone()).collect()
}

fn page(
    state: CatalogPageState,
    event: CatalogPageEvent,
) -> (CatalogPageState, CatalogPageOutcome) {
    let mut applied = catalog_page_apply(Some(state), vec![event]);
    let outcome = applied.outcomes.remove(0);
    (applied.state, outcome)
}

/// Whether a failure clears discovery: lost access, or a refused
/// continuation of the shown listing.
fn clears(failure: CatalogPageFailure, cursor: Option<String>) -> bool {
    page(
        CatalogPageState::default(),
        CatalogPageEvent::Failed { failure, cursor },
    )
    .1 == CatalogPageOutcome::Cleared
}

fn waiting(failure: Option<&FindStreamsFailure>, now_ms: i64) -> bool {
    failure
        .and_then(|failure| failure.retry_at_ms)
        .is_some_and(|at| now_ms < at)
}

impl Session {
    fn paging(&self) -> CatalogPageState {
        let shown = &self.s.shown;
        CatalogPageState {
            keys: keys(&shown.entries),
            next_cursor: shown.next_cursor.clone(),
            truncated: shown.truncated,
            rebuild: None,
            requested: shown.requested.clone(),
            failed: shown.page_failure,
        }
    }

    fn set_paging(&mut self, paging: &CatalogPageState) {
        let shown = &mut self.s.shown;
        shown.next_cursor.clone_from(&paging.next_cursor);
        shown.truncated = paging.truncated;
        shown.requested.clone_from(&paging.requested);
        shown.page_failure = paging.failed;
    }

    fn clear_listing(&mut self) {
        let shown = &mut self.s.shown;
        shown.entries.clear();
        shown.next_cursor = None;
        shown.requested = None;
        shown.page_failure = None;
        shown.truncated = false;
    }

    /// Writes, Back steps and catalog reads wait while the configured
    /// streams are unread or unreadable.
    fn blocked(&self) -> bool {
        self.s.closed || self.s.streams.is_none() || self.s.streams_unreadable
    }

    fn call(&mut self) -> i64 {
        self.s.calls += 1;
        self.s.calls
    }

    fn live(&self) -> Vec<i64> {
        let mut ids = vec![self.s.shown.id];
        for id in self
            .s
            .roots
            .iter()
            .map(|root| root.listing.id)
            .chain(self.s.parents.iter().map(|parent| parent.id))
        {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        ids
    }

    /// A catalog call: it ends a running length request, and the provider
    /// may discard every shown or kept listing's continuation.
    fn catalog_call(&mut self) -> i64 {
        let call = self.call();
        self.s.foreground.push(call);
        self.stop_lengths();
        self.s.stale = self.live();
        call
    }

    fn stop_lengths(&mut self) {
        self.s.lengths.run += 1;
        if self.s.lengths.active.take().is_some() {
            self.effects.push(FindStreamsEffect::CancelLengths);
        }
    }

    fn cancel_browse(&mut self) {
        if let Some(read) = self.s.read.take() {
            self.effects
                .push(FindStreamsEffect::Cancel { call: read.call });
        }
        self.stop_lengths();
    }

    fn cancel_link(&mut self) {
        self.s.link_revision += 1;
        if let Some(call) = self.s.link_call.take() {
            self.effects.push(FindStreamsEffect::Cancel { call });
        }
    }

    fn new_context(&mut self) -> i64 {
        self.s.contexts += 1;
        self.s.contexts
    }

    fn reset_navigation(&mut self, clear_roots: bool) {
        self.s.parents.clear();
        if clear_roots {
            self.s.roots.clear();
            self.s.stale.clear();
        }
        let id = self.new_context();
        let shown = &mut self.s.shown;
        shown.id = id;
        shown.heading = None;
        shown.title = None;
        shown.back_label = None;
        shown.groups.clear();
        shown.group = None;
    }

    fn access(&self, query: &FindStreamsQuery) -> CatalogAccess {
        let capabilities = self.s.capabilities.as_ref();
        let listed = capabilities.and_then(|capabilities| {
            if let Some(parent) = &query.parent {
                self.children_for(parent).map(|children| children.access)
            } else if let Some(id) = &query.collection {
                let mut matching = capabilities
                    .collections
                    .iter()
                    .filter(|collection| &collection.id == id);
                match (matching.next(), matching.next()) {
                    (Some(collection), None) => Some(collection.access),
                    _ => None,
                }
            } else if query.search.is_some() {
                Some(capabilities.search)
            } else {
                Some(capabilities.browse)
            }
        });
        catalog_listing_access(capabilities.is_some(), listed)
    }

    fn children_for(&self, key: &CatalogResourceKey) -> Option<&FindStreamsChildren> {
        if key.provider != self.s.setup.provider {
            return None;
        }
        let mut matching = self
            .s
            .capabilities
            .as_ref()?
            .children
            .iter()
            .filter(|children| children.kind == key.kind && children.intent == key.intent);
        match (matching.next(), matching.next()) {
            (Some(children), None) => Some(children),
            _ => None,
        }
    }

    fn lookup_access(&self) -> CatalogAccess {
        self.s
            .capabilities
            .as_ref()
            .map_or(CatalogAccess::NotVerified, |capabilities| {
                capabilities.lookup
            })
    }

    fn shown_listing(&self) -> CatalogShownListing {
        CatalogShownListing {
            tab: self.s.tab.clone(),
            kind: kind(&self.s.shown),
            loading: self.s.loading,
            has_entries: !self.s.shown.entries.is_empty(),
            root: self.s.parents.first().map(kind),
        }
    }

    fn navigate(&self, event: CatalogNavigationEvent) -> CatalogNavigationOutcome {
        let state = CatalogNavigationState {
            child_lists: len(self.s.parents.len()),
            tabs: self.s.roots.iter().map(|root| root.tab.clone()).collect(),
        };
        catalog_navigation_apply(Some(state), vec![event])
            .outcomes
            .remove(0)
    }

    /// Keeps the shown tab's root listing as navigation decided: the first
    /// Back step under a child list, otherwise the shown listing.
    fn keep_root(&mut self, kept: bool, evicted: &[String]) {
        if kept && let Some(tab) = self.s.tab.clone() {
            let root = if self.s.shown.query.parent.is_some() {
                self.s.parents.first().cloned()
            } else {
                Some(self.s.shown.clone())
            };
            if let Some(listing) = root {
                self.s.roots.retain(|root| root.tab != tab);
                self.s.roots.push(FindStreamsRoot { tab, listing });
            }
        }
        self.s.roots.retain(|root| !evicted.contains(&root.tab));
    }

    fn clear_discovery(
        &mut self,
        shown: FindStreamsFailure,
        keep_capabilities: bool,
        keep_link: bool,
    ) {
        self.s.shown.lookup = None;
        self.s.last_refresh = None;
        if !keep_link {
            self.cancel_link();
        }
        self.reset_navigation(true);
        self.clear_listing();
        self.s.shown.query = FindStreamsQuery {
            collection: self.s.shown.query.collection.take(),
            ..FindStreamsQuery::default()
        };
        if !keep_capabilities {
            self.s.capabilities = None;
        }
        self.s.shown.failure = Some(shown);
        self.s.loading = false;
        self.s.privacy += 1;
        if !keep_link {
            self.s.link = None;
        }
    }

    fn failed(
        &mut self,
        shown: FindStreamsFailure,
        keep_capabilities: bool,
        cursor: Option<String>,
    ) {
        if clears(shown.failure, cursor) {
            self.clear_discovery(shown, keep_capabilities, false);
        } else {
            self.s.shown.failure = Some(shown);
        }
    }

    /// The next page failed, directly or while its listing was rebuilt
    /// (`paging`): its rows stay and it waits for a retry, unless the failure
    /// clears discovery.
    fn page_failed(
        &mut self,
        shown: FindStreamsFailure,
        keep_capabilities: bool,
        cursor: Option<String>,
        paging: Option<CatalogPageState>,
    ) {
        let paging = paging.unwrap_or_else(|| self.paging());
        let (applied, outcome) = page(
            paging,
            CatalogPageEvent::Failed {
                failure: shown.failure,
                cursor,
            },
        );
        if outcome == CatalogPageOutcome::Cleared {
            self.clear_discovery(shown, keep_capabilities, false);
        } else {
            self.s.shown.failure = Some(shown);
            self.s.shown.requested = applied.requested;
            self.s.shown.page_failure = applied.failed;
        }
    }

    // Replay lengths.

    fn episodes(&self) -> bool {
        self.s
            .shown
            .query
            .parent
            .as_ref()
            .is_some_and(|parent| parent.intent == "COLLECTION")
    }

    fn fetch_lengths(&mut self) {
        if self.s.closed || !self.s.foreground.is_empty() || self.s.loading {
            return;
        }
        self.s.lengths.lookup = Some(FindStreamsLengthLookup::Fetch);
    }

    fn store_lengths(&mut self) {
        if self.s.lengths.lookup.is_none() {
            self.s.lengths.lookup = Some(FindStreamsLengthLookup::Store);
        }
    }

    fn lacking(&self) -> Vec<&FindStreamsStream> {
        self.s
            .streams
            .iter()
            .flatten()
            .filter(|stream| stream.replay_length_seconds.is_none())
            .collect()
    }

    fn look_up_lengths(&mut self) {
        let Some(purpose) = self.s.lengths.lookup else {
            return;
        };
        let mut keys = Vec::new();
        if purpose == FindStreamsLengthLookup::Fetch && self.episodes() {
            keys.extend(self.s.shown.entries.iter().map(|entry| entry.key.clone()));
        }
        keys.extend(
            self.lacking()
                .into_iter()
                .map(|stream| stream.entry.key.clone()),
        );
        let mut unique: Vec<CatalogResourceKey> = Vec::with_capacity(keys.len());
        for key in keys {
            if !unique.contains(&key) {
                unique.push(key);
            }
        }
        self.effects
            .push(FindStreamsEffect::LookUpLengths { keys: unique });
    }

    fn known_lengths(&mut self, known: &[ReplayLength]) {
        let Some(purpose) = self.s.lengths.lookup.take() else {
            return;
        };
        if self.s.closed {
            return;
        }
        let length = |key: &CatalogResourceKey| {
            known
                .iter()
                .find(|length| &length.key == key)
                .map(|length| length.seconds)
        };
        let fetch = purpose == FindStreamsLengthLookup::Fetch;
        let episodes = self.episodes();
        if fetch && episodes {
            for entry in &mut self.s.shown.entries {
                if let Some(seconds) = length(&entry.key) {
                    entry.duration_seconds = Some(seconds);
                }
            }
        }
        self.save_known(&length);
        if !fetch
            || !self.s.foreground.is_empty()
            || self.s.loading
            || self.s.lengths.active.is_some()
        {
            return;
        }
        let candidates = |entries: Vec<&FindStreamsEntry>, tried: &[CatalogResourceKey]| {
            entries
                .into_iter()
                .map(|entry| ReplayLengthCandidate {
                    key: entry.key.clone(),
                    known: length(&entry.key).is_some(),
                    tried: tried.contains(&entry.key),
                })
                .collect::<Vec<_>>()
        };
        let chosen = |candidates: Vec<ReplayLengthCandidate>| {
            replay_length_next(candidates.clone())
                .into_iter()
                .map(|index| {
                    candidates[usize::try_from(index).unwrap_or_default()]
                        .key
                        .clone()
                })
                .collect::<Vec<_>>()
        };
        let listed = if episodes {
            chosen(candidates(
                self.s.shown.entries.iter().collect(),
                &self.s.lengths.listed,
            ))
        } else {
            Vec::new()
        };
        let configured = listed.is_empty() && !self.s.streams_unreadable;
        let asked = if configured {
            chosen(candidates(
                self.lacking()
                    .into_iter()
                    .map(|stream| &stream.entry)
                    .collect(),
                &self.s.lengths.configured,
            ))
        } else {
            listed
        };
        if asked.is_empty() {
            return;
        }
        let tried = if configured {
            &mut self.s.lengths.configured
        } else {
            &mut self.s.lengths.listed
        };
        tried.extend(asked.iter().cloned());
        self.s.lengths.run += 1;
        let run = self.s.lengths.run;
        self.s.lengths.active = Some(run);
        self.s.lengths.requests.push(FindStreamsLengthRequest {
            run,
            configured,
            keys: asked.clone(),
        });
        self.effects
            .push(FindStreamsEffect::ReadLengths { run, keys: asked });
    }

    /// Saves known real lengths of configured broadcasts that lack one, one
    /// write at a time.
    fn save_known(&mut self, length: &dyn Fn(&CatalogResourceKey) -> Option<i64>) {
        if self.s.closed || self.s.streams_unreadable {
            return;
        }
        let mut lengths: Vec<ReplayLength> = Vec::new();
        for stream in self.lacking() {
            if let Some(seconds) = length(&stream.entry.key)
                && !lengths.iter().any(|known| known.key == stream.entry.key)
            {
                lengths.push(ReplayLength {
                    key: stream.entry.key.clone(),
                    seconds,
                });
            }
        }
        if lengths.is_empty() {
            return;
        }
        if self.s.lengths.storing {
            self.s.lengths.store_again = true;
            return;
        }
        self.s.lengths.storing = true;
        self.effects
            .push(FindStreamsEffect::StoreLengths { lengths });
    }

    fn lengths_answered(&mut self, run: i64, answer: FindStreamsLengthAnswer) {
        let Some(position) = self
            .s
            .lengths
            .requests
            .iter()
            .position(|request| request.run == run)
        else {
            return;
        };
        let request = self.s.lengths.requests.remove(position);
        let completed = !self.s.closed && self.s.lengths.run == run;
        if self.s.lengths.active == Some(run) {
            self.s.lengths.active = None;
        }
        if self.s.closed {
            return;
        }
        let mut accepted = Vec::new();
        let outcome = match answer {
            FindStreamsLengthAnswer::Read { lengths } => {
                accepted = replay_length_accepted(request.keys.clone(), lengths.clone())
                    .into_iter()
                    .map(|index| lengths[usize::try_from(index).unwrap_or_default()].clone())
                    .collect();
                if !accepted.is_empty() {
                    self.effects.push(FindStreamsEffect::CacheLengths {
                        lengths: accepted.clone(),
                    });
                }
                ReplayLengthOutcome::Read
            }
            FindStreamsLengthAnswer::Failed { failure } => ReplayLengthOutcome::Failed { failure },
            FindStreamsLengthAnswer::NotSent => ReplayLengthOutcome::NotSent,
        };
        let finish = replay_length_finish(outcome, completed);
        let tried = if request.configured {
            &mut self.s.lengths.configured
        } else {
            &mut self.s.lengths.listed
        };
        match finish.retry {
            ReplayLengthRetry::StayTried => {}
            ReplayLengthRetry::Unknown => tried.retain(|key| {
                !request.keys.contains(key) || accepted.iter().any(|length| &length.key == key)
            }),
            ReplayLengthRetry::All => tried.retain(|key| !request.keys.contains(key)),
        }
        let read = outcome == ReplayLengthOutcome::Read;
        if read && self.episodes() {
            for entry in &mut self.s.shown.entries {
                if let Some(length) = accepted.iter().find(|length| length.key == entry.key) {
                    entry.duration_seconds = Some(length.seconds);
                }
            }
        }
        if finish.next_page || !completed {
            self.fetch_lengths();
        } else if read {
            self.store_lengths();
        }
    }

    fn lengths_stored(&mut self, saved: Option<Vec<FindStreamsStream>>) {
        if let Some(saved) = saved
            && !self.s.closed
            && let Some(streams) = &mut self.s.streams
        {
            let mut lengths = Vec::new();
            for stream in streams
                .iter_mut()
                .filter(|stream| stream.replay_length_seconds.is_none())
            {
                if let Some(seconds) = saved
                    .iter()
                    .find(|saved| saved.id == stream.id && saved.entry.key == stream.entry.key)
                    .and_then(|saved| saved.replay_length_seconds)
                {
                    stream.replay_length_seconds = Some(seconds);
                    lengths.push(FindStreamsStreamLength {
                        id: stream.id.clone(),
                        seconds,
                    });
                }
            }
            if !lengths.is_empty() {
                self.effects
                    .push(FindStreamsEffect::StreamLengths { lengths });
            }
        }
        self.s.lengths.storing = false;
        if std::mem::take(&mut self.s.lengths.store_again) && !self.s.closed {
            self.store_lengths();
        }
    }

    // Reads.

    /// Ends the running read: a listing's reading ends (a next page's does
    /// not show as loading), then lengths are asked again, except after a
    /// lookup.
    fn end_read(&mut self, step: &FindStreamsStep) {
        self.s.read = None;
        if !matches!(
            step,
            FindStreamsStep::Page { .. } | FindStreamsStep::Rebuild { .. }
        ) {
            self.s.loading = false;
        }
        if *step != FindStreamsStep::Lookup {
            self.fetch_lengths();
        }
    }

    /// Lists `query` from its first page, or reads its next page after
    /// `cursor`; a list the session may not read is refused without a call.
    fn browse_current(&mut self, query: FindStreamsQuery, cursor: Option<String>) {
        let access = self.access(&query);
        let step = match &cursor {
            Some(cursor) => FindStreamsStep::Page {
                cursor: cursor.clone(),
            },
            None => FindStreamsStep::FirstPage,
        };
        if let Some(refusal) = catalog_access_failure(access) {
            if cursor.is_some() {
                self.page_failed(failure(refusal), true, cursor, None);
            } else {
                self.failed(failure(refusal), true, None);
            }
            self.end_read(&step);
            return;
        }
        let call = self.catalog_call();
        self.s.read = Some(FindStreamsRead { call, step });
        self.effects.push(FindStreamsEffect::Browse {
            call,
            query,
            cursor,
        });
    }

    fn rebuild(
        &mut self,
        cursor: Option<String>,
        paging: CatalogPageState,
        rebuilt: Vec<FindStreamsEntry>,
    ) {
        let query = self.s.shown.query.clone();
        if let Some(refusal) = catalog_access_failure(self.access(&query)) {
            self.page_failed(failure(refusal), true, cursor, Some(paging));
            self.fetch_lengths();
            return;
        }
        let call = self.catalog_call();
        self.s.read = Some(FindStreamsRead {
            call,
            step: FindStreamsStep::Rebuild {
                cursor: cursor.clone(),
                paging,
                rebuilt,
            },
        });
        self.effects.push(FindStreamsEffect::Browse {
            call,
            query,
            cursor,
        });
    }

    fn listed(&mut self, groups: Vec<FindStreamsGroup>, group: Option<String>) {
        let id = self.s.shown.id;
        self.s.stale.retain(|stale| *stale != id);
        if self.s.shown.query.parent.is_some() {
            self.s.shown.groups = groups;
            self.s.shown.group = group;
        } else {
            self.s.shown.groups.clear();
            self.s.shown.group = None;
        }
    }

    fn answer(&mut self, call: i64, answer: FindStreamsAnswer) {
        if let Some(position) = self.s.foreground.iter().position(|id| *id == call) {
            self.s.foreground.remove(position);
            self.fetch_lengths();
        }
        if self.s.closed {
            return;
        }
        if self.s.link_call == Some(call) {
            self.s.link_call = None;
            self.accepted = true;
            self.link_answer(answer);
            return;
        }
        let Some(read) = self.s.read.clone().filter(|read| read.call == call) else {
            return;
        };
        self.accepted = true;
        match read.step {
            FindStreamsStep::Route { failure } => self.route_answer(failure, answer),
            FindStreamsStep::Streams { reload } => self.streams_answer(reload, answer),
            FindStreamsStep::Capabilities { reload } => self.capabilities_answer(reload, answer),
            step => {
                self.listing_answer(&step, answer);
                // A rebuild continues with its next page.
                if self.s.read.as_ref().is_none_or(|read| read.call == call) {
                    self.end_read(&step);
                }
            }
        }
    }

    /// Retry without a working route: the lists wait for the search.
    fn find_route(&mut self) {
        self.cancel_browse();
        self.s.loading = true;
        self.s.notice = None;
        let failure = self.s.shown.failure.take();
        let call = self.call();
        self.s.read = Some(FindStreamsRead {
            call,
            step: FindStreamsStep::Route { failure },
        });
        self.effects.push(FindStreamsEffect::FindRoute { call });
    }

    fn route_answer(&mut self, failure: Option<FindStreamsFailure>, answer: FindStreamsAnswer) {
        if matches!(answer, FindStreamsAnswer::Route { found: true }) {
            self.s.no_route = false;
            self.load();
        } else {
            self.s.read = None;
            self.s.loading = false;
            self.s.shown.failure = failure;
        }
    }

    fn streams_answer(&mut self, reload: FindStreamsQuery, answer: FindStreamsAnswer) {
        let step = FindStreamsStep::Streams {
            reload: reload.clone(),
        };
        match answer {
            FindStreamsAnswer::Streams { streams } => {
                self.s.streams = Some(streams);
                let call = self.catalog_call();
                self.s.read = Some(FindStreamsRead {
                    call,
                    step: FindStreamsStep::Capabilities { reload },
                });
                self.effects
                    .push(FindStreamsEffect::ReadCapabilities { call });
            }
            FindStreamsAnswer::Cancelled => self.end_read(&step),
            _ => {
                self.s.streams_unreadable = true;
                self.s.shown.failure = None;
                self.s.notice = Some(CatalogNotice::StreamsUnreadable);
                self.end_read(&step);
            }
        }
    }

    fn capabilities_answer(&mut self, reload: FindStreamsQuery, answer: FindStreamsAnswer) {
        let step = FindStreamsStep::Capabilities {
            reload: reload.clone(),
        };
        match answer {
            FindStreamsAnswer::Capabilities { capabilities } => {
                let query = if self.s.initial_chosen {
                    reload
                } else {
                    FindStreamsQuery {
                        collection: capabilities.initial_collection.clone(),
                        ..FindStreamsQuery::default()
                    }
                };
                // Without a route these are not the provider's own lists.
                self.s.initial_chosen |= !self.s.no_route;
                self.s.capabilities = Some(capabilities);
                self.s.shown.query = query.clone();
                self.clear_listing();
                self.s.tab = if query.search.is_some() {
                    None
                } else {
                    Some(
                        query
                            .collection
                            .clone()
                            .unwrap_or_else(|| self.s.setup.all_tab.clone()),
                    )
                };
                self.s.read = None;
                self.browse_current(query, None);
            }
            FindStreamsAnswer::Failed {
                failure,
                retry_at_ms,
            } => {
                self.s.shown.failure = Some(FindStreamsFailure {
                    failure,
                    retry_at_ms,
                });
                self.end_read(&step);
            }
            _ => self.end_read(&step),
        }
    }

    fn listing_answer(&mut self, step: &FindStreamsStep, answer: FindStreamsAnswer) {
        match (step, answer) {
            (_, FindStreamsAnswer::Cancelled) => {}
            (
                FindStreamsStep::FirstPage,
                FindStreamsAnswer::Page {
                    entries,
                    next_cursor,
                    groups,
                    group,
                },
            ) => {
                let (paging, outcome) = page(
                    CatalogPageState::default(),
                    CatalogPageEvent::Page {
                        cursor: None,
                        keys: keys(&entries),
                        next_cursor,
                    },
                );
                if let CatalogPageOutcome::Listed { entries: sources } = outcome {
                    self.s.shown.entries = resolve(&sources, &[], &entries);
                    self.set_paging(&paging);
                    self.s.shown.failure = None;
                    self.listed(groups, group);
                }
            }
            (
                FindStreamsStep::Page { cursor },
                FindStreamsAnswer::Page {
                    entries,
                    next_cursor,
                    groups,
                    group,
                },
            ) => {
                let (paging, outcome) = page(
                    self.paging(),
                    CatalogPageEvent::Page {
                        cursor: Some(cursor.clone()),
                        keys: keys(&entries),
                        next_cursor,
                    },
                );
                self.set_paging(&paging);
                if let CatalogPageOutcome::Listed { entries: sources } = outcome {
                    self.s.shown.entries = resolve(&sources, &self.s.shown.entries, &entries);
                    self.listed(groups, group);
                } else {
                    // The provider repeated the continuation it was sent.
                    self.s.shown.failure = Some(TEMPORARY);
                }
            }
            (
                FindStreamsStep::Rebuild {
                    cursor,
                    paging,
                    rebuilt,
                },
                FindStreamsAnswer::Page {
                    entries,
                    next_cursor,
                    groups,
                    group,
                },
            ) => {
                let (applied, outcome) = page(
                    paging.clone(),
                    CatalogPageEvent::RebuildPage {
                        cursor: cursor.clone(),
                        keys: keys(&entries),
                        next_cursor,
                    },
                );
                match outcome {
                    CatalogPageOutcome::RebuildNext {
                        cursor,
                        entries: sources,
                    } => {
                        let rebuilt = resolve(&sources, rebuilt, &entries);
                        self.rebuild(Some(cursor), applied, rebuilt);
                    }
                    CatalogPageOutcome::Listed { entries: sources } => {
                        self.s.shown.entries = resolve(&sources, rebuilt, &entries);
                        self.set_paging(&applied);
                        self.listed(groups, group);
                    }
                    _ => {
                        // A repeated continuation or the page limit.
                        self.set_paging(&applied);
                        self.s.shown.failure = Some(TEMPORARY);
                    }
                }
            }
            (FindStreamsStep::Lookup, FindStreamsAnswer::Entry { entry }) => {
                self.s.shown.entries = vec![entry];
            }
            (
                FindStreamsStep::Refresh { id, key },
                FindStreamsAnswer::Refreshed { entry, unread },
            ) => {
                if entry.key == *key {
                    // A missing real length is asked again after the refresh.
                    self.s.lengths.configured.retain(|tried| tried != key);
                    self.mutate(
                        FindStreamsWrite::Refresh {
                            id: id.clone(),
                            entry,
                            unread,
                        },
                        Some(id.clone()),
                        true,
                        None,
                    );
                } else {
                    self.s.shown.failure = Some(TEMPORARY);
                }
            }
            (
                step,
                FindStreamsAnswer::Failed {
                    failure,
                    retry_at_ms,
                },
            ) => {
                let shown = FindStreamsFailure {
                    failure,
                    retry_at_ms,
                };
                match step {
                    FindStreamsStep::Page { cursor } => {
                        self.page_failed(shown, false, Some(cursor.clone()), None);
                    }
                    FindStreamsStep::Rebuild { cursor, paging, .. } => {
                        self.page_failed(shown, false, cursor.clone(), Some(paging.clone()));
                    }
                    _ => self.failed(shown, false, None),
                }
            }
            // An answer that does not fit its request is a temporary failure.
            (FindStreamsStep::Page { .. } | FindStreamsStep::Rebuild { .. }, _) => {
                self.page_failed(TEMPORARY, false, None, None);
            }
            _ => self.s.shown.failure = Some(TEMPORARY),
        }
    }

    // Link.

    fn link_current(&self, revision: i64) -> bool {
        !self.s.closed && self.s.link_revision == revision && self.s.link.is_some()
    }

    fn link_answer(&mut self, answer: FindStreamsAnswer) {
        if self.s.link.is_none() {
            return;
        }
        let link = match answer {
            FindStreamsAnswer::Entry { entry } if entry.key.provider == self.s.setup.provider => {
                FindStreamsLink {
                    entry: Some(entry),
                    ..FindStreamsLink::default()
                }
            }
            FindStreamsAnswer::Cancelled => {
                if let Some(dialog) = &mut self.s.link {
                    dialog.loading = false;
                }
                return;
            }
            FindStreamsAnswer::Failed {
                failure,
                retry_at_ms,
            } => {
                let shown = FindStreamsFailure {
                    failure,
                    retry_at_ms,
                };
                if clears(failure, None) {
                    self.clear_discovery(shown, false, true);
                }
                FindStreamsLink {
                    failure: Some(shown),
                    ..FindStreamsLink::default()
                }
            }
            FindStreamsAnswer::Entry { .. } => FindStreamsLink {
                failure: Some(INVALID),
                ..FindStreamsLink::default()
            },
            _ => FindStreamsLink {
                failure: Some(TEMPORARY),
                ..FindStreamsLink::default()
            },
        };
        self.s.link = Some(link);
    }

    // Writes.

    /// Starts a write unless another is saving or the session may not
    /// change; `browse`: it saves the running read's refresh, `link`: the
    /// link dialog it adds from. An added or refreshed entry is saved with
    /// its [`catalog_scheduled_start`].
    fn mutate(
        &mut self,
        mut write: FindStreamsWrite,
        refresh: Option<String>,
        browse: bool,
        link: Option<i64>,
    ) {
        if self.blocked()
            || self.s.saving
            || !browse && self.s.loading
            || link.is_none() && self.s.link.is_some()
            || link.is_some_and(|revision| !self.link_current(revision))
        {
            return;
        }
        if refresh.is_none() {
            self.s.last_refresh = None;
        }
        self.s.mutation += 1;
        self.s.saving = true;
        if browse {
            self.s.loading = false;
        }
        self.s.notice = None;
        if link.is_some()
            && let Some(dialog) = &mut self.s.link
        {
            dialog.saving = true;
            dialog.notice = None;
        }
        if let FindStreamsWrite::Add { entry } | FindStreamsWrite::Refresh { entry, .. } =
            &mut write
        {
            entry.scheduled_start_ms =
                catalog_scheduled_start(entry.scheduled_start_ms, entry.broadcast_times);
        }
        let length_of = match &write {
            FindStreamsWrite::Add { entry } | FindStreamsWrite::Refresh { entry, .. }
                if entry.key.intent == "BROADCAST" =>
            {
                Some(entry.key.clone())
            }
            _ => None,
        };
        self.s.writing = Some(FindStreamsWriting {
            mutation: self.s.mutation,
            refresh,
            link,
        });
        self.effects.push(FindStreamsEffect::Write {
            mutation: self.s.mutation,
            write,
            length_of,
        });
        self.accepted = true;
    }

    fn written(&mut self, mutation: i64, streams: Option<Vec<FindStreamsStream>>) {
        let current = !self.s.closed && self.s.mutation == mutation;
        let writing = self
            .s
            .writing
            .clone()
            .filter(|writing| writing.mutation == mutation);
        let link_current = writing
            .as_ref()
            .and_then(|writing| writing.link)
            .is_some_and(|revision| self.link_current(revision));
        let refresh = writing
            .as_ref()
            .is_some_and(|writing| writing.refresh.is_some());
        let saved = streams.is_some();
        if current {
            self.accepted = saved;
            if let Some(streams) = streams {
                if refresh {
                    self.s.last_refresh = None;
                    self.s.shown.failure = None;
                }
                self.s.streams = Some(streams);
                self.s.notice = None;
                if link_current {
                    self.s.link = None;
                }
            } else {
                if refresh {
                    self.s.shown.failure = Some(TEMPORARY);
                }
                let from_link = writing
                    .as_ref()
                    .is_some_and(|writing| writing.link.is_some());
                if !from_link {
                    self.s.notice = Some(CatalogNotice::StreamsSaveFailed);
                }
                if link_current && let Some(dialog) = &mut self.s.link {
                    dialog.saving = false;
                    dialog.notice = Some(CatalogNotice::StreamSaveFailed);
                }
            }
            self.s.saving = false;
            self.s.writing = None;
        }
        // An added or refreshed broadcast may still need its real length.
        if saved {
            self.fetch_lengths();
        }
    }

    fn streams_changed(&mut self, streams: Vec<FindStreamsStream>) {
        if self.s.closed || self.s.streams.is_none() {
            return;
        }
        self.s.streams = Some(streams);
        // A configured broadcast may still need its real length.
        self.fetch_lengths();
    }

    // User actions.

    fn load(&mut self) {
        if self.s.closed || self.s.saving {
            return;
        }
        let shown = &self.s.shown;
        let reload = if shown.query.parent.is_none() {
            shown.query.clone()
        } else if let Some(tab) = &self.s.tab {
            FindStreamsQuery {
                collection: (*tab != self.s.setup.all_tab).then(|| tab.clone()),
                ..FindStreamsQuery::default()
            }
        } else {
            self.s
                .parents
                .first()
                .map(|parent| parent.query.clone())
                .unwrap_or_default()
        };
        self.cancel_browse();
        self.cancel_link();
        self.reset_navigation(true);
        self.s.shown.lookup = None;
        self.s.last_refresh = None;
        self.s.loading = true;
        self.s.streams_unreadable = false;
        self.s.capabilities = None;
        self.s.notice = None;
        self.s.shown.failure = None;
        self.clear_listing();
        self.s.shown.query = FindStreamsQuery {
            collection: self.s.shown.query.collection.take(),
            ..FindStreamsQuery::default()
        };
        self.s.privacy += 1;
        self.s.link = None;
        let call = self.call();
        self.s.read = Some(FindStreamsRead {
            call,
            step: FindStreamsStep::Streams { reload },
        });
        self.effects.push(FindStreamsEffect::ReadStreams { call });
    }

    fn browse(&mut self, query: FindStreamsQuery, preserve: bool) {
        if self.blocked() || self.s.saving || self.s.link.is_some() {
            return;
        }
        self.s.shown.lookup = None;
        self.s.last_refresh = None;
        self.s.initial_chosen = true;
        self.cancel_browse();
        self.s.lengths.listed.clear();
        if !preserve {
            let shown = self.shown_listing();
            if let CatalogNavigationOutcome::Left { kept, evicted } =
                self.navigate(CatalogNavigationEvent::Leave { shown })
            {
                self.keep_root(kept, &evicted);
            }
            self.reset_navigation(false);
        }
        self.s.loading = true;
        self.s.shown.failure = None;
        self.s.notice = None;
        self.clear_listing();
        if !preserve && query.search.is_some() {
            self.s.tab = None;
        }
        if query.parent.is_none() || query.group.is_none() {
            self.s.shown.groups.clear();
        }
        self.s.shown.group.clone_from(&query.group);
        self.s.shown.query = query.clone();
        self.browse_current(query, None);
    }

    fn select_tab(&mut self, tab: String) {
        let query = FindStreamsQuery {
            collection: (tab != self.s.setup.all_tab).then(|| tab.clone()),
            ..FindStreamsQuery::default()
        };
        if self.blocked() || self.s.saving || self.s.link.is_some() {
            return;
        }
        let shown = self.shown_listing();
        let outcome = self.navigate(CatalogNavigationEvent::SelectTab {
            tab: tab.clone(),
            shown,
        });
        let restore = match outcome {
            CatalogNavigationOutcome::Reload => {
                self.browse(query, true);
                return;
            }
            CatalogNavigationOutcome::Restore { kept, evicted } => {
                self.keep_root(kept, &evicted);
                true
            }
            CatalogNavigationOutcome::Load { kept, evicted } => {
                self.keep_root(kept, &evicted);
                false
            }
            _ => return,
        };
        self.cancel_browse();
        self.s.parents.clear();
        self.s.shown.lookup = None;
        self.s.last_refresh = None;
        self.s.initial_chosen = true;
        let cached = self
            .s
            .roots
            .iter()
            .find(|root| restore && root.tab == tab)
            .map(|root| root.listing.clone());
        self.s.tab = Some(tab);
        if let Some(cached) = cached {
            self.s.shown = FindStreamsListing {
                lookup: None,
                requested: None,
                heading: None,
                title: None,
                back_label: None,
                groups: Vec::new(),
                group: None,
                ..cached
            };
            self.s.loading = false;
            self.s.notice = None;
        } else {
            self.reset_navigation(false);
            self.browse(query, true);
        }
    }

    fn search(&mut self, text: String) {
        self.s.last_refresh = None;
        match catalog_search_input(text) {
            CatalogSearchInput::Search { text } => self.browse(
                FindStreamsQuery {
                    search: Some(text),
                    ..FindStreamsQuery::default()
                },
                false,
            ),
            _ => self.s.shown.failure = Some(INVALID),
        }
    }

    fn children(&mut self, key: CatalogResourceKey) {
        self.s.last_refresh = None;
        if key.provider != self.s.setup.provider {
            self.s.shown.failure = Some(INVALID);
            return;
        }
        if self.blocked() || self.s.loading || self.s.saving || self.s.link.is_some() {
            return;
        }
        if self.navigate(CatalogNavigationEvent::OpenChildren) == CatalogNavigationOutcome::TooDeep
        {
            self.s.shown.failure = Some(INVALID);
            return;
        }
        let shown = self.s.shown.clone();
        let known = shown
            .entries
            .iter()
            .find(|entry| entry.key == key)
            .or_else(|| {
                self.s
                    .streams
                    .iter()
                    .flatten()
                    .map(|stream| &stream.entry)
                    .find(|entry| entry.key == key)
            })
            .map(|entry| entry.title.clone());
        let title = known.clone().unwrap_or_else(|| key.identity.clone());
        let capabilities = self.s.capabilities.as_ref();
        let place = if shown.query.parent.is_some() {
            shown.heading.clone()
        } else if let Some(id) = &shown.query.collection {
            capabilities.and_then(|capabilities| {
                capabilities
                    .collections
                    .iter()
                    .find(|collection| &collection.id == id)
                    .map(|collection| collection.title.clone())
            })
        } else {
            capabilities.map(|capabilities| capabilities.browse_title.clone())
        };
        let label = catalog_back_line(kind(&shown), place);
        let heading = child_heading(
            self.children_for(&key)
                .map(|children| children.heading_prefix.as_str()),
            &title,
        );
        self.s.parents.push(shown);
        let id = self.new_context();
        let shown = &mut self.s.shown;
        shown.id = id;
        shown.heading = Some(heading);
        shown.title = known;
        shown.back_label = Some(label);
        shown.groups.clear();
        shown.group = None;
        self.browse(
            FindStreamsQuery {
                parent: Some(key),
                ..FindStreamsQuery::default()
            },
            true,
        );
    }

    fn child_group(&mut self, group: String) {
        let shown = &self.s.shown;
        let Some(parent) = shown.query.parent.clone() else {
            return;
        };
        if shown.group.as_ref() == Some(&group)
            || !shown.groups.iter().any(|known| known.id == group)
        {
            return;
        }
        let newest = shown.query.newest;
        self.browse(
            FindStreamsQuery {
                parent: Some(parent),
                newest,
                group: Some(group),
                ..FindStreamsQuery::default()
            },
            true,
        );
    }

    fn back(&mut self) {
        if self.s.closed || self.s.link.is_some() {
            return;
        }
        let Some(frame) = self.s.parents.pop() else {
            return;
        };
        self.cancel_browse();
        self.s.shown = FindStreamsListing {
            requested: None,
            ..frame
        };
        self.s.last_refresh = None;
        self.s.loading = false;
        self.fetch_lengths();
        self.accepted = true;
    }

    fn next_page(&mut self, event: CatalogPageEvent, now_ms: i64) {
        if self.blocked() || self.s.loading || self.s.saving || self.s.link.is_some() {
            return;
        }
        let retry = event == CatalogPageEvent::RetryPage;
        if retry && waiting(self.s.shown.failure.as_ref(), now_ms) {
            return;
        }
        let (paging, outcome) = page(self.paging(), event);
        let CatalogPageOutcome::Request { cursor } = outcome else {
            return;
        };
        let stale = self.s.stale.contains(&self.s.shown.id);
        self.cancel_browse();
        // Rows stay usable while the page is read. A retry replaces the
        // failure it shows.
        self.set_paging(&paging);
        if retry {
            self.s.shown.failure = None;
        }
        if stale {
            self.rebuild(None, paging, Vec::new());
        } else {
            let query = self.s.shown.query.clone();
            self.browse_current(query, Some(cursor));
        }
    }

    fn retry(&mut self, now_ms: i64) {
        if self.s.closed {
            return;
        }
        let shown = &self.s.shown;
        let action = catalog_retry_action(CatalogRetryState {
            busy: self.s.loading || self.s.saving,
            waiting: waiting(shown.failure.as_ref(), now_ms),
            streams_read: self.s.streams.is_some(),
            streams_unreadable: self.s.streams_unreadable,
            refresh_failed: self.s.last_refresh.is_some(),
            capabilities_known: self.s.capabilities.is_some(),
            lookup_failed: shown.lookup.is_some(),
            page_failed: shown.page_failure.is_some(),
            continuation_stale: shown.next_cursor.is_some() && self.s.stale.contains(&shown.id),
            no_route: self.s.no_route,
        });
        match action {
            None => {}
            Some(CatalogRetryAction::FindRoute) => self.find_route(),
            Some(CatalogRetryAction::Load) => self.load(),
            Some(CatalogRetryAction::Refresh) => {
                if let Some(id) = self.s.last_refresh.clone() {
                    self.refresh(id, now_ms);
                }
            }
            Some(CatalogRetryAction::Lookup) => {
                if let Some(input) = self.s.shown.lookup.clone() {
                    self.lookup(input, true);
                }
            }
            Some(CatalogRetryAction::RetryPage) => {
                self.next_page(CatalogPageEvent::RetryPage, now_ms);
            }
            Some(CatalogRetryAction::NextPage) => self.next_page(CatalogPageEvent::NearEnd, now_ms),
            Some(CatalogRetryAction::Reload) => {
                let query = self.s.shown.query.clone();
                self.browse(query, true);
            }
        }
    }

    fn lookup(&mut self, input: String, valid: bool) {
        if self.blocked() || self.s.loading || self.s.saving || self.s.link.is_some() {
            return;
        }
        self.s.last_refresh = None;
        if !valid {
            self.s.shown.failure = Some(INVALID);
            return;
        }
        self.cancel_browse();
        self.reset_navigation(true);
        self.s.shown.lookup = Some(input.clone());
        self.s.shown.query = FindStreamsQuery {
            collection: self.s.shown.query.collection.take(),
            ..FindStreamsQuery::default()
        };
        self.s.loading = true;
        self.s.shown.failure = None;
        self.clear_listing();
        self.s.notice = None;
        self.s.tab = None;
        let access = self.lookup_access();
        if let Some(refusal) = catalog_access_failure(access) {
            self.failed(failure(refusal), true, None);
            self.end_read(&FindStreamsStep::Lookup);
            return;
        }
        let call = self.catalog_call();
        self.s.read = Some(FindStreamsRead {
            call,
            step: FindStreamsStep::Lookup,
        });
        self.effects.push(FindStreamsEffect::Lookup { call, input });
    }

    fn preview(&mut self, entry: FindStreamsEntry) {
        if self.blocked()
            || self.s.loading
            || self.s.saving
            || self.lookup_access() != CatalogAccess::Available
            || self.s.link.is_some()
            || entry.key.provider != self.s.setup.provider
        {
            return;
        }
        self.cancel_browse();
        self.reset_navigation(true);
        self.s.shown.lookup = None;
        self.s.last_refresh = None;
        self.s.initial_chosen = true;
        self.s.shown.query = FindStreamsQuery::default();
        self.clear_listing();
        self.s.shown.entries = vec![entry];
        self.s.shown.failure = None;
        self.s.notice = None;
        self.s.privacy += 1;
        self.s.tab = None;
        self.accepted = true;
    }

    fn open_link(&mut self) {
        let lookup = self
            .s
            .capabilities
            .as_ref()
            .map(|capabilities| capabilities.lookup);
        if self.blocked()
            || self.s.loading
            || self.s.saving
            || self.s.link.is_some()
            || lookup.is_none_or(|lookup| lookup == CatalogAccess::Unsupported)
        {
            return;
        }
        self.cancel_link();
        self.s.link = Some(FindStreamsLink::default());
    }

    fn dismiss_link(&mut self) {
        if self.s.link.as_ref().is_some_and(|link| link.saving) {
            return;
        }
        self.cancel_link();
        self.s.link = None;
    }

    fn edit_link(&mut self) {
        let Some(dialog) = &self.s.link else {
            return;
        };
        if self.s.closed || self.s.saving || dialog.loading || dialog.saving {
            return;
        }
        self.cancel_link();
        self.s.link = Some(FindStreamsLink::default());
    }

    fn resolve_link(&mut self, link: Option<String>, now_ms: i64) {
        let Some(dialog) = &self.s.link else {
            return;
        };
        if self.blocked() || self.s.loading || self.s.saving || dialog.saving {
            return;
        }
        if waiting(dialog.failure.as_ref(), now_ms) {
            return;
        }
        self.cancel_link();
        let Some(input) = link else {
            self.s.link = Some(FindStreamsLink {
                failure: Some(INVALID),
                ..FindStreamsLink::default()
            });
            return;
        };
        self.s.link = Some(FindStreamsLink {
            loading: true,
            ..FindStreamsLink::default()
        });
        let access = self.lookup_access();
        if let Some(refusal) = catalog_access_failure(access) {
            let shown = failure(refusal);
            if clears(refusal, None) {
                self.clear_discovery(shown, true, true);
            }
            self.s.link = Some(FindStreamsLink {
                failure: Some(shown),
                ..FindStreamsLink::default()
            });
            return;
        }
        let call = self.catalog_call();
        self.s.link_call = Some(call);
        self.effects.push(FindStreamsEffect::Lookup { call, input });
    }

    fn add_link(&mut self) {
        let Some(dialog) = &self.s.link else {
            return;
        };
        let Some(entry) = dialog.entry.clone() else {
            return;
        };
        if self.blocked() || self.s.loading || self.s.saving || dialog.loading || dialog.saving {
            return;
        }
        let streams = self.s.streams.as_deref().unwrap_or_default();
        let refusal = catalog_add_refusal(
            streams.iter().any(|stream| stream.entry.key == entry.key),
            len(streams.len()) >= self.s.setup.max_streams,
            entry.key.provider != self.s.setup.provider,
        );
        if let Some(notice) = refusal {
            if let Some(dialog) = &mut self.s.link {
                dialog.notice = Some(notice);
            }
            return;
        }
        let revision = self.s.link_revision;
        self.mutate(FindStreamsWrite::Add { entry }, None, false, Some(revision));
    }

    fn refresh(&mut self, id: String, now_ms: i64) {
        if self.blocked() || self.s.loading || self.s.saving || self.s.link.is_some() {
            return;
        }
        if waiting(self.s.shown.failure.as_ref(), now_ms) {
            return;
        }
        let mut matching = self
            .s
            .streams
            .iter()
            .flatten()
            .filter(|stream| stream.id == id);
        let source = match (matching.next(), matching.next()) {
            (Some(stream), None)
                if stream.instance == self.s.setup.instance
                    && stream.entry.key.provider == self.s.setup.provider =>
            {
                stream.entry.key.clone()
            }
            _ => {
                self.s.last_refresh = None;
                self.s.shown.failure = Some(INVALID);
                return;
            }
        };
        let access = self
            .s
            .capabilities
            .as_ref()
            .map_or(CatalogAccess::NotVerified, |capabilities| {
                capabilities.refresh
            });
        if let Some(refusal) = catalog_access_failure(access) {
            self.s.last_refresh = None;
            self.failed(failure(refusal), true, None);
            return;
        }
        self.cancel_browse();
        self.reset_navigation(true);
        self.s.shown.lookup = None;
        self.s.last_refresh = Some(id.clone());
        self.s.loading = true;
        self.s.shown.failure = None;
        self.s.notice = None;
        self.clear_listing();
        self.s.shown.query = FindStreamsQuery {
            collection: self.s.shown.query.collection.take(),
            ..FindStreamsQuery::default()
        };
        self.s.privacy += 1;
        let call = self.catalog_call();
        self.s.read = Some(FindStreamsRead {
            call,
            step: FindStreamsStep::Refresh {
                id,
                key: source.clone(),
            },
        });
        self.effects
            .push(FindStreamsEffect::Refresh { call, key: source });
    }

    fn add(&mut self, entry: FindStreamsEntry) {
        if self.s.closed {
            return;
        }
        if entry.key.provider != self.s.setup.provider {
            self.s.shown.failure = Some(INVALID);
            return;
        }
        self.mutate(FindStreamsWrite::Add { entry }, None, false, None);
    }

    fn close(&mut self) {
        if self.s.closed {
            return;
        }
        self.s.closed = true;
        self.s.last_refresh = None;
        self.s.parents.clear();
        self.s.roots.clear();
        self.s.stale.clear();
        let id = self.s.shown.id;
        self.s.shown = FindStreamsListing {
            id,
            ..FindStreamsListing::default()
        };
        self.s.capabilities = None;
        self.s.loading = false;
        self.s.privacy += 1;
        self.s.tab = None;
        self.s.link = None;
        if let Some(read) = self.s.read.take() {
            self.effects
                .push(FindStreamsEffect::Cancel { call: read.call });
        }
        self.s.lengths.run += 1;
        if self.s.lengths.active.take().is_some() {
            self.effects.push(FindStreamsEffect::CancelLengths);
        }
        self.s.link_revision += 1;
        if let Some(call) = self.s.link_call.take() {
            self.effects.push(FindStreamsEffect::Cancel { call });
        }
        self.s.mutation += 1;
    }

    fn event(&mut self, event: FindStreamsEvent) {
        let closed = self.s.closed;
        match event {
            FindStreamsEvent::Answer { call, answer } => self.answer(call, answer),
            FindStreamsEvent::Written { mutation, streams } => self.written(mutation, streams),
            FindStreamsEvent::KnownLengths { lengths } => self.known_lengths(&lengths),
            FindStreamsEvent::LengthsAnswered { run, answer } => self.lengths_answered(run, answer),
            FindStreamsEvent::LengthsStored { saved } => self.lengths_stored(saved),
            FindStreamsEvent::StreamsChanged { streams } => self.streams_changed(streams),
            // A closed session changes no more.
            _ if closed => {}
            FindStreamsEvent::NoRoute => self.s.no_route = true,
            FindStreamsEvent::Load => self.load(),
            FindStreamsEvent::SelectTab { tab } => self.select_tab(tab),
            FindStreamsEvent::Search { text } => self.search(text),
            FindStreamsEvent::Children { key } => self.children(key),
            FindStreamsEvent::ChildGroup { group } => self.child_group(group),
            FindStreamsEvent::Back => self.back(),
            FindStreamsEvent::NearEnd => self.next_page(CatalogPageEvent::NearEnd, 0),
            FindStreamsEvent::RetryPage { now_ms } => {
                self.next_page(CatalogPageEvent::RetryPage, now_ms);
            }
            FindStreamsEvent::Retry { now_ms } => self.retry(now_ms),
            FindStreamsEvent::Lookup { input, valid } => self.lookup(input, valid),
            FindStreamsEvent::Preview { entry } => self.preview(entry),
            FindStreamsEvent::OpenLink => self.open_link(),
            FindStreamsEvent::DismissLink => self.dismiss_link(),
            FindStreamsEvent::EditLink => self.edit_link(),
            FindStreamsEvent::ResolveLink { link, now_ms } => self.resolve_link(link, now_ms),
            FindStreamsEvent::AddLink => self.add_link(),
            FindStreamsEvent::Refresh { id, now_ms } => self.refresh(id, now_ms),
            FindStreamsEvent::Add { entry } => self.add(entry),
            FindStreamsEvent::Remove { id } => {
                self.mutate(FindStreamsWrite::Remove { id }, None, false, None);
            }
            FindStreamsEvent::Move { id, delta } => {
                self.mutate(FindStreamsWrite::Move { id, delta }, None, false, None);
            }
            FindStreamsEvent::Reorder { ids } => {
                self.mutate(FindStreamsWrite::Reorder { ids }, None, false, None);
            }
            FindStreamsEvent::Close => self.close(),
        }
    }
}

/// Apply one event to a session: the new state, the host's effects in order
/// and whether the event was accepted.
///
/// Android's `StreamManagementController` rules: every read waits for the
/// configured streams; nothing changes while they are unreadable, a write is
/// saving or the link dialog is open; a list the capabilities deny is refused
/// before any request; lost access clears every listing, Back step and kept
/// tab listing; each catalog call may discard the continuations of every
/// shown and kept listing, so their next page rebuilds them from the first;
/// child lists keep their Back steps and tabs their listings (the shared
/// navigation and paging rules); Retry follows the shared retry order, which
/// looks for a working route first when none worked; and replay lengths are
/// asked in the background only while no catalog call runs.
#[export]
pub fn find_streams_next(state: FindStreamsState, event: FindStreamsEvent) -> FindStreamsUpdate {
    let known = matches!(event, FindStreamsEvent::KnownLengths { .. });
    let mut session = Session {
        s: state,
        effects: Vec::new(),
        accepted: false,
    };
    session.event(event);
    if !known {
        session.look_up_lengths();
    }
    FindStreamsUpdate {
        state: session.s,
        effects: session.effects,
        accepted: session.accepted,
    }
}
