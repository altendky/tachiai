//! Twitch's listings as Android's catalog (`TwitchProviderCatalog`) scopes
//! and continues them (#1552): which listing a query asks for, the
//! continuations it hands out, each row once and a search row's
//! availability.

use std::collections::HashSet;

use crate::export;

use super::{twitch_helix_limits, twitch_public_id_valid};
use crate::catalog::CatalogResourceKey;
use crate::picker::StreamAvailability;
use crate::provider::catalog::catalog_search_query;

/// The listing a Twitch catalog query asks for.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchCatalogScope {
    /// The live channels: a query with no collection, search or parent.
    Live,
    /// The account's followed channels.
    Following,
    /// Channels matching `query`, the search as the core keeps it.
    Search { query: String },
    /// A broadcaster's videos.
    Videos { broadcaster_id: String },
    /// A refused query: invalid input.
    Invalid,
    /// A parent that lists nothing on Twitch: unsupported.
    Unsupported,
    /// History, which no supported path reads: not verified, before any
    /// request.
    NotVerified,
}

/// The listing a Twitch catalog query asks for, as Android's catalog reads
/// it: `history` is not verified; a search is refused when it is not one
/// ([`catalog_search_query`]) or comes with a collection or parent; the only
/// other collection is `following`; a parent must be a Twitch broadcaster
/// (`CHANNEL` intent, a valid ID), else it is unsupported; a query with none
/// of them is the live listing. A host's own collections (such as Continue
/// watching) are answered before this.
#[export]
pub fn twitch_catalog_scope(
    collection: Option<String>,
    search: Option<String>,
    parent: Option<CatalogResourceKey>,
) -> TwitchCatalogScope {
    if collection.as_deref() == Some("history") {
        return TwitchCatalogScope::NotVerified;
    }
    let search = match search {
        None => None,
        Some(search) => match catalog_search_query(search) {
            Some(query) => Some(query),
            None => return TwitchCatalogScope::Invalid,
        },
    };
    if (search.is_some() || collection.is_some()) && parent.is_some()
        || search.is_some() && collection.is_some()
        || collection.as_deref().is_some_and(|id| id != "following")
    {
        return TwitchCatalogScope::Invalid;
    }
    if let Some(parent) = parent {
        let broadcaster = parent.provider == "twitch"
            && parent.kind == "broadcaster"
            && parent.intent == "CHANNEL"
            && twitch_public_id_valid(parent.identity.clone());
        return if broadcaster {
            TwitchCatalogScope::Videos {
                broadcaster_id: parent.identity,
            }
        } else {
            TwitchCatalogScope::Unsupported
        };
    }
    match (collection, search) {
        (Some(_), _) => TwitchCatalogScope::Following,
        (None, Some(query)) => TwitchCatalogScope::Search { query },
        (None, None) => TwitchCatalogScope::Live,
    }
}

/// A listing's continuation, as Android's catalog keeps it: the host's
/// random `handle` shown in its place, the listing it continues (`scope`),
/// the host's `owner` (for example the account grant it was read under),
/// Twitch's `cursor` and the `visited` keys of
/// [`super::twitch_helix_cursor_step`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchContinuation {
    pub handle: String,
    pub scope: TwitchCatalogScope,
    pub owner: String,
    pub cursor: String,
    pub visited: Vec<String>,
}

/// A continuation handed back by a page request.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchContinuationTake {
    /// The listing continues: `continuation` is used, and gone from the
    /// `continuations` kept.
    Taken {
        continuations: Vec<TwitchContinuation>,
        continuation: TwitchContinuation,
    },
    /// An unknown handle, or another listing's or owner's: invalid input.
    /// The continuations kept are unchanged.
    Refused,
}

/// The `continuations` kept once `continuation` is added: newest last,
/// replacing one with the same handle, and the oldest forgotten past the
/// Helix limit's `max_continuations`.
#[export]
pub fn twitch_continuation_issue(
    continuations: Vec<TwitchContinuation>,
    continuation: TwitchContinuation,
) -> Vec<TwitchContinuation> {
    let mut kept: Vec<TwitchContinuation> = continuations
        .into_iter()
        .filter(|kept| kept.handle != continuation.handle)
        .collect();
    kept.push(continuation);
    let maximum = usize::try_from(twitch_helix_limits().max_continuations).unwrap_or(0);
    let excess = kept.len().saturating_sub(maximum);
    kept.drain(..excess);
    kept
}

/// The continuation `handle` names for a request for `scope` under `owner`:
/// each is used once, by the listing and owner that received it.
#[export]
pub fn twitch_continuation_take(
    continuations: Vec<TwitchContinuation>,
    handle: String,
    scope: TwitchCatalogScope,
    owner: String,
) -> TwitchContinuationTake {
    let Some(index) = continuations
        .iter()
        .position(|kept| kept.handle == handle && kept.scope == scope && kept.owner == owner)
    else {
        return TwitchContinuationTake::Refused;
    };
    let mut continuations = continuations;
    let continuation = continuations.remove(index);
    TwitchContinuationTake::Taken {
        continuations,
        continuation,
    }
}

/// Which of a page's rows to list, by index: each entry key once, its first
/// row.
#[export]
pub fn twitch_listing_distinct(keys: Vec<CatalogResourceKey>) -> Vec<i32> {
    let mut seen = HashSet::new();
    keys.into_iter()
        .enumerate()
        .filter(|(_, key)| seen.insert(key.clone()))
        .map(|(index, _)| index as i32)
        .collect()
}

/// A search row's availability: live, offline, or unknown when Twitch did
/// not say.
#[export]
pub fn twitch_search_availability(live: Option<bool>) -> StreamAvailability {
    match live {
        Some(true) => StreamAvailability::Live,
        Some(false) => StreamAvailability::Offline,
        None => StreamAvailability::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn continuation(handle: usize) -> TwitchContinuation {
        TwitchContinuation {
            handle: handle.to_string(),
            scope: TwitchCatalogScope::Live,
            owner: String::new(),
            cursor: format!("cursor-{handle}"),
            visited: Vec::new(),
        }
    }

    #[test]
    fn the_oldest_continuation_is_forgotten_past_the_limit() {
        let maximum = twitch_helix_limits().max_continuations as usize;
        let mut kept = Vec::new();
        for handle in 0..=maximum {
            kept = twitch_continuation_issue(kept, continuation(handle));
        }
        assert_eq!(kept.len(), maximum);
        assert_eq!(kept[0].handle, "1");
        assert_eq!(kept[maximum - 1].handle, maximum.to_string());
    }
}
