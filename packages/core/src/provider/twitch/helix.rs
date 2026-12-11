//! Twitch Helix catalog answers: followed channels, channel search, users,
//! live streams, videos and a channel's schedule. Ported from Android's
//! `TwitchCatalogMetadata.kt`.
//!
//! Hosts send the request with the catalog grant, read at most
//! [`TwitchHelixLimits::response_bytes`] of the body, and pass the status and
//! body here. Only the listed public fields are read; error text, account
//! e-mail, returned URLs, thumbnails and other nested values never leave
//! this module. A refused answer is [`TwitchHelixResponseError::InvalidResponse`],
//! carrying nothing from the body.

use serde_json::{Map, Value};

use super::{twitch_id_valid as valid_id, twitch_login_valid};
use crate::catalog::MAX_DURATION_SECONDS;
use crate::export;
use crate::provider::{json, text, time};

/// The longest Helix body read, in bytes.
const RESPONSE_BYTES: usize = 128 * 1024;
/// Rows on one Helix page.
const MAX_ROWS: usize = 100;
/// Listing continuations an account keeps, and live identities awaiting
/// confirmation (Android's `TwitchProviderCatalog` handles).
const MAX_HANDLES: usize = 32;
/// A row value longer than this, in UTF-16 units, refuses the page.
const MAX_FIELD_UNITS: usize = 2048;
/// Display names and titles.
const MAX_TEXT_UNITS: usize = 160;
/// Continuation cursors.
const MAX_CURSOR_UNITS: usize = 2048;
/// Schedule identifiers and timestamps.
const MAX_SCHEDULE_FIELD_UNITS: usize = 64;
/// Segments on one schedule page.
const MAX_SCHEDULE_SEGMENTS: usize = 25;
/// When Twitch states no reset, a rate-limited request retries after this.
const RATE_LIMIT_FALLBACK_MS: i64 = 60_000;
/// A rate-limit reset is believed at most this far ahead.
const RATE_LIMIT_MAXIMUM_MS: i64 = 86_400_000;

/// The only row fields read. Any other field is ignored, whatever its value.
const ROW_FIELDS: [&str; 12] = [
    "id",
    "login",
    "display_name",
    "broadcaster_id",
    "broadcaster_login",
    "broadcaster_name",
    "user_id",
    "user_login",
    "user_name",
    "is_live",
    "title",
    "type",
];
/// Read from video rows too: their length, as display metadata.
const DURATION_FIELD: &str = "duration";

/// Twitch Helix response limits, for hosts reading the body.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchHelixLimits {
    /// The longest body a host reads; a longer one is refused.
    pub response_bytes: i32,
    /// Rows on one page.
    pub max_rows: i32,
    /// Listing continuations kept per account; the oldest is forgotten
    /// first.
    pub max_continuations: i32,
    /// Live identities kept awaiting their confirmation per account.
    pub max_live_identities: i32,
    /// Broadcaster IDs one live check names (#1492).
    pub max_ids: i32,
}

/// Twitch Helix response limits.
#[export]
pub fn twitch_helix_limits() -> TwitchHelixLimits {
    TwitchHelixLimits {
        response_bytes: RESPONSE_BYTES as i32,
        max_rows: MAX_ROWS as i32,
        max_continuations: MAX_HANDLES as i32,
        max_live_identities: MAX_HANDLES as i32,
        max_ids: super::catalog::MAX_IDS as i32,
    }
}

/// A refused Helix answer. It carries nothing from the body.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchHelixResponseError {
    /// Another status, a malformed or oversized body, or a missing, mistyped
    /// or out-of-range field.
    InvalidResponse,
}

/// A Twitch channel (broadcaster).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchHelixBroadcaster {
    /// The broadcaster ID: digits without a leading zero.
    pub id: String,
    /// The current login, lower case.
    pub login: String,
    /// The display name.
    pub name: String,
    /// Live now: known from streams and search, not from users or followed
    /// channels.
    pub live: Option<bool>,
}

/// A live stream and its channel.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchHelixStream {
    /// The broadcast's own ID, not the channel's.
    pub id: String,
    /// The channel, live.
    pub broadcaster: TwitchHelixBroadcaster,
}

/// A published video (past broadcast, highlight or upload).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchHelixVideo {
    pub id: String,
    pub broadcaster_id: String,
    pub title: String,
    /// The length, when Twitch states a well-formed one of 1 second to 7
    /// days; otherwise unknown.
    pub duration_seconds: Option<i64>,
}

/// One page of channels, with the cursor for the next page.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchHelixBroadcasterPage {
    /// In Twitch's order; duplicates are kept.
    pub items: Vec<TwitchHelixBroadcaster>,
    pub next_cursor: Option<String>,
}

/// One page of live streams.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchHelixStreamPage {
    pub items: Vec<TwitchHelixStream>,
    pub next_cursor: Option<String>,
}

/// One page of videos.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchHelixVideoPage {
    pub items: Vec<TwitchHelixVideo>,
    pub next_cursor: Option<String>,
}

type Row = Map<String, Value>;

const INVALID: TwitchHelixResponseError = TwitchHelixResponseError::InvalidResponse;

fn valid_cursor(value: &str) -> bool {
    (1..=MAX_CURSOR_UNITS).contains(&text::utf16_len(value)) && text::plain(value)
}

fn id(row: &Row, key: &str) -> Result<String, TwitchHelixResponseError> {
    json::string(row, key)
        .filter(|value| valid_id(value))
        .map(str::to_owned)
        .ok_or(INVALID)
}

fn login(row: &Row, key: &str) -> Result<String, TwitchHelixResponseError> {
    json::string(row, key)
        .filter(|value| twitch_login_valid(value))
        .map(str::to_owned)
        .ok_or(INVALID)
}

fn display(row: &Row, key: &str) -> Result<String, TwitchHelixResponseError> {
    json::string(row, key)
        .filter(|value| text::display(value, MAX_TEXT_UNITS))
        .map(str::to_owned)
        .ok_or(INVALID)
}

/// The `pagination` object's cursor: absent, or a valid cursor.
fn next_cursor(fields: &Map<String, Value>) -> Result<Option<String>, TwitchHelixResponseError> {
    match fields.get("pagination") {
        None => Ok(None),
        Some(Value::Object(page)) => match page.get("cursor") {
            None => Ok(None),
            Some(Value::String(cursor)) if valid_cursor(cursor) => Ok(Some(cursor.clone())),
            Some(_) => Err(INVALID),
        },
        Some(_) => Err(INVALID),
    }
}

/// A read field's value must be a scalar, and a string at most 2,048 units.
fn scalar(value: &Value) -> bool {
    match value {
        Value::String(text) => text::utf16_len(text) <= MAX_FIELD_UNITS,
        Value::Null | Value::Bool(_) | Value::Number(_) => true,
        Value::Array(_) | Value::Object(_) => false,
    }
}

/// A 200 answer's rows (at most 100 objects) and next cursor.
fn rows<T>(
    status: i32,
    body: &str,
    item: impl Fn(&Row) -> Result<T, TwitchHelixResponseError>,
) -> Result<(Vec<T>, Option<String>), TwitchHelixResponseError> {
    if status != 200 {
        return Err(INVALID);
    }
    let fields = json::object(body, RESPONSE_BYTES).ok_or(INVALID)?;
    let Some(Value::Array(data)) = fields.get("data") else {
        return Err(INVALID);
    };
    if data.len() > MAX_ROWS {
        return Err(INVALID);
    }
    let items = data
        .iter()
        .map(|row| {
            let Value::Object(row) = row else {
                return Err(INVALID);
            };
            if ROW_FIELDS
                .iter()
                .any(|key| row.get(*key).is_some_and(|value| !scalar(value)))
            {
                return Err(INVALID);
            }
            item(row)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((items, next_cursor(&fields)?))
}

fn broadcaster_page(
    status: i32,
    body: &str,
    item: impl Fn(&Row) -> Result<TwitchHelixBroadcaster, TwitchHelixResponseError>,
) -> Result<TwitchHelixBroadcasterPage, TwitchHelixResponseError> {
    let (items, next_cursor) = rows(status, body, item)?;
    Ok(TwitchHelixBroadcasterPage { items, next_cursor })
}

/// `GET /helix/channels/followed`: the channels the account follows. Live
/// state is unknown.
#[export]
pub fn twitch_helix_following(
    status: i32,
    body: String,
) -> Result<TwitchHelixBroadcasterPage, TwitchHelixResponseError> {
    broadcaster_page(status, &body, |row| {
        Ok(TwitchHelixBroadcaster {
            id: id(row, "broadcaster_id")?,
            login: login(row, "broadcaster_login")?,
            name: display(row, "broadcaster_name")?,
            live: None,
        })
    })
}

/// `GET /helix/search/channels`: matching channels, each saying whether it is
/// live (`is_live` is required).
#[export]
pub fn twitch_helix_search(
    status: i32,
    body: String,
) -> Result<TwitchHelixBroadcasterPage, TwitchHelixResponseError> {
    broadcaster_page(status, &body, |row| {
        Ok(TwitchHelixBroadcaster {
            id: id(row, "id")?,
            login: login(row, "broadcaster_login")?,
            name: display(row, "display_name")?,
            live: Some(row.get("is_live").and_then(Value::as_bool).ok_or(INVALID)?),
        })
    })
}

/// `GET /helix/users`: the users asked for. Live state is unknown; an empty
/// page means no such user.
#[export]
pub fn twitch_helix_users(
    status: i32,
    body: String,
) -> Result<TwitchHelixBroadcasterPage, TwitchHelixResponseError> {
    broadcaster_page(status, &body, |row| {
        Ok(TwitchHelixBroadcaster {
            id: id(row, "id")?,
            login: login(row, "login")?,
            name: display(row, "display_name")?,
            live: None,
        })
    })
}

/// `GET /helix/streams`: live streams, each of `type` `live`.
#[export]
pub fn twitch_helix_streams(
    status: i32,
    body: String,
) -> Result<TwitchHelixStreamPage, TwitchHelixResponseError> {
    let (items, next_cursor) = rows(status, &body, |row| {
        if json::string(row, "type") != Some("live") {
            return Err(INVALID);
        }
        Ok(TwitchHelixStream {
            id: id(row, "id")?,
            broadcaster: TwitchHelixBroadcaster {
                id: id(row, "user_id")?,
                login: login(row, "user_login")?,
                name: display(row, "user_name")?,
                live: Some(true),
            },
        })
    })?;
    Ok(TwitchHelixStreamPage { items, next_cursor })
}

/// `GET /helix/videos`: videos of `type` `archive`, `highlight` or `upload`.
/// An empty page for an exact ID means the video is gone.
#[export]
pub fn twitch_helix_videos(
    status: i32,
    body: String,
) -> Result<TwitchHelixVideoPage, TwitchHelixResponseError> {
    let (items, next_cursor) = rows(status, &body, |row| {
        if !matches!(
            json::string(row, "type"),
            Some("archive" | "highlight" | "upload")
        ) {
            return Err(INVALID);
        }
        Ok(TwitchHelixVideo {
            id: id(row, "id")?,
            broadcaster_id: id(row, "user_id")?,
            title: display(row, "title")?,
            duration_seconds: row.get(DURATION_FIELD).and_then(duration_seconds),
        })
    })?;
    Ok(TwitchHelixVideoPage { items, next_cursor })
}

/// A Helix video length such as `1h2m3s`, `3m21s` or `45s` (#608): display
/// metadata only, so an absent or unexpected value is unknown.
fn duration_seconds(value: &Value) -> Option<i64> {
    let text = value.as_str()?;
    if text.is_empty() || text.len() > 12 {
        return None;
    }
    let mut rest = text.as_bytes();
    let mut total = 0;
    for (unit, digits, multiplier, maximum) in [
        (b'h', 3, 3_600, i64::MAX),
        (b'm', 2, 60, 59),
        (b's', 2, 1, 59),
    ] {
        let count = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
        if count == 0 || count > digits || rest.get(count) != Some(&unit) {
            continue;
        }
        let value = rest[..count]
            .iter()
            .fold(0, |value, digit| value * 10 + i64::from(digit - b'0'));
        if value > maximum {
            return None;
        }
        total += value * multiplier;
        rest = &rest[count + 1..];
    }
    (rest.is_empty() && (1..=MAX_DURATION_SECONDS).contains(&total)).then_some(total)
}

fn schedule_text(
    fields: &Map<String, Value>,
    key: &str,
) -> Result<String, TwitchHelixResponseError> {
    json::string(fields, key)
        .filter(|value| text::utf16_len(value) <= MAX_SCHEDULE_FIELD_UNITS)
        .map(str::to_owned)
        .ok_or(INVALID)
}

fn schedule_time(fields: &Map<String, Value>, key: &str) -> Result<i64, TwitchHelixResponseError> {
    time::rfc3339_epoch_ms(&schedule_text(fields, key)?).ok_or(INVALID)
}

/// `[start, end)` with `end` after `start`.
fn interval(fields: &Map<String, Value>) -> Result<(i64, i64), TwitchHelixResponseError> {
    let start = schedule_time(fields, "start_time")?;
    let end = schedule_time(fields, "end_time")?;
    if end <= start {
        return Err(INVALID);
    }
    Ok((start, end))
}

/// `GET /helix/schedule` for `broadcaster_id`: the earliest scheduled start
/// after `now_epoch_ms` on this page that is neither cancelled nor overlaps
/// the channel's vacation. `None` when there is none, or for status 404 (no
/// schedule). Every segment is checked, also after an eligible one. Context
/// only: it never changes a channel's availability or becomes a video.
#[export]
pub fn twitch_helix_schedule_start(
    status: i32,
    body: String,
    broadcaster_id: String,
    now_epoch_ms: i64,
) -> Result<Option<i64>, TwitchHelixResponseError> {
    if !valid_id(&broadcaster_id) || !(0..=time::MAX_EPOCH_MS).contains(&now_epoch_ms) {
        return Err(INVALID);
    }
    match status {
        404 => return Ok(None),
        200 => {}
        _ => return Err(INVALID),
    }
    let fields = json::object(&body, RESPONSE_BYTES).ok_or(INVALID)?;
    let Some(Value::Object(data)) = fields.get("data") else {
        return Err(INVALID);
    };
    let owner = schedule_text(data, "broadcaster_id")?;
    let Some(Value::Array(segments)) = data.get("segments") else {
        return Err(INVALID);
    };
    if segments.len() > MAX_SCHEDULE_SEGMENTS {
        return Err(INVALID);
    }
    let vacation = match data.get("vacation") {
        None => return Err(INVALID),
        Some(Value::Null) => None,
        Some(Value::Object(bounds)) => Some(interval(bounds)?),
        Some(_) => return Err(INVALID),
    };
    if !valid_id(&owner) || owner != broadcaster_id {
        return Err(INVALID);
    }
    next_cursor(&fields)?;
    let mut earliest: Option<i64> = None;
    for segment in segments {
        let Value::Object(segment) = segment else {
            return Err(INVALID);
        };
        let (start, end) = interval(segment)?;
        let canceled = match segment.get("canceled_until") {
            None => return Err(INVALID),
            Some(Value::Null) => false,
            Some(_) => {
                schedule_time(segment, "canceled_until")?;
                true
            }
        };
        let on_vacation = vacation.is_some_and(|(from, until)| start < until && end > from);
        if start > now_epoch_ms && !canceled && !on_vacation {
            earliest = Some(earliest.map_or(start, |earliest| earliest.min(start)));
        }
    }
    Ok(earliest)
}

/// When a rate-limited (429) Helix request may be tried again, from its
/// `Ratelimit-Reset` header (epoch seconds) at wall time `now_wall_ms`: the
/// reset, or a minute from now when the header is absent or not 1 to 20
/// ASCII digits, kept within the next day and not before now.
#[export]
pub fn twitch_helix_retry_at_ms(reset_header: Option<String>, now_wall_ms: i64) -> i64 {
    let now = now_wall_ms.clamp(0, i64::MAX - RATE_LIMIT_MAXIMUM_MS);
    let reset = reset_header
        .filter(|header| {
            (1..=20).contains(&header.len()) && header.bytes().all(|b| b.is_ascii_digit())
        })
        .and_then(|header| header.parse::<i64>().ok())
        .map(|seconds| seconds.saturating_mul(1000));
    reset
        .unwrap_or(now + RATE_LIMIT_FALLBACK_MS)
        .clamp(now, now + RATE_LIMIT_MAXIMUM_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations_follow_android() {
        let parse = |text: &str| duration_seconds(&Value::String(text.to_owned()));
        assert_eq!(parse("1h2m3s"), Some(3723));
        assert_eq!(parse("3m21s"), Some(201));
        assert_eq!(parse("45s"), Some(45));
        assert_eq!(parse("2h"), Some(7200));
        assert_eq!(parse("1h5s"), Some(3605));
        assert_eq!(parse("168h"), Some(604_800));
        for invalid in [
            "",
            "0s",
            "1h75m",
            "90s1h",
            "1:02:03",
            "PT1H",
            "1000h",
            "1h 2m",
            "169h",
            "1m60s",
            "999999999999s",
            "s",
            "h",
            "1h2h",
        ] {
            assert_eq!(parse(invalid), None, "{invalid}");
        }
        assert_eq!(duration_seconds(&Value::from(3723)), None);
    }
}
