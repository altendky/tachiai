//! The tabs and child lists a provider's catalog offers in Find streams, with
//! Android's labels (`AbemaChannelCatalog.kt`, `AbemaScheduleCatalog.kt`,
//! `AbemaSeriesChildrenCatalog.kt`, `AbemaCollectionTransport.kt` and
//! `TwitchProviderCatalog.kt`).
//!
//! Labels and structure, and what a Twitch account's state means for its
//! lists' access. Whether an account is usable is the host's: it depends on
//! the provider instance's account and route, and a platform without an
//! account (a browser's ABEMA) leaves out the lists that need one.

use crate::{
    CatalogAccess, CatalogEntryIntent, CatalogPageFailure, TwitchAccountState, TwitchAuthFailure,
    export,
};

/// A Find streams tab that lists one of the provider's collections.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CatalogTabLabel {
    /// The collection's identifier, such as `following` or `my_list`.
    pub id: String,
    pub title: String,
}

/// A listed item that opens its own list, such as a channel's programs.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CatalogChildLabel {
    /// The provider's resource kind, such as `channel` or `series`.
    pub kind: String,
    pub intent: CatalogEntryIntent,
    /// The item's action, such as "Browse programs".
    pub label: String,
    /// The child list's heading before the item's title, such as "Programs
    /// from".
    pub heading_prefix: String,
}

/// A provider catalog's Find streams tabs and child lists.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CatalogLabels {
    /// The first tab, which browses the provider's own list.
    pub browse_title: String,
    /// The collection tabs after it, in order.
    pub collections: Vec<CatalogTabLabel>,
    /// The collection shown first, or `None` for the browse tab.
    pub initial_collection: Option<String>,
    pub children: Vec<CatalogChildLabel>,
}

fn tab(id: &str, title: &str) -> CatalogTabLabel {
    CatalogTabLabel {
        id: id.to_owned(),
        title: title.to_owned(),
    }
}

fn child(kind: &str, intent: CatalogEntryIntent, label: &str, heading: &str) -> CatalogChildLabel {
    CatalogChildLabel {
        kind: kind.to_owned(),
        intent,
        label: label.to_owned(),
        heading_prefix: heading.to_owned(),
    }
}

/// ABEMA's catalog: its channels, then the schedule and the account's My
/// List and History; a channel lists its programs, a series or season its
/// episodes.
#[export]
pub fn abema_catalog_labels() -> CatalogLabels {
    CatalogLabels {
        browse_title: "Channels".to_owned(),
        collections: vec![
            tab("schedule", "Schedule"),
            tab("my_list", "My List"),
            tab("history", "History"),
        ],
        initial_collection: None,
        children: vec![
            child(
                "channel",
                CatalogEntryIntent::Channel,
                "Browse programs",
                "Programs from",
            ),
            child(
                "series",
                CatalogEntryIntent::Collection,
                "Browse episodes",
                "Episodes from",
            ),
            child(
                "season",
                CatalogEntryIntent::Collection,
                "Browse episodes",
                "Episodes from",
            ),
        ],
    }
}

/// Twitch's catalog: live channels, then the account's followed channels,
/// shown first, History and Continue watching; a broadcaster lists its
/// videos.
#[export]
pub fn twitch_catalog_labels() -> CatalogLabels {
    CatalogLabels {
        browse_title: "Live channels".to_owned(),
        collections: vec![
            tab("following", "Following"),
            tab("history", "History"),
            tab("continue_watching", "Continue watching"),
        ],
        initial_collection: Some("following".to_owned()),
        children: vec![child(
            "broadcaster",
            CatalogEntryIntent::Channel,
            "Browse videos",
            "Videos from",
        )],
    }
}

/// Twitch's catalog while the instance is not Tachiai's to read (removed, or
/// no longer Twitch), as Android's `TwitchLocalVideoImportCatalog` shows it
/// (#1492): one tab titled "All", with no collections or child lists. Every
/// list is not verified while it holds.
#[export]
pub fn twitch_catalog_denied_labels() -> CatalogLabels {
    CatalogLabels {
        browse_title: crate::text::BROWSE_ALL.to_owned(),
        collections: Vec::new(),
        initial_collection: None,
        children: Vec::new(),
    }
}

/// The access of a Twitch instance's lists while its account is not usable
/// (Android's `TwitchProviderCatalog.capabilities`), by the state its last
/// validation left and that validation's failure: a scope mismatch needs
/// more permission, a missing grant a connection, a grant that must
/// reconnect or was replaced a reconnection; anything else is not verified.
/// History is never verified, whatever the account.
#[export]
pub fn twitch_catalog_access(
    state: TwitchAccountState,
    failure: Option<TwitchAuthFailure>,
) -> CatalogAccess {
    match (state, failure) {
        (_, Some(TwitchAuthFailure::ScopeMismatch)) => CatalogAccess::ScopeRequired,
        (TwitchAccountState::Missing, _) => CatalogAccess::AuthorizationRequired,
        (TwitchAccountState::ReconnectRequired | TwitchAccountState::Superseded, _) => {
            CatalogAccess::ReconnectRequired
        }
        _ => CatalogAccess::NotVerified,
    }
}

/// Why a Twitch list request failed when its account's grant could not be
/// used, by the state the account's validation or refresh left (Android's
/// `TwitchProviderCatalog.accessFailure`): a missing grant, or one that must
/// reconnect or was replaced, needs access; an unverified one is not
/// verified; anything else is temporary.
#[export]
pub fn twitch_catalog_account_failure(state: TwitchAccountState) -> CatalogPageFailure {
    match state {
        TwitchAccountState::Missing
        | TwitchAccountState::ReconnectRequired
        | TwitchAccountState::Superseded => CatalogPageFailure::AccessRequired,
        TwitchAccountState::Unverified => CatalogPageFailure::NotVerified,
        _ => CatalogPageFailure::Temporary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_collections_are_listed() {
        for labels in [abema_catalog_labels(), twitch_catalog_labels()] {
            if let Some(initial) = &labels.initial_collection {
                assert!(labels.collections.iter().any(|tab| &tab.id == initial));
            }
        }
    }
}
