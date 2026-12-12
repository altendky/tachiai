//! The rules around the account's My List and History (#1494): what a
//! collection's HTTP answer means, its access as the catalog shows it, and
//! which entries a page may hold. Android's `AbemaCollectionAccountBinding`
//! and `AbemaAccountCollectionsCatalog`, and the desktop's account owner and
//! page, apply them alike.

use super::{
    AbemaCollection, AbemaCollectionEntry, HISTORY_TYPES, MAX_MY_LIST_PAGE, MY_LIST_TYPES,
    abema_collection_title_valid, valid_id,
};
use crate::export;
use crate::{AbemaAccountStatus, CatalogAccess};

/// What a collection page's HTTP status means.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaCollectionResponse {
    /// 200: the page, once its body is read.
    Page,
    /// 401 or 403: the saved account is no longer accepted for the list.
    AccessRequired,
    /// 429.
    RateLimited,
    /// Anything else.
    Temporary,
}

/// What a collection page's HTTP status means.
#[export]
pub fn abema_collection_response(status: i32) -> AbemaCollectionResponse {
    match status {
        200 => AbemaCollectionResponse::Page,
        401 | 403 => AbemaCollectionResponse::AccessRequired,
        429 => AbemaCollectionResponse::RateLimited,
        _ => AbemaCollectionResponse::Temporary,
    }
}

/// A list's access once its first page, read to prove it, has answered: a
/// page makes it available, a refusal needs the account again, and anything
/// else (a rate limit included) leaves it not verified.
#[export]
pub fn abema_collection_proof_access(response: AbemaCollectionResponse) -> CatalogAccess {
    match response {
        AbemaCollectionResponse::Page => CatalogAccess::Available,
        AbemaCollectionResponse::AccessRequired => CatalogAccess::AuthorizationRequired,
        AbemaCollectionResponse::RateLimited | AbemaCollectionResponse::Temporary => {
            CatalogAccess::NotVerified
        }
    }
}

/// A list's access from its first page's HTTP status (#1553): the proof
/// rule ([`abema_collection_proof_access`]), except that a 200 whose page
/// could not be read as a valid page of the list is not verified.
#[export]
pub fn abema_collection_first_page_access(status: i32, page_valid: bool) -> CatalogAccess {
    match abema_collection_response(status) {
        AbemaCollectionResponse::Page if !page_valid => CatalogAccess::NotVerified,
        response => abema_collection_proof_access(response),
    }
}

/// Where a validated account's list stands.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaCollectionState {
    /// No proof for the current validation, grant and route.
    Absent,
    /// Its first page is being read.
    Pending,
    /// Its first page answered ([`abema_collection_proof_access`]), or a
    /// later page was refused (authorization required).
    Proven { access: CatalogAccess },
}

/// A list's access as the catalog shows it, `None` while it is still being
/// found (Android's capabilities loading). `checking`: the saved account is
/// being read or checked. With nothing saved, the account needs
/// authorization, as Android's shared account access answers it (a guest
/// lease), whether the account is missing, paused, not verified, temporarily
/// failed or needing reconnection; a status that implies a saved account
/// (unverified, connected) or unusable storage is not verified. With an
/// account saved, an expired grant or a status needing reconnection needs
/// reconnection; otherwise the list's own proof decides.
#[export]
pub fn abema_catalog_access(
    checking: bool,
    saved: bool,
    expired: bool,
    status: AbemaAccountStatus,
    list: AbemaCollectionState,
) -> Option<CatalogAccess> {
    if !saved {
        return (!checking).then_some(match status {
            AbemaAccountStatus::Missing
            | AbemaAccountStatus::Paused
            | AbemaAccountStatus::NotVerified
            | AbemaAccountStatus::Temporary
            | AbemaAccountStatus::ReconnectRequired => CatalogAccess::AuthorizationRequired,
            AbemaAccountStatus::Unverified
            | AbemaAccountStatus::Connected
            | AbemaAccountStatus::StorageFailed => CatalogAccess::NotVerified,
        });
    }
    if expired || status == AbemaAccountStatus::ReconnectRequired {
        return Some(CatalogAccess::ReconnectRequired);
    }
    match list {
        AbemaCollectionState::Absent => (!checking).then_some(CatalogAccess::NotVerified),
        AbemaCollectionState::Pending => None,
        AbemaCollectionState::Proven { access } => Some(access),
    }
}

/// Whether a page of `collection` may be shown as it is: at most 20
/// entries, none repeated, each of a kind and intent the collection lists
/// (series and slot groups only in My List) with a valid identity (a slot's
/// `channelId/slotId`) and a usable title as given and already trimmed.
#[export]
pub fn abema_collection_entries_valid(
    collection: AbemaCollection,
    entries: Vec<AbemaCollectionEntry>,
) -> bool {
    entries.len() <= MAX_MY_LIST_PAGE
        && entries.iter().enumerate().all(|(index, entry)| {
            entry_valid(collection, entry)
                && !entries[..index].iter().any(|earlier| {
                    earlier.kind == entry.kind
                        && earlier.identity == entry.identity
                        && earlier.intent == entry.intent
                })
        })
}

fn entry_valid(collection: AbemaCollection, entry: &AbemaCollectionEntry) -> bool {
    let kinds: Vec<_> = match collection {
        AbemaCollection::MyList => MY_LIST_TYPES
            .iter()
            .map(|kind| (kind.kind, kind.intent, kind.max_id))
            .collect(),
        AbemaCollection::History => HISTORY_TYPES
            .iter()
            .map(|kind| (kind.kind, kind.intent, kind.max_id))
            .collect(),
    };
    let Some(&(kind, _, max_id)) = kinds
        .iter()
        .find(|(kind, intent, _)| *kind == entry.kind && *intent == entry.intent)
    else {
        return false;
    };
    let identity = if kind == "slot" {
        entry
            .identity
            .split_once('/')
            .is_some_and(|(channel, slot)| valid_id(channel, 64) && valid_id(slot, max_id))
    } else {
        valid_id(&entry.identity, max_id)
    };
    identity
        && abema_collection_title_valid(entry.title.clone())
        && entry.title.trim() == entry.title
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AbemaIntent;

    fn entry(kind: &str, identity: &str, intent: AbemaIntent) -> AbemaCollectionEntry {
        AbemaCollectionEntry {
            kind: kind.to_owned(),
            identity: identity.to_owned(),
            intent,
            title: "Title".to_owned(),
        }
    }

    #[test]
    fn series_only_in_my_list() {
        let series = vec![entry("series", "s1", AbemaIntent::Collection)];
        assert!(abema_collection_entries_valid(
            AbemaCollection::MyList,
            series.clone()
        ));
        assert!(!abema_collection_entries_valid(
            AbemaCollection::History,
            series
        ));
    }

    #[test]
    fn a_slot_names_its_channel() {
        let valid = vec![entry("slot", "channel/slot", AbemaIntent::Broadcast)];
        let bare = vec![entry("slot", "slot", AbemaIntent::Broadcast)];
        assert!(abema_collection_entries_valid(
            AbemaCollection::History,
            valid
        ));
        assert!(!abema_collection_entries_valid(
            AbemaCollection::History,
            bare
        ));
    }
}
