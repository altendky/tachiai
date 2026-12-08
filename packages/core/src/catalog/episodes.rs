//! One saved collection's episode list on the picker's Episodes page (#550,
//! #622): its pages, single-use continuations, groups and footer, ported
//! from Android's `PickerCollectionEpisodes` and `CollectionEpisodesPage`.

use crate::export;

use super::{CatalogEntrySource, CatalogResourceKey};

/// A collection's episode listing, newest first in the provider's order.
/// Start from `None` (nothing read).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CollectionEpisodesPaging {
    /// The listed episodes, each once.
    pub keys: Vec<CatalogResourceKey>,
    /// A page is being read.
    pub loading: bool,
    /// The page being read continues the listing.
    pub appending: bool,
    /// A read was answered or failed.
    pub loaded: bool,
    /// Another page follows the listed ones.
    pub more: bool,
    /// The latest read failed.
    pub failed: bool,
    /// The collection's episode groups (tabs) by ID, in the provider's
    /// order; empty for a collection without groups.
    pub groups: Vec<String>,
    /// The listed group.
    pub group: Option<String>,
    /// The next page's continuation. It is single use: a read takes it.
    pub cursor: Option<String>,
    /// The latest read. Only its answer settles the listing.
    pub request: i64,
}

/// One input to a collection's episode listing.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CollectionEpisodesEvent {
    /// List the listed group from its newest page (`more` false), or its
    /// next page.
    Load { more: bool },
    /// List another of the collection's groups from its newest page.
    SelectGroup { group: String },
    /// The page answering read `request`: its episodes, the next page's
    /// continuation, the collection's groups by ID and the group the provider
    /// says it lists.
    Page {
        request: i64,
        keys: Vec<CatalogResourceKey>,
        next_cursor: Option<String>,
        groups: Vec<String>,
        group: Option<String>,
    },
    /// Read `request` failed, or the host refused it before reading.
    Failed { request: i64 },
}

/// The result of one [`CollectionEpisodesEvent`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CollectionEpisodesOutcome {
    /// Nothing to do: a read of the listed group is running, no next page
    /// is known, or the group is the listed one or not offered.
    Ignored,
    /// Read a page as `request`: the newest page of `group` (`cursor` is
    /// `None`), or the page after `cursor`, which already names its group.
    /// `cleared`: another group is listed, so the listed episodes are
    /// cleared while it is read.
    Read {
        request: i64,
        cursor: Option<String>,
        group: Option<String>,
        cleared: bool,
    },
    /// List these episodes, in order.
    Listed { entries: Vec<CatalogEntrySource> },
    /// Show the failure; the listed episodes stay.
    FailureShown,
    /// The answer of a read that a later one replaced: ignore it.
    Superseded,
}

/// A collection's episode listing after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CollectionEpisodesApplied {
    pub state: CollectionEpisodesPaging,
    pub outcomes: Vec<CollectionEpisodesOutcome>,
}

fn index(value: usize) -> i32 {
    // A listing holds the pages a user asked for, far below this.
    i32::try_from(value).unwrap_or(i32::MAX)
}

fn read(
    state: &mut CollectionEpisodesPaging,
    more: bool,
    group: Option<String>,
) -> CollectionEpisodesOutcome {
    // Another group replaces a pending read; anything else waits for it.
    if state.loading && (more || group == state.group) {
        return CollectionEpisodesOutcome::Ignored;
    }
    // A continuation is single use; a failed or missing one restarts from
    // the newest page.
    let cursor = state.cursor.take();
    if more && cursor.is_none() {
        return CollectionEpisodesOutcome::Ignored;
    }
    let cleared = group != state.group;
    if cleared {
        state.keys.clear();
        state.group.clone_from(&group);
        state.more = false;
    }
    state.loading = true;
    state.appending = more;
    state.failed = false;
    state.request = state.request.saturating_add(1);
    CollectionEpisodesOutcome::Read {
        request: state.request,
        cursor: if more { cursor } else { None },
        group: if more { None } else { group },
        cleared,
    }
}

fn page(
    state: &mut CollectionEpisodesPaging,
    page: Vec<CatalogResourceKey>,
    next_cursor: Option<String>,
    groups: Vec<String>,
    group: Option<String>,
) -> CollectionEpisodesOutcome {
    // A later page adds to the listed episodes; the newest replaces them.
    // Each episode is listed once, where it was first read.
    let shown = if state.appending {
        std::mem::take(&mut state.keys)
    } else {
        Vec::new()
    };
    let mut keys: Vec<CatalogResourceKey> = Vec::with_capacity(shown.len() + page.len());
    let mut entries = Vec::with_capacity(shown.len() + page.len());
    for (position, key) in shown.into_iter().enumerate() {
        if !keys.contains(&key) {
            keys.push(key);
            entries.push(CatalogEntrySource::Previous {
                index: index(position),
            });
        }
    }
    for (position, key) in page.into_iter().enumerate() {
        if !keys.contains(&key) {
            keys.push(key);
            entries.push(CatalogEntrySource::Page {
                index: index(position),
            });
        }
    }
    // The provider's group, or else the one asked for if it is offered.
    let group = group.or_else(|| state.group.take().filter(|asked| groups.contains(asked)));
    *state = CollectionEpisodesPaging {
        keys,
        loading: false,
        appending: false,
        loaded: true,
        more: next_cursor.is_some(),
        failed: false,
        groups,
        group,
        cursor: next_cursor,
        request: state.request,
    };
    CollectionEpisodesOutcome::Listed { entries }
}

fn failed(state: &mut CollectionEpisodesPaging) -> CollectionEpisodesOutcome {
    state.loading = false;
    state.appending = false;
    state.loaded = true;
    state.more = false;
    state.failed = true;
    CollectionEpisodesOutcome::FailureShown
}

/// Apply events in order to a collection's episode listing (`None`: nothing
/// read) and return its state with one outcome per event.
///
/// A read takes the single-use continuation: the next page reads after it,
/// and the newest page, or a failed read, discards it. While a read runs,
/// another of the listed group's reads is ignored; choosing another of the
/// collection's groups replaces it, clearing the listed episodes, and the
/// replaced read's answer is ignored. A later page adds its new episodes
/// after the listed ones; an episode read again keeps its first place. A
/// failure keeps the listed episodes and offers no next page.
#[export]
pub fn collection_episodes_apply(
    state: Option<CollectionEpisodesPaging>,
    events: Vec<CollectionEpisodesEvent>,
) -> CollectionEpisodesApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            CollectionEpisodesEvent::Load { more } => {
                let group = state.group.clone();
                read(&mut state, more, group)
            }
            CollectionEpisodesEvent::SelectGroup { group } => {
                if state.group.as_ref() == Some(&group) || !state.groups.contains(&group) {
                    CollectionEpisodesOutcome::Ignored
                } else {
                    read(&mut state, false, Some(group))
                }
            }
            CollectionEpisodesEvent::Page {
                request,
                keys,
                next_cursor,
                groups,
                group,
            } => {
                if state.loading && request == state.request {
                    page(&mut state, keys, next_cursor, groups, group)
                } else {
                    CollectionEpisodesOutcome::Superseded
                }
            }
            CollectionEpisodesEvent::Failed { request } => {
                if state.loading && request == state.request {
                    failed(&mut state)
                } else {
                    CollectionEpisodesOutcome::Superseded
                }
            }
        })
        .collect();
    CollectionEpisodesApplied { state, outcomes }
}

/// The button below a collection's episodes. Its action follows the
/// listing: reading shows progress and does nothing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CollectionEpisodesFooter {
    /// The first page is being read.
    Loading,
    /// A next page is being read.
    LoadingMore,
    /// The read failed or listed nothing: read the newest page again.
    Retry,
    /// Read the next page.
    More,
}

/// The footer below a collection's episodes: shown while a page is read,
/// after a failure, or while another page follows; `None` otherwise.
/// `listed`: an episode is listed.
#[export]
pub fn collection_episodes_footer(
    loading: bool,
    failed: bool,
    more: bool,
    listed: bool,
) -> Option<CollectionEpisodesFooter> {
    if !(loading || failed || more) {
        return None;
    }
    Some(if loading && !listed {
        CollectionEpisodesFooter::Loading
    } else if loading {
        CollectionEpisodesFooter::LoadingMore
    } else if failed || !listed {
        CollectionEpisodesFooter::Retry
    } else {
        CollectionEpisodesFooter::More
    })
}
