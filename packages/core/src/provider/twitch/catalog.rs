//! Twitch Helix catalog requests and their rules, as Android's
//! `TwitchHelixTransport.kt` and `TwitchProviderCatalog.kt` make and check
//! them: the request URLs, the route guard that admits only those URLs, what
//! an answer's status means for the request (refresh, retry or fail),
//! continuation and live-status paging, and the checks of a page against
//! the request that asked for it.
//!
//! Hosts send each request with the catalog grant, read the answer with the
//! parsers in `helix.rs`, keep their continuations and carry out the plans.
//! No token enters this module; request URLs hold only public IDs, logins,
//! a search and Twitch's own cursors.

use crate::catalog::CatalogPageFailure;
use crate::export;
use crate::provider::{catalog_retry_at_ms, text, time, url};
use crate::timing::sha256::hex_digest;

use super::helix::{
    TwitchHelixBroadcaster, TwitchHelixBroadcasterPage, TwitchHelixStreamPage, TwitchHelixVideo,
    TwitchHelixVideoPage,
};
use super::oauth::form_encoded;

const HELIX: &str = "https://api.twitch.tv/helix/";
/// Rows asked for on every listed page.
const PAGE_SIZE: &str = "20";
/// Rows asked for on a Following page: it is read whole (#1178), so a full
/// Helix page at a time.
const FOLLOWING_PAGE_SIZE: &str = "100";
/// IDs in one users or streams request.
const MAX_IDS: usize = 100;
/// Searches, in UTF-16 units.
const MAX_SEARCH_UNITS: usize = 160;
/// Continuation cursors, in UTF-16 units.
const MAX_CURSOR_UNITS: usize = 2048;
/// The longest query the route guard reads.
const MAX_QUERY_BYTES: usize = 32_768;
/// The latest schedule start Android writes: the end of year 9999.
const MAX_SCHEDULE_START_MS: i64 = 253_402_300_799_999;
/// Pages one listing follows before its continuations are refused.
const MAX_CURSOR_HOPS: usize = 256;
/// Stream pages one live-status check reads.
const MAX_LIVE_PAGES: i32 = 16;
/// The pause before a 503 answer's single retry.
const SERVICE_RETRY_MS: i64 = 250;

/// The Helix endpoint a request reads.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchHelixOperation {
    /// `channels/followed`.
    Followed,
    /// `streams/followed`.
    FollowedStreams,
    /// `search/channels`.
    Search,
    /// `users`.
    Users,
    /// `streams`.
    Streams,
    /// `videos`.
    Videos,
    /// `schedule`.
    Schedule,
}

/// One of the catalog's Helix requests. Listed pages ask for 20 rows (100
/// for Following's reads) and continue after `after`, Twitch's cursor.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchHelixQuery {
    /// The channels `user_id` follows.
    Following {
        user_id: String,
        after: Option<String>,
    },
    /// The live streams of the channels `user_id` follows.
    FollowedStreams {
        user_id: String,
        after: Option<String>,
    },
    /// Channels matching `query`, live or not.
    Search {
        query: String,
        after: Option<String>,
    },
    /// Users by ID: 1 to 100, repeated IDs asked once.
    UsersById { ids: Vec<String> },
    /// One user by login.
    UserByLogin { login: String },
    /// Live streams: of these users (none for every live stream).
    Streams {
        user_ids: Vec<String>,
        after: Option<String>,
    },
    /// One video by ID.
    Video { id: String },
    /// A broadcaster's videos of every type, newest first.
    Videos {
        broadcaster_id: String,
        after: Option<String>,
    },
    /// A broadcaster's schedule from `start_epoch_ms`, one page.
    Schedule {
        broadcaster_id: String,
        start_epoch_ms: i64,
    },
}

fn valid_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=32).contains(&bytes.len()) && bytes[0] != b'0' && bytes.iter().all(u8::is_ascii_digit)
}

fn valid_login(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn valid_cursor(value: &str) -> bool {
    (1..=MAX_CURSOR_UNITS).contains(&text::utf16_len(value)) && text::plain(value)
}

fn valid_search(value: &str) -> bool {
    (1..=MAX_SEARCH_UNITS).contains(&text::utf16_len(value))
        && text::plain(value)
        && value.trim_matches(text::kotlin_space) == value
}

/// 1 to 100 valid IDs, each asked once in their first order.
fn ids(values: &[String]) -> Option<Vec<&str>> {
    if !(1..=MAX_IDS).contains(&values.len()) || !values.iter().all(|id| valid_id(id)) {
        return None;
    }
    let mut distinct: Vec<&str> = Vec::with_capacity(values.len());
    for value in values {
        if !distinct.contains(&value.as_str()) {
            distinct.push(value);
        }
    }
    Some(distinct)
}

/// A listed page's fields: 20 rows, after the cursor.
fn page(after: &Option<String>) -> Option<Vec<(&'static str, String)>> {
    page_of(PAGE_SIZE, after)
}

/// A page's fields: `size` rows, after the cursor.
fn page_of(size: &str, after: &Option<String>) -> Option<Vec<(&'static str, String)>> {
    let mut fields = vec![("first", size.to_owned())];
    if let Some(after) = after {
        if !valid_cursor(after) {
            return None;
        }
        fields.push(("after", after.clone()));
    }
    Some(fields)
}

/// Java's `Instant.toString()` for a millisecond instant of years 1970 to
/// 9999: `1970-01-01T00:16:40.123Z`, the fraction only when not zero.
fn instant_text(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(86_400_000);
    let of_day = epoch_ms.rem_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let millis = of_day % 1000;
    let seconds = of_day / 1000;
    let fraction = if millis == 0 {
        String::new()
    } else {
        format!(".{millis:03}")
    };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}{fraction}Z",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    )
}

fn operation_path(operation: TwitchHelixOperation) -> &'static str {
    match operation {
        TwitchHelixOperation::Followed => "channels/followed",
        TwitchHelixOperation::FollowedStreams => "streams/followed",
        TwitchHelixOperation::Search => "search/channels",
        TwitchHelixOperation::Users => "users",
        TwitchHelixOperation::Streams => "streams",
        TwitchHelixOperation::Videos => "videos",
        TwitchHelixOperation::Schedule => "schedule",
    }
}

/// The endpoint `query` reads.
#[export]
pub fn twitch_helix_operation(query: TwitchHelixQuery) -> TwitchHelixOperation {
    operation(&query)
}

fn operation(query: &TwitchHelixQuery) -> TwitchHelixOperation {
    match query {
        TwitchHelixQuery::Following { .. } => TwitchHelixOperation::Followed,
        TwitchHelixQuery::FollowedStreams { .. } => TwitchHelixOperation::FollowedStreams,
        TwitchHelixQuery::Search { .. } => TwitchHelixOperation::Search,
        TwitchHelixQuery::UsersById { .. } | TwitchHelixQuery::UserByLogin { .. } => {
            TwitchHelixOperation::Users
        }
        TwitchHelixQuery::Streams { .. } => TwitchHelixOperation::Streams,
        TwitchHelixQuery::Video { .. } | TwitchHelixQuery::Videos { .. } => {
            TwitchHelixOperation::Videos
        }
        TwitchHelixQuery::Schedule { .. } => TwitchHelixOperation::Schedule,
    }
}

fn fields(query: &TwitchHelixQuery) -> Option<Vec<(&'static str, String)>> {
    let id = |value: &String| valid_id(value).then(|| value.clone());
    Some(match query {
        TwitchHelixQuery::Following { user_id, after }
        | TwitchHelixQuery::FollowedStreams { user_id, after } => {
            let mut fields = vec![("user_id", id(user_id)?)];
            fields.extend(page_of(FOLLOWING_PAGE_SIZE, after)?);
            fields
        }
        TwitchHelixQuery::Search { query, after } => {
            if !valid_search(query) {
                return None;
            }
            let mut fields = vec![("query", query.clone()), ("live_only", "false".to_owned())];
            fields.extend(page(after)?);
            fields
        }
        TwitchHelixQuery::UsersById { ids: values } => ids(values)?
            .into_iter()
            .map(|value| ("id", value.to_owned()))
            .collect(),
        TwitchHelixQuery::UserByLogin { login } => {
            if !valid_login(login) {
                return None;
            }
            vec![("login", login.clone())]
        }
        TwitchHelixQuery::Streams { user_ids, after } => {
            let mut fields: Vec<(&'static str, String)> = if user_ids.is_empty() {
                Vec::new()
            } else {
                ids(user_ids)?
                    .into_iter()
                    .map(|value| ("user_id", value.to_owned()))
                    .collect()
            };
            fields.extend(page(after)?);
            fields
        }
        TwitchHelixQuery::Video { id: video } => vec![("id", id(video)?)],
        TwitchHelixQuery::Videos {
            broadcaster_id,
            after,
        } => {
            let mut fields = vec![
                ("user_id", id(broadcaster_id)?),
                ("type", "all".to_owned()),
                ("sort", "time".to_owned()),
            ];
            fields.extend(page(after)?);
            fields
        }
        TwitchHelixQuery::Schedule {
            broadcaster_id,
            start_epoch_ms,
        } => {
            if !(0..=MAX_SCHEDULE_START_MS).contains(start_epoch_ms) {
                return None;
            }
            let mut fields = vec![
                ("broadcaster_id", id(broadcaster_id)?),
                ("start_time", instant_text(*start_epoch_ms)),
            ];
            fields.extend(page(&None)?);
            fields
        }
    })
}

fn url_of(query: &TwitchHelixQuery) -> Option<String> {
    let fields = fields(query)?;
    let query_text = fields
        .iter()
        .map(|(key, value)| format!("{}={}", form_encoded(key), form_encoded(value)))
        .collect::<Vec<_>>()
        .join("&");
    Some(format!(
        "{HELIX}{}?{query_text}",
        operation_path(operation(query))
    ))
}

/// The request URL for `query`: `https://api.twitch.tv/helix/…` with its
/// fields form-encoded (as Java's `URLEncoder` and `URLSearchParams` write
/// them) in a fixed order. `None` when an ID, login, search or cursor is
/// refused: IDs are digits without a leading zero (1 to 32), logins
/// `[a-z0-9_]{1,64}`, a search 1 to 160 UTF-16 units without surrounding
/// white space, cursors 1 to 2,048 units, both without control or BMP
/// format characters, and a schedule start within years 1970 to 9999.
#[export]
pub fn twitch_helix_url(query: TwitchHelixQuery) -> Option<String> {
    url_of(&query)
}

/// `application/x-www-form-urlencoded` decoded: `+` is a space.
fn form_decoded(part: &str) -> Option<String> {
    url::percent_decoded(&part.replace('+', " "))
}

/// Whether `url` is exactly the URL of one of the catalog's requests
/// ([`twitch_helix_url`]): the route guard's check, admitting no other host,
/// port, user info, path, field, order, encoding or fragment.
#[export]
pub fn twitch_helix_url_valid(url: String) -> bool {
    parsed_query(&url).is_some_and(|query| url_of(&query).as_deref() == Some(url.as_str()))
}

/// The request `url` would be, read field by field; the caller compares its
/// canonical URL.
fn parsed_query(url: &str) -> Option<TwitchHelixQuery> {
    let rest = url.strip_prefix(HELIX)?;
    let (path, query) = rest.split_once('?')?;
    if query.len() > MAX_QUERY_BYTES {
        return None;
    }
    let mut fields: Vec<(String, String)> = Vec::new();
    for part in query.split('&') {
        let (key, value) = part.split_once('=')?;
        if key.is_empty() {
            return None;
        }
        fields.push((form_decoded(key)?, form_decoded(value)?));
    }
    let one = |key: &str| -> Option<String> {
        fields
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.clone())
    };
    let all = |key: &str| -> Vec<String> {
        fields
            .iter()
            .filter(|(name, _)| name == key)
            .map(|(_, value)| value.clone())
            .collect()
    };
    let after = one("after");
    Some(match path {
        "channels/followed" => TwitchHelixQuery::Following {
            user_id: one("user_id")?,
            after,
        },
        "streams/followed" => TwitchHelixQuery::FollowedStreams {
            user_id: one("user_id")?,
            after,
        },
        "search/channels" => TwitchHelixQuery::Search {
            query: one("query")?,
            after,
        },
        "users" => match one("login") {
            Some(login) => TwitchHelixQuery::UserByLogin { login },
            None => TwitchHelixQuery::UsersById { ids: all("id") },
        },
        "streams" => TwitchHelixQuery::Streams {
            user_ids: all("user_id"),
            after,
        },
        "videos" => match one("id") {
            Some(id) => TwitchHelixQuery::Video { id },
            None => TwitchHelixQuery::Videos {
                broadcaster_id: one("user_id")?,
                after,
            },
        },
        "schedule" => TwitchHelixQuery::Schedule {
            broadcaster_id: one("broadcaster_id")?,
            start_epoch_ms: time::rfc3339_epoch_ms(&one("start_time")?)?,
        },
        _ => return None,
    })
}

/// The retries a catalog operation has spent: its one refresh after a 401
/// and its one retry after a 503.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchHelixRetries {
    pub refreshed: bool,
    pub retried_service: bool,
}

/// What a Helix answer's status means for the catalog operation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchHelixStatusPlan {
    /// Read the body with the operation's parser.
    Read,
    /// Refresh the grant once, then repeat the whole operation with it.
    Refresh,
    /// Send the same request again after `after_ms`.
    Retry { after_ms: i64 },
    /// The operation fails; a rate limit says when to retry.
    Failed {
        failure: CatalogPageFailure,
        retry_at_ms: Option<i64>,
    },
}

/// What status `status` means for a request to `operation` (Android's
/// `TwitchProviderCatalog.execute`). 200 is read, and a schedule's 404 (no
/// schedule). The first 401 refreshes the grant and a second needs access,
/// as 403 does. The first 503 is retried after 250 ms and a second is
/// temporary. 429 is rate limited until `retry_at_ms` (Twitch's reset, see
/// [`crate::twitch_helix_retry_at_ms`]) or a minute from `now_wall_ms`,
/// within the next day. Every other status is temporary.
#[export]
pub fn twitch_helix_status_plan(
    operation: TwitchHelixOperation,
    status: i32,
    retry_at_ms: Option<i64>,
    retries: TwitchHelixRetries,
    now_wall_ms: i64,
) -> TwitchHelixStatusPlan {
    let failed = |failure| TwitchHelixStatusPlan::Failed {
        failure,
        retry_at_ms: None,
    };
    match status {
        200 => TwitchHelixStatusPlan::Read,
        404 if operation == TwitchHelixOperation::Schedule => TwitchHelixStatusPlan::Read,
        401 if !retries.refreshed => TwitchHelixStatusPlan::Refresh,
        401 | 403 => failed(CatalogPageFailure::AccessRequired),
        429 => TwitchHelixStatusPlan::Failed {
            failure: CatalogPageFailure::RateLimited,
            retry_at_ms: Some(catalog_retry_at_ms(retry_at_ms, now_wall_ms)),
        },
        503 if !retries.retried_service => TwitchHelixStatusPlan::Retry {
            after_ms: SERVICE_RETRY_MS,
        },
        _ => failed(CatalogPageFailure::Temporary),
    }
}

/// What a listed page's continuation allows.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchHelixCursorStep {
    /// The listing ends here.
    End,
    /// The next page may be read; keep `visited` with its cursor.
    Next { visited: Vec<String> },
    /// A cursor seen before in this listing, or past 256 pages: the page is
    /// refused as temporary.
    Refused,
}

/// Whether a listing may continue with `next`, given the `visited` keys kept
/// with the cursor that asked for this page (empty for a first page).
/// Cursors are kept as SHA-256 keys, so a host need not keep their text.
#[export]
pub fn twitch_helix_cursor_step(
    visited: Vec<String>,
    next: Option<String>,
) -> TwitchHelixCursorStep {
    let Some(next) = next else {
        return TwitchHelixCursorStep::End;
    };
    let key = hex_digest(next.as_bytes());
    if visited.len() >= MAX_CURSOR_HOPS || visited.contains(&key) {
        return TwitchHelixCursorStep::Refused;
    }
    let mut visited = visited;
    visited.push(key);
    TwitchHelixCursorStep::Next { visited }
}

/// A live-status check in progress: the broadcasters found live, the cursors
/// read and the pages read.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchLiveIdsState {
    pub found: Vec<String>,
    pub visited: Vec<String>,
    pub pages: i32,
}

/// The next step of a live-status check.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchLiveIdsStep {
    /// These broadcasters are live; the others are not.
    Done { found: Vec<String> },
    /// Read the streams page after `after` with the same IDs.
    Next {
        state: TwitchLiveIdsState,
        after: String,
    },
    /// A stream of another broadcaster, a repeated cursor or more than 16
    /// pages: temporary.
    Refused,
}

/// Which of `ids` are live (Android's `liveIds`): their streams are read
/// together (`TwitchHelixQuery::Streams` with every ID), following the pages
/// until each is found or there is no next page. `state` is `None` for the
/// first page. A host with no IDs reads nothing: none is live.
#[export]
pub fn twitch_live_ids_step(
    ids: Vec<String>,
    state: Option<TwitchLiveIdsState>,
    page: TwitchHelixStreamPage,
) -> TwitchLiveIdsStep {
    let mut state = state.unwrap_or(TwitchLiveIdsState {
        found: Vec::new(),
        visited: Vec::new(),
        pages: 0,
    });
    if !(0..MAX_LIVE_PAGES).contains(&state.pages)
        || page
            .items
            .iter()
            .any(|stream| !ids.contains(&stream.broadcaster.id))
    {
        return TwitchLiveIdsStep::Refused;
    }
    state.pages += 1;
    for stream in page.items {
        if !state.found.contains(&stream.broadcaster.id) {
            state.found.push(stream.broadcaster.id);
        }
    }
    let mut wanted: Vec<&String> = Vec::new();
    for id in &ids {
        if !wanted.contains(&id) {
            wanted.push(id);
        }
    }
    let Some(after) = page
        .next_cursor
        .filter(|_| state.found.len() != wanted.len())
    else {
        return TwitchLiveIdsStep::Done { found: state.found };
    };
    let key = hex_digest(after.as_bytes());
    if state.visited.contains(&key) || state.pages >= MAX_LIVE_PAGES {
        return TwitchLiveIdsStep::Refused;
    }
    state.visited.push(key);
    TwitchLiveIdsStep::Next { state, after }
}

/// `ids` as the live reads that check them: each ID once, in order, at most
/// 100 to a read (Helix's limit for one streams request). Each read is a
/// [`TwitchHelixQuery::Streams`] followed with [`twitch_live_ids_step`]. No
/// IDs need no read.
#[export]
pub fn twitch_live_batches(ids: Vec<String>) -> Vec<Vec<String>> {
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if !unique.contains(&id) {
            unique.push(id);
        }
    }
    unique.chunks(MAX_IDS).map(<[String]>::to_vec).collect()
}

/// A user lookup's key: an ID or a login.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchHelixUserKey {
    Id { id: String },
    Login { login: String },
}

/// An exact lookup's answer.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchHelixExactUser {
    Found {
        user: TwitchHelixBroadcaster,
    },
    /// No such user.
    Missing,
    /// Another page, several rows or another user: temporary.
    Refused,
}

/// A users page as the answer to an exact lookup by `key` (Android's
/// `exactUser`): one matching row, or none on a single page.
#[export]
pub fn twitch_helix_exact_user(
    page: TwitchHelixBroadcasterPage,
    key: TwitchHelixUserKey,
) -> TwitchHelixExactUser {
    if page.next_cursor.is_some() || page.items.len() > 1 {
        return TwitchHelixExactUser::Refused;
    }
    let Some(user) = page.items.into_iter().next() else {
        return TwitchHelixExactUser::Missing;
    };
    let matches = match key {
        TwitchHelixUserKey::Id { id } => user.id == id,
        TwitchHelixUserKey::Login { login } => user.login == login,
    };
    if matches {
        TwitchHelixExactUser::Found { user }
    } else {
        TwitchHelixExactUser::Refused
    }
}

/// An exact video lookup's answer.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchHelixExactVideo {
    Found {
        video: TwitchHelixVideo,
    },
    /// No such video.
    Missing,
    /// Another page, several rows or another video: temporary.
    Refused,
}

/// A videos page as the answer to a lookup of video `id` (Android's
/// `exactVideo`).
#[export]
pub fn twitch_helix_exact_video(page: TwitchHelixVideoPage, id: String) -> TwitchHelixExactVideo {
    if page.next_cursor.is_some()
        || page.items.len() > 1
        || page.items.iter().any(|video| video.id != id)
    {
        return TwitchHelixExactVideo::Refused;
    }
    match page.items.into_iter().next() {
        Some(video) => TwitchHelixExactVideo::Found { video },
        None => TwitchHelixExactVideo::Missing,
    }
}

/// Whether every video on a broadcaster's videos page is that broadcaster's;
/// a page with another's is temporary.
#[export]
pub fn twitch_helix_videos_owned(page: TwitchHelixVideoPage, broadcaster_id: String) -> bool {
    page.items
        .iter()
        .all(|video| video.broadcaster_id == broadcaster_id)
}

/// Whether a channel is live now, from its own streams page.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchHelixLiveCheck {
    Live,
    Offline,
    /// Several rows, another channel, or an empty page that continues:
    /// temporary.
    Refused,
}

/// A streams page for one broadcaster's `user_id` and `login` (Android's
/// `begin`): one exact row proves it live; an empty page proves it offline
/// only without a next page. A next page beside the one row is accepted, as
/// Helix may return one (#887).
#[export]
pub fn twitch_helix_live_check(
    page: TwitchHelixStreamPage,
    user_id: String,
    login: String,
) -> TwitchHelixLiveCheck {
    if page.items.is_empty() {
        return if page.next_cursor.is_some() {
            TwitchHelixLiveCheck::Refused
        } else {
            TwitchHelixLiveCheck::Offline
        };
    }
    if page.items.len() > 1
        || page
            .items
            .iter()
            .any(|stream| stream.broadcaster.id != user_id || stream.broadcaster.login != login)
    {
        return TwitchHelixLiveCheck::Refused;
    }
    TwitchHelixLiveCheck::Live
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instants_match_java() {
        assert_eq!(instant_text(0), "1970-01-01T00:00:00Z");
        assert_eq!(instant_text(1_000_123), "1970-01-01T00:16:40.123Z");
        assert_eq!(instant_text(100), "1970-01-01T00:00:00.100Z");
        assert_eq!(instant_text(951_782_400_000), "2000-02-29T00:00:00Z");
        assert_eq!(
            instant_text(MAX_SCHEDULE_START_MS),
            "9999-12-31T23:59:59.999Z"
        );
        for ms in [
            0,
            1,
            999,
            86_399_999,
            951_782_400_000,
            1_791_590_400_123,
            MAX_SCHEDULE_START_MS,
        ] {
            assert_eq!(time::rfc3339_epoch_ms(&instant_text(ms)), Some(ms));
        }
    }
}
