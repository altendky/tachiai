//! ABEMA's answers read by the app itself: the public channel list and the
//! account's My List and History, with the HTTP rules they share. Ported
//! from Android's `AbemaChannelMetadata.kt`, `AbemaMyListProjection.kt`,
//! `AbemaHistoryProjection.kt` and their HTTP transports. Answers read inside
//! the embedded provider page stay there.
//!
//! Hosts make the request (with the account bearer for My List), check the
//! status, read at most the stated limit with strict UTF-8, and pass the
//! body here. Only public identities and titles leave; a provider
//! continuation is returned for the host to keep privately.

mod account;
mod approval;
mod authorization;
mod bootstrap;
mod bootstrap_policy;
mod bundles;
mod cdn_review;
mod channel_catalog;
mod collections;
mod device_link;
mod device_session;
mod discovery;
mod guest;
mod listing;
mod manifest;
mod manifest_audit;
mod media;
mod metadata_read;
mod metadata_runtime;
mod one_time_password;
mod paging;
mod projection;
mod replay_length;
mod reply;
mod request;
mod series;
mod slot_authority;
mod source;
mod start_timing;
mod subscription;
mod timeline;
mod title;

pub use account::*;
pub use approval::*;
pub use authorization::*;
pub use bootstrap::*;
pub use bootstrap_policy::*;
pub use bundles::*;
pub use cdn_review::*;
pub use channel_catalog::*;
pub use collections::*;
pub use device_link::*;
pub use device_session::*;
pub use discovery::*;
pub use guest::*;
pub use listing::*;
pub use manifest::*;
pub use manifest_audit::*;
pub use media::*;
pub use metadata_read::*;
pub use metadata_runtime::*;
pub use one_time_password::*;
pub use paging::*;
pub use projection::*;
pub use replay_length::*;
pub use request::*;
pub use series::*;
pub use slot_authority::*;
pub use source::*;
pub use start_timing::*;
pub use subscription::*;
pub use timeline::*;
pub use title::*;

use crate::export;
use crate::provider::strict::{self, Strict, StrictRefusal};
use crate::provider::{text, time};

/// The longest channel list or My List body, in bytes.
const RESPONSE_BYTES: usize = 512 * 1024;
/// Channels in one listing.
const MAX_CHANNELS: usize = 500;
/// References on one My List page.
const MAX_MY_LIST_PAGE: usize = 20;
/// Dataset rows, and slot IDs in one reference, on one My List page.
const MAX_MY_LIST_ROWS: usize = 500;
/// Nesting and values the strict reader admits.
const MAX_DEPTH: usize = 32;
const MAX_VALUES: usize = 16_000;
/// Titles and channel names, in UTF-16 units.
const MAX_TITLE_UNITS: usize = 160;
/// Provider continuations, in UTF-16 units.
const MAX_CONTINUATION_UNITS: usize = 2048;
/// A Retry-After value is believed at most this far ahead.
const RETRY_MAXIMUM_MS: i64 = 86_400_000;

/// ABEMA response limits, for hosts reading the body.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaResponseLimits {
    /// The longest channel list or My List body a host reads.
    pub response_bytes: i32,
    /// Entries on one My List page.
    pub my_list_page: i32,
    /// Channels in one channel list.
    pub channels: i32,
}

/// ABEMA response limits.
#[export]
pub fn abema_response_limits() -> AbemaResponseLimits {
    AbemaResponseLimits {
        response_bytes: RESPONSE_BYTES as i32,
        my_list_page: MAX_MY_LIST_PAGE as i32,
        channels: MAX_CHANNELS as i32,
    }
}

/// The longest one ABEMA provider request runs before the host gives up on
/// it: a guest, profile, media token, program, gateway, region, channel, slot
/// or license request, from sending it to its whole answer. Android's helper
/// times each request this long (`native-bootstrap.js`); the app's guest and
/// provider frame use the same value (#1258).
const REQUEST_MS: i32 = 15_000;
/// The longest one metadata or account setup run takes on Android, from its
/// start to its answer: a series page, an episode, a slot, the schedule, a
/// search, a page's replay lengths or the account's validation context.
const METADATA_RUN_MS: i32 = 45_000;
/// A native ABEMA request's connection and each read's wait (Android's
/// channel, My List and account transports, whose whole request the other
/// limits bound).
const SOCKET_MS: i32 = 10_000;

/// ABEMA request limits, for hosts making provider requests.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRequestLimits {
    /// The longest one provider request runs, in milliseconds.
    pub request_ms: i32,
    /// The longest one metadata or account setup run takes, in milliseconds.
    pub metadata_run_ms: i32,
    /// The longest a native request waits to connect, in milliseconds.
    pub connect_ms: i32,
    /// The longest a native request waits for each read of its answer, in
    /// milliseconds.
    pub read_ms: i32,
}

/// ABEMA request limits: 15 s for one request, 45 s for a metadata run, and
/// 10 s for a native request's connection and for each of its reads.
#[export]
pub fn abema_request_limits() -> AbemaRequestLimits {
    AbemaRequestLimits {
        request_ms: REQUEST_MS,
        metadata_run_ms: METADATA_RUN_MS,
        connect_ms: SOCKET_MS,
        read_ms: SOCKET_MS,
    }
}

/// A refused ABEMA answer. It carries nothing from the body.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaResponseError {
    /// Malformed JSON, a missing or mistyped field, a bad identity or title,
    /// a repeated row or a reference without its row.
    InvalidResponse,
    /// Over a size or count limit.
    ResponseLimit,
}

const INVALID: AbemaResponseError = AbemaResponseError::InvalidResponse;
const LIMIT: AbemaResponseError = AbemaResponseError::ResponseLimit;

/// A public ABEMA channel.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaChannel {
    pub id: String,
    /// The provider's name, trimmed.
    pub name: String,
}

/// What a My List entry is, as a catalog intent.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaIntent {
    Video,
    Collection,
    Broadcast,
}

/// One My List entry: a public identity and title.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaCollectionEntry {
    /// `episode`, `series`, `slot`, `slot_group` or `live_event`.
    pub kind: String,
    /// The content ID; for a slot, `channelId/slotId`.
    pub identity: String,
    pub intent: AbemaIntent,
    /// The provider's title, trimmed.
    pub title: String,
}

/// One My List or History page, in the account's order with repeats removed, and the
/// provider continuation for the next page. The continuation is for the
/// host's next request only.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaCollectionPage {
    pub entries: Vec<AbemaCollectionEntry>,
    pub next: Option<String>,
}

fn body(text: &str) -> Result<Strict, AbemaResponseError> {
    if text.len() > RESPONSE_BYTES {
        return Err(LIMIT);
    }
    strict_body(text)
}

fn strict_body(text: &str) -> Result<Strict, AbemaResponseError> {
    strict::parse(text, MAX_DEPTH, MAX_VALUES).map_err(|refusal| match refusal {
        StrictRefusal::Limit => LIMIT,
        StrictRefusal::Invalid => INVALID,
    })
}

/// The outcome of the strict JSON check alone.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaJsonCheck {
    Accepted,
    /// Malformed JSON, a repeated key or an unpaired surrogate escape.
    InvalidResponse,
    /// Over the nesting or value limit.
    ResponseLimit,
}

/// The strict JSON check alone, for app-owned JSON a host still decodes
/// itself (the embedded runtime's projections): RFC 8259 only, no repeated
/// key, no unpaired surrogate escape, at most 32 levels and 16,000 values.
/// The caller bounds the size.
#[export]
pub fn abema_json_check(body_text: String) -> AbemaJsonCheck {
    match strict_body(&body_text) {
        Ok(_) => AbemaJsonCheck::Accepted,
        Err(AbemaResponseError::InvalidResponse) => AbemaJsonCheck::InvalidResponse,
        Err(AbemaResponseError::ResponseLimit) => AbemaJsonCheck::ResponseLimit,
    }
}

fn valid_id(value: &str, maximum: usize) -> bool {
    let bytes = value.as_bytes();
    (1..=maximum).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// A catalog title: trimmed, 1 to 160 units, no control or BMP format unit.
fn catalog_title(value: &str) -> Option<String> {
    let trimmed = value.trim();
    text::display(trimmed, MAX_TITLE_UNITS).then(|| trimmed.to_owned())
}

/// `GET /v1/channels`: every channel's ID and name, in the provider's order.
/// Other fields (playback URLs among them) are ignored. A listing is no
/// evidence of live state, region access or entitlement.
///
/// IDs are `[A-Za-z0-9][A-Za-z0-9_-]*` of 1 to 64 characters and unique;
/// names 1 to 160 units without a control or BMP format unit, and not blank.
#[export]
pub fn abema_channels(body_text: String) -> Result<Vec<AbemaChannel>, AbemaResponseError> {
    if body_text.len() > RESPONSE_BYTES {
        return Err(LIMIT);
    }
    let root = strict::parse(&body_text, MAX_DEPTH, MAX_VALUES).map_err(|_| INVALID)?;
    let channels = root
        .get("channels")
        .and_then(Strict::as_array)
        .ok_or(INVALID)?;
    if channels.len() > MAX_CHANNELS {
        return Err(LIMIT);
    }
    let mut seen = std::collections::HashSet::new();
    channels
        .iter()
        .map(|channel| {
            if !channel.is_object() {
                return Err(INVALID);
            }
            let id = channel.get("id").and_then(Strict::as_str).ok_or(INVALID)?;
            let name = channel
                .get("name")
                .and_then(Strict::as_str)
                .ok_or(INVALID)?;
            if !valid_id(id, 64) || !seen.insert(id) {
                return Err(INVALID);
            }
            if !(1..=MAX_TITLE_UNITS).contains(&text::utf16_len(name)) || !text::plain(name) {
                return Err(INVALID);
            }
            Ok(AbemaChannel {
                id: id.to_owned(),
                name: catalog_title(name).ok_or(INVALID)?,
            })
        })
        .collect()
}

struct MyListType {
    wire: &'static str,
    array: &'static str,
    kind: &'static str,
    intent: AbemaIntent,
    max_id: usize,
}

const MY_LIST_TYPES: [MyListType; 5] = [
    MyListType {
        wire: "CONTENT_TYPE_PROGRAM",
        array: "programs",
        kind: "episode",
        intent: AbemaIntent::Video,
        max_id: 128,
    },
    MyListType {
        wire: "CONTENT_TYPE_SERIES",
        array: "series",
        kind: "series",
        intent: AbemaIntent::Collection,
        max_id: 128,
    },
    MyListType {
        wire: "CONTENT_TYPE_SLOT",
        array: "slots",
        kind: "slot",
        intent: AbemaIntent::Broadcast,
        max_id: 64,
    },
    MyListType {
        wire: "CONTENT_TYPE_SLOT_GROUP",
        array: "slotGroups",
        kind: "slot_group",
        intent: AbemaIntent::Collection,
        max_id: 128,
    },
    MyListType {
        wire: "CONTENT_TYPE_LIVE_EVENT",
        array: "liveEvents",
        kind: "live_event",
        intent: AbemaIntent::Broadcast,
        max_id: 128,
    },
];

fn my_list_id(value: Option<&Strict>, maximum: usize) -> Result<&str, AbemaResponseError> {
    value
        .and_then(Strict::as_str)
        .filter(|id| valid_id(id, maximum))
        .ok_or(INVALID)
}

/// A My List title: 1 to 160 units, not blank, no control or format code
/// point (supplementary ones included), as Android's `safeMyListTitle`; then
/// trimmed as a catalog title.
fn my_list_title(value: Option<&Strict>) -> Result<String, AbemaResponseError> {
    let title = value.and_then(Strict::as_str).ok_or(INVALID)?;
    if !abema_collection_title_valid(title.to_owned()) {
        return Err(INVALID);
    }
    catalog_title(title).ok_or(INVALID)
}

/// Whether `value` is a usable My List or History title as given: 1 to 160
/// units, not blank, without a control or format character in any plane.
/// The page parsers return it trimmed.
#[export]
pub fn abema_collection_title_valid(value: String) -> bool {
    (1..=MAX_TITLE_UNITS).contains(&text::utf16_len(&value))
        && !value.trim().is_empty()
        && !value
            .chars()
            .any(|character| character.is_control() || text::is_format(character))
}

/// Whether `value` can be sent as a My List continuation: 1 to 2,048 units
/// without a control, format or surrogate unit (so nothing outside the BMP).
#[export]
pub fn abema_collection_continuation_valid(value: String) -> bool {
    (1..=MAX_CONTINUATION_UNITS).contains(&text::utf16_len(&value))
        && text::plain(&value)
        && value
            .chars()
            .all(|character| u32::from(character) < 0x1_0000)
}

/// One of the account's read-only collections.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaCollection {
    MyList,
    History,
}

/// The one fixed request of a collection's page (Android's
/// `abemaCollectionRequestUri`): at most 20 entries with live events, My
/// List newest updated first with its dataset, continuing from `next`
/// (written as Java's `URLEncoder` writes it). `None` for a continuation
/// [`abema_collection_continuation_valid`] refuses.
#[export]
pub fn abema_collection_url(collection: AbemaCollection, next: Option<String>) -> Option<String> {
    let base = match collection {
        AbemaCollection::MyList => {
            "https://api.p-c3-e.abema-tv.com/v1/mylist?limit=20&order=updated_at_desc&withDataSet=true&include=liveEvent"
        }
        AbemaCollection::History => {
            "https://api.p-c3-e.abema-tv.com/v1/video/viewing/histories?limit=20&include=liveEvent"
        }
    };
    match next {
        None => Some(base.to_owned()),
        Some(next) if abema_collection_continuation_valid(next.clone()) => {
            Some(format!("{base}&next={}", request::form_encode(&next)))
        }
        Some(_) => None,
    }
}

/// `GET /v1/mylist?…&withDataSet=true`: references join their dataset rows
/// by type and exact ID. A missing join fails the page rather than guessing a
/// title or reporting an empty collection. Repeated references are listed
/// once; availability is not stated.
#[export]
pub fn abema_my_list(body_text: String) -> Result<AbemaCollectionPage, AbemaResponseError> {
    let root = body(&body_text)?;
    let references = root
        .get("mylist")
        .and_then(Strict::as_array)
        .ok_or(INVALID)?;
    if references.len() > MAX_MY_LIST_PAGE {
        return Err(LIMIT);
    }
    let empty = Strict::Object(Vec::new());
    let dataset = match root.get("dataSet") {
        None | Some(Strict::Null) if references.is_empty() => &empty,
        Some(dataset) if dataset.is_object() => dataset,
        _ => return Err(INVALID),
    };
    let mut joins = Vec::with_capacity(MY_LIST_TYPES.len());
    let mut count = 0;
    for kind in &MY_LIST_TYPES {
        let rows = match dataset.get(kind.array) {
            None => &[][..],
            Some(rows) => rows.as_array().ok_or(INVALID)?,
        };
        count += rows.len();
        if count > MAX_MY_LIST_ROWS {
            return Err(LIMIT);
        }
        let mut items: Vec<(&str, AbemaCollectionEntry)> = Vec::with_capacity(rows.len());
        for row in rows {
            if !row.is_object() {
                return Err(INVALID);
            }
            let id = my_list_id(row.get("id"), kind.max_id)?;
            let title = my_list_title(row.get("title"))?;
            let identity = if kind.kind == "slot" {
                format!("{}/{id}", my_list_id(row.get("channelId"), 64)?)
            } else {
                id.to_owned()
            };
            if items.iter().any(|(seen, _)| *seen == id) {
                return Err(INVALID);
            }
            items.push((
                id,
                AbemaCollectionEntry {
                    kind: kind.kind.to_owned(),
                    identity,
                    intent: kind.intent,
                    title,
                },
            ));
        }
        joins.push(items);
    }
    let mut entries = Vec::new();
    for reference in references {
        if !reference.is_object() {
            return Err(INVALID);
        }
        let wire = reference
            .get("contentType")
            .and_then(Strict::as_str)
            .ok_or(INVALID)?;
        let index = MY_LIST_TYPES
            .iter()
            .position(|kind| kind.wire == wire)
            .ok_or(INVALID)?;
        let id = my_list_id(reference.get("contentId"), MY_LIST_TYPES[index].max_id)?;
        if let Some(group) = reference.get("slotGroupId") {
            let group = group.as_str().ok_or(INVALID)?;
            if !group.is_empty() {
                my_list_id(Some(&Strict::String(group.to_owned())), 128)?;
            }
        }
        if let Some(slots) = reference.get("slotIds") {
            let slots = slots.as_array().ok_or(INVALID)?;
            if slots.len() > MAX_MY_LIST_ROWS {
                return Err(LIMIT);
            }
            for slot in slots {
                my_list_id(Some(slot), 64)?;
            }
        }
        let entry = joins[index]
            .iter()
            .find(|(seen, _)| *seen == id)
            .map(|(_, entry)| entry)
            .ok_or(INVALID)?;
        push_once(&mut entries, entry);
    }
    Ok(AbemaCollectionPage {
        entries,
        next: next_page(&root)?,
    })
}

struct HistoryType {
    number: f64,
    symbol: &'static str,
    array: &'static str,
    kind: &'static str,
    intent: AbemaIntent,
    max_id: usize,
}

const HISTORY_TYPES: [HistoryType; 3] = [
    HistoryType {
        number: 1.0,
        symbol: "TIMESHIFT",
        array: "timeshifts",
        kind: "slot",
        intent: AbemaIntent::Broadcast,
        max_id: 64,
    },
    HistoryType {
        number: 2.0,
        symbol: "VOD",
        array: "vods",
        kind: "episode",
        intent: AbemaIntent::Video,
        max_id: 128,
    },
    HistoryType {
        number: 3.0,
        symbol: "LIVE_EVENT",
        array: "liveEvents",
        kind: "live_event",
        intent: AbemaIntent::Broadcast,
        max_id: 128,
    },
];

/// The page's `paging.next`: absent, `null` or empty for none.
fn next_page(root: &Strict) -> Result<Option<String>, AbemaResponseError> {
    match root.get("paging") {
        None | Some(Strict::Null) => Ok(None),
        Some(paging) if paging.is_object() => match paging.get("next") {
            None => Ok(None),
            Some(Strict::String(next)) if next.is_empty() => Ok(None),
            Some(Strict::String(next)) if abema_collection_continuation_valid(next.clone()) => {
                Ok(Some(next.clone()))
            }
            Some(_) => Err(INVALID),
        },
        Some(_) => Err(INVALID),
    }
}

/// Appends `entry` unless the same resource is already listed.
fn push_once(entries: &mut Vec<AbemaCollectionEntry>, entry: &AbemaCollectionEntry) {
    if !entries.iter().any(|shown| {
        shown.kind == entry.kind && shown.identity == entry.identity && shown.intent == entry.intent
    }) {
        entries.push(entry.clone());
    }
}

/// `GET /v1/users/{id}/histories?…&withDataSet=true`: references join the
/// dataset's timeshifts, VODs and live events by type (its name or number)
/// and `sourceId`. `histories` must be present; `null` is an empty page.
/// Progress, viewing time, completion and entitlement are not read.
#[export]
pub fn abema_history(body_text: String) -> Result<AbemaCollectionPage, AbemaResponseError> {
    let root = body(&body_text)?;
    let empty_list = Strict::Array(Vec::new());
    let references = match root.get("histories") {
        Some(Strict::Null) => &empty_list,
        Some(references @ Strict::Array(_)) => references,
        _ => return Err(INVALID),
    };
    let references = references.as_array().ok_or(INVALID)?;
    if references.len() > MAX_MY_LIST_PAGE {
        return Err(LIMIT);
    }
    let empty = Strict::Object(Vec::new());
    let dataset = match root.get("dataSet") {
        None | Some(Strict::Null) if references.is_empty() => &empty,
        Some(dataset) if dataset.is_object() => dataset,
        _ => return Err(INVALID),
    };
    let mut joins = Vec::with_capacity(HISTORY_TYPES.len());
    let mut count = 0;
    for kind in &HISTORY_TYPES {
        let rows = match dataset.get(kind.array) {
            None | Some(Strict::Null) => &[][..],
            Some(rows) => rows.as_array().ok_or(INVALID)?,
        };
        count += rows.len();
        if count > MAX_MY_LIST_ROWS {
            return Err(LIMIT);
        }
        let mut items: Vec<(&str, AbemaCollectionEntry)> = Vec::with_capacity(rows.len());
        for row in rows {
            if !row.is_object() {
                return Err(INVALID);
            }
            let id = my_list_id(row.get("id"), kind.max_id)?;
            let title = my_list_title(row.get("title"))?;
            let identity = if kind.kind == "slot" {
                format!("{}/{id}", my_list_id(row.get("channelId"), 64)?)
            } else {
                id.to_owned()
            };
            if items.iter().any(|(seen, _)| *seen == id) {
                return Err(INVALID);
            }
            items.push((
                id,
                AbemaCollectionEntry {
                    kind: kind.kind.to_owned(),
                    identity,
                    intent: kind.intent,
                    title,
                },
            ));
        }
        joins.push(items);
    }
    let mut entries = Vec::new();
    for reference in references {
        if !reference.is_object() {
            return Err(INVALID);
        }
        let index = HISTORY_TYPES
            .iter()
            .position(|kind| match reference.get("type") {
                Some(Strict::String(symbol)) => symbol == kind.symbol,
                // As Android compares a JSON number's double value.
                Some(Strict::Number(number)) => number
                    .parse::<f64>()
                    .is_ok_and(|value| value == kind.number),
                _ => false,
            })
            .ok_or(INVALID)?;
        let id = my_list_id(reference.get("sourceId"), HISTORY_TYPES[index].max_id)?;
        let entry = joins[index]
            .iter()
            .find(|(seen, _)| *seen == id)
            .map(|(_, entry)| entry)
            .ok_or(INVALID)?;
        push_once(&mut entries, entry);
    }
    Ok(AbemaCollectionPage {
        entries,
        next: next_page(&root)?,
    })
}

/// Whether a channel list or My List answer's `Content-Type` is JSON with at
/// most a UTF-8 charset (`utf-8` or `utf8`, quoted or not), as Android's
/// transports accept.
#[export]
pub fn abema_json_content_type(value: Option<String>) -> bool {
    let Some(value) = value.filter(|value| text::utf16_len(value) <= 128) else {
        return false;
    };
    let parts: Vec<&str> = value.split(';').collect();
    if parts.len() > 2 || !parts[0].trim().eq_ignore_ascii_case("application/json") {
        return false;
    }
    let Some(charset) = parts.get(1) else {
        return true;
    };
    let pair: Vec<&str> = charset.split('=').collect();
    pair.len() == 2
        && pair[0].trim().eq_ignore_ascii_case("charset")
        && ["utf-8", "utf8", "\"utf-8\"", "\"utf8\""]
            .iter()
            .any(|accepted| pair[1].trim().eq_ignore_ascii_case(accepted))
}

/// When a rate-limited (429) channel list or My List request may be tried
/// again, from its `Retry-After` header at wall time `now_wall_ms`: 1 to 19
/// digits of seconds (at most a day), or an RFC 1123 date kept within the
/// next day and not before now. `None` when the header is absent or neither.
#[export]
pub fn abema_retry_at_ms(retry_after: Option<String>, now_wall_ms: i64) -> Option<i64> {
    let header = retry_after.filter(|header| text::utf16_len(header) <= 128)?;
    let value = header.trim();
    if value.is_empty() {
        return None;
    }
    let now = now_wall_ms.max(0);
    let maximum = now.saturating_add(RETRY_MAXIMUM_MS);
    if (1..=19).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && let Ok(seconds) = value.parse::<i64>()
    {
        return Some(now.saturating_add(seconds.min(86_400) * 1000));
    }
    time::rfc1123_epoch_ms(value).map(|epoch_ms| epoch_ms.clamp(now, maximum))
}
