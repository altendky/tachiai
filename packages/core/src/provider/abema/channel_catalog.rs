//! ABEMA's public channel catalog, as Android's `AbemaChannelCatalog.kt`
//! lists it: what the channel list's status means, which channels a search
//! lists, the 20-channel pages a listing is shown in and a lookup's channel.
//!
//! Hosts fetch and read the list ([`super::abema_channels`]), keep the
//! listing and its continuations, and call these rules.

use crate::catalog::CatalogPageFailure;
use crate::export;
use crate::provider::catalog_retry_at_ms;

use super::{AbemaChannel, MAX_CHANNELS, valid_id};

/// Channels on one page of a listing.
const PAGE_SIZE: i32 = 20;
/// Channel IDs, in characters.
const MAX_CHANNEL_ID: usize = 64;

/// What the channel list's status means.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaChannelStatusPlan {
    /// Read the body.
    Read,
    /// The request fails; a rate limit says when to retry.
    Failed {
        failure: CatalogPageFailure,
        retry_at_ms: Option<i64>,
    },
}

/// What status `status` of the channel list means: 200 is read; 429 is rate
/// limited until `retry_at_ms` (the answer's `Retry-After`, see
/// [`crate::abema_retry_at_ms`]) or a minute from `now_wall_ms`, within the
/// next day; every other status is temporary.
#[export]
pub fn abema_channel_status_plan(
    status: i32,
    retry_at_ms: Option<i64>,
    now_wall_ms: i64,
) -> AbemaChannelStatusPlan {
    match status {
        200 => AbemaChannelStatusPlan::Read,
        429 => AbemaChannelStatusPlan::Failed {
            failure: CatalogPageFailure::RateLimited,
            retry_at_ms: Some(catalog_retry_at_ms(retry_at_ms, now_wall_ms)),
        },
        _ => AbemaChannelStatusPlan::Failed {
            failure: CatalogPageFailure::Temporary,
            retry_at_ms: None,
        },
    }
}

/// Java's `Character.toUpperCase(char)` for a BMP character: its simple
/// uppercase mapping.
fn simple_upper(character: char) -> char {
    let code = u32::from(character);
    // Greek letters with ypogegrammeni, whose full mapping has two characters.
    let titlecase = match code {
        0x1F80..=0x1F87 | 0x1F90..=0x1F97 | 0x1FA0..=0x1FA7 => Some(code + 8),
        0x1FB3 => Some(0x1FBC),
        0x1FC3 => Some(0x1FCC),
        0x1FF3 => Some(0x1FFC),
        _ => None,
    };
    if let Some(titlecase) = titlecase.and_then(char::from_u32) {
        return titlecase;
    }
    let mut mapped = character.to_uppercase();
    match (mapped.next(), mapped.next()) {
        (Some(single), None) => single,
        _ => character,
    }
}

/// Java's `Character.toLowerCase(char)` for a BMP character.
fn simple_lower(character: char) -> char {
    if character == '\u{130}' {
        return 'i';
    }
    let mut mapped = character.to_lowercase();
    match (mapped.next(), mapped.next()) {
        (Some(single), None) => single,
        _ => character,
    }
}

/// Kotlin's `Char.equals(other, ignoreCase = true)` on each UTF-16 unit, as
/// Java's `String.regionMatches` compares: a supplementary character's
/// surrogates only match themselves.
fn same_ignoring_case(first: char, second: char) -> bool {
    if first == second {
        return true;
    }
    if u32::from(first) > 0xFFFF || u32::from(second) > 0xFFFF {
        return false;
    }
    let (first, second) = (simple_upper(first), simple_upper(second));
    first == second || simple_lower(first) == simple_lower(second)
}

/// Kotlin's `contains(search, ignoreCase = true)`; also the model's provider
/// display names.
pub fn contains_ignoring_case(text: &str, search: &str) -> bool {
    let text: Vec<char> = text.chars().collect();
    let search: Vec<char> = search.chars().collect();
    search.is_empty()
        || text.windows(search.len()).any(|window| {
            window
                .iter()
                .zip(&search)
                .all(|(first, second)| same_ignoring_case(*first, *second))
        })
}

/// The channels a listing shows, by index in `channels`: every channel, or
/// with `search` (already [`crate::catalog_search_query`]) those whose name
/// or ID contains it, ignoring case as Kotlin does.
#[export]
pub fn abema_channel_search(channels: Vec<AbemaChannel>, search: Option<String>) -> Vec<i32> {
    channels
        .iter()
        .enumerate()
        .filter(|(_, channel)| {
            search.as_deref().is_none_or(|search| {
                contains_ignoring_case(&channel.name, search)
                    || contains_ignoring_case(&channel.id, search)
            })
        })
        .map(|(index, _)| index as i32)
        .collect()
}

/// One page of a channel listing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaChannelPage {
    /// The page lists the listing's channels from the requested offset up to
    /// this index (exclusive).
    pub end: i32,
    /// Whether another page follows.
    pub more: bool,
}

/// The page of a listing of `total` channels starting at `offset`: up to 20
/// channels, and whether more follow. `None` for an offset outside the
/// listing or more than 500 channels.
#[export]
pub fn abema_channel_page(offset: i32, total: i32) -> Option<AbemaChannelPage> {
    if !(0..=MAX_CHANNELS as i32).contains(&total) || !(0..=total).contains(&offset) {
        return None;
    }
    let end = (offset + PAGE_SIZE).min(total);
    Some(AbemaChannelPage {
        end,
        more: end < total,
    })
}

/// The channel ID a lookup asks for: the channel of a public link read from
/// `input` (`imported_channel_id`), otherwise `input` without surrounding
/// spaces. `None` when it is not a channel ID (`[A-Za-z0-9][A-Za-z0-9_-]*`,
/// at most 64 characters).
#[export]
pub fn abema_channel_lookup_id(
    input: String,
    imported_channel_id: Option<String>,
) -> Option<String> {
    let identity = imported_channel_id.unwrap_or_else(|| input.trim_matches(' ').to_owned());
    valid_id(&identity, MAX_CHANNEL_ID).then_some(identity)
}

/// The channel catalog's refusal of a browse that is not its channel
/// listing (#1553): My List and History, which the account's catalog lists,
/// are not verified here; any other collection is invalid input; a parent's
/// children are unsupported. `None` for the listing itself.
#[export]
pub fn abema_channel_browse_refusal(
    collection_id: Option<String>,
    parent: bool,
) -> Option<CatalogPageFailure> {
    match collection_id.as_deref() {
        Some("my_list" | "history") => Some(CatalogPageFailure::NotVerified),
        Some(_) => Some(CatalogPageFailure::InvalidInput),
        None if parent => Some(CatalogPageFailure::Unsupported),
        None => None,
    }
}

/// A failed episode or slot metadata read as the channel catalog passes it
/// on: a rate limit (retried when the host's bound allows), a temporary
/// failure, a missing resource and an unverified account stay what they
/// are; anything else is temporary.
#[export]
pub fn abema_metadata_catalog_failure(failure: CatalogPageFailure) -> CatalogPageFailure {
    match failure {
        CatalogPageFailure::RateLimited
        | CatalogPageFailure::Temporary
        | CatalogPageFailure::NotFound
        | CatalogPageFailure::NotVerified => failure,
        CatalogPageFailure::AccessRequired
        | CatalogPageFailure::Unsupported
        | CatalogPageFailure::InvalidInput => CatalogPageFailure::Temporary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn case_follows_java() {
        assert!(contains_ignoring_case("Abema News", "news"));
        assert!(contains_ignoring_case("ニュース", "ニュ"));
        assert!(contains_ignoring_case("İstanbul", "i"));
        assert!(contains_ignoring_case("\u{1F80}", "\u{1F88}"));
        assert!(!contains_ignoring_case("straße", "STRASSE"));
        assert!(!contains_ignoring_case("\u{10400}", "\u{10428}"));
    }
}
