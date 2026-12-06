//! Rules every provider catalog adapter shares (#991), ported from Android's
//! `TwitchProviderCatalog` and `AbemaChannelCatalog`: the search text a
//! catalog accepts and how far ahead a rate limit is believed.

use crate::export;
use crate::provider::text;

/// The longest search, in UTF-16 units (Android's `CatalogQuery`).
const MAX_SEARCH_UNITS: usize = 160;
/// When a provider states no usable retry time, a rate-limited request
/// retries after this.
const RETRY_FALLBACK_MS: i64 = 60_000;
/// A provider's retry time is believed at most this far ahead.
const RETRY_MAXIMUM_MS: i64 = 86_400_000;

/// A catalog search as the adapters send it: 1 to 160 UTF-16 units without a
/// control character or a BMP format character, trimmed of white space as
/// Kotlin trims it. `None` when it is refused or only white space.
#[export]
pub fn catalog_search_query(search: String) -> Option<String> {
    if !(1..=MAX_SEARCH_UNITS).contains(&text::utf16_len(&search)) || !text::plain(&search) {
        return None;
    }
    let trimmed = search.trim_matches(text::kotlin_space);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// When a rate-limited catalog request may be tried again at wall time
/// `now_wall_ms`: the provider's `retry_at_ms`, or a minute from now when it
/// stated none, kept within the next day and not before now (a negative
/// clock counts as zero).
#[export]
pub fn catalog_retry_at_ms(retry_at_ms: Option<i64>, now_wall_ms: i64) -> i64 {
    let now = now_wall_ms.max(0);
    let maximum = now.saturating_add(RETRY_MAXIMUM_MS);
    retry_at_ms
        .unwrap_or_else(|| now.saturating_add(RETRY_FALLBACK_MS))
        .clamp(now, maximum)
}
