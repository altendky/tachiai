//! ABEMA's timetable and search answers (#946), as Android's metadata
//! runtime reads them (`metadata-runtime.js` `parseScheduleText` and
//! `parseSearchText`), giving the projections its catalogs read
//! ([`super::abema_schedule_projection`], [`super::abema_search_projection`]).
//!
//! Hosts request the URLs [`crate::abema_request_url`] builds and pass each
//! 200 body. Only public identities, titles, lengths and times come out.

use std::collections::{HashMap, HashSet};

use super::reply::{self, Reach};
use super::request::SEARCH_MODULES;
use super::{
    AbemaResponseError, AbemaScheduleProjection, AbemaScheduleSlotProjection,
    AbemaSearchEntryProjection, AbemaSearchModuleProjection, valid_id,
};
use crate::export;
use crate::provider::strict::Strict;

const INVALID: AbemaResponseError = AbemaResponseError::InvalidResponse;

/// The runtime's reach for the timetable: 16 MiB, 600,000 values and 40,000
/// elements in one array (local bounds, not the provider's). About twice
/// the 8.6 MB answer of 2026-12-26, which outgrew 8 MiB (#1981).
const TIMETABLE: Reach = Reach {
    bytes: 16 * 1024 * 1024,
    depth: 24,
    values: 600_000,
    items: 40_000,
};
/// The runtime's reach for a search answer.
const SEARCH: Reach = Reach {
    bytes: 512 * 1024,
    depth: 24,
    values: 50_000,
    items: 1000,
};
/// Slots a schedule snapshot keeps.
const SCHEDULE_SLOTS: usize = 501;
/// The longest listed length, in seconds (a week).
const MAX_SECONDS: i64 = 604_800;
/// The latest scheduled time, in epoch seconds.
pub(super) const MAX_EPOCH_SECONDS: i64 = 99_999_999_999;
/// The projections' largest JSON text, in bytes (Android's
/// `ABEMA_SCHEDULE_PROJECTION_BYTES` and `ABEMA_SEARCH_PROJECTION_BYTES`).
pub(super) const SCHEDULE_PROJECTION_BYTES: usize = 256 * 1024;
pub(super) const SEARCH_PROJECTION_BYTES: usize = 64 * 1024;
/// Result groups an answer may hold, and the content groups it lists.
const MAX_ANSWER_MODULES: usize = 16;
const MAX_MODULES: usize = 6;
/// A content result group's rows in the summary, and on one of its pages.
pub(super) const SEARCH_SUMMARY_ROWS: usize = 8;
pub(super) const SEARCH_PAGE_ROWS: usize = 20;
/// The largest stated result count.
pub(super) const MAX_TOTAL: i64 = 1_000_000;
/// A listed identity's length, in characters.
const MAX_IDENTITY: usize = 256;

/// `YYYYMMDD`, a real date.
fn date(value: &str) -> bool {
    let digits = value.as_bytes();
    if digits.len() != 8 || !digits.iter().all(u8::is_ascii_digit) {
        return false;
    }
    let number = |range: std::ops::Range<usize>| value[range].parse::<u32>().unwrap_or(0);
    let (year, month, day) = (number(0..4), number(4..6), number(6..8));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    (1..=12).contains(&month) && day >= 1 && day <= days[month as usize - 1]
}

/// The projection's JSON length, which a host's projection may not exceed.
fn fits(value: &serde_json::Value, limit: usize) -> Result<(), AbemaResponseError> {
    let length = serde_json::to_string(value).map_err(|_| INVALID)?.len();
    if length > limit {
        return Err(AbemaResponseError::ResponseLimit);
    }
    Ok(())
}

/// `GET timetable/dataSet`: the schedule's slots, in the answer's order, of
/// every channel or, for a channel's snapshot (`channel_id`), of that
/// channel. The answer holds `slots`, `channels` and `availableDates` arrays:
/// channels with unique IDs and a string `name` when one is given, dates
/// unique real `YYYYMMDD` days, slots with unique IDs, a channel ID and a
/// string title. A slot is listed only when its title can be shown (1 to 160
/// UTF-16 units once trimmed, without a control or format character); any
/// other slot is left out rather than refusing every channel's schedule
/// (#1822). The first 501 listed slots are kept, `truncated` telling whether
/// more could be listed. A slot's length is its span, when its start and
/// end are safe integers 1 second to a week apart; the slot then also keeps
/// the start and end (epoch seconds from 1 to 99,999,999,999), both or
/// neither (#1754). The projection is at most 256 KiB as JSON.
#[export]
pub fn abema_timetable(
    body_text: String,
    channel_id: Option<String>,
) -> Result<AbemaScheduleProjection, AbemaResponseError> {
    let root = reply::parse(&body_text, TIMETABLE)?;
    let list = |key: &str| root.get(key).and_then(Strict::as_array).ok_or(INVALID);
    if !root.is_object() {
        return Err(INVALID);
    }
    let (slots, channels, dates) = (list("slots")?, list("channels")?, list("availableDates")?);
    let mut seen = HashSet::new();
    for channel in channels {
        let id = reply::id(channel.get("id"), 64)
            .filter(|_| channel.is_object())
            .ok_or(INVALID)?;
        let name = channel.get("name");
        if !seen.insert(id) || name.is_some() && reply::string(name).is_none() {
            return Err(INVALID);
        }
    }
    let mut seen = HashSet::new();
    for day in dates {
        let day = reply::string(Some(day)).ok_or(INVALID)?;
        if !date(day) || !seen.insert(day) {
            return Err(INVALID);
        }
    }
    let mut seen = HashSet::new();
    let mut listed = Vec::new();
    let mut matching = 0;
    for item in slots {
        let id = reply::id(item.get("id"), 64).filter(|_| item.is_object());
        let channel = reply::id(item.get("channelId"), 64);
        let (Some(id), Some(channel)) = (id, channel) else {
            return Err(INVALID);
        };
        if reply::string(item.get("title")).is_none() || !seen.insert(id) {
            return Err(INVALID);
        }
        // One title that cannot be shown leaves out only its slot (#1822).
        let Some(title) = reply::safe_text(item.get("title"), 160) else {
            continue;
        };
        if channel_id
            .as_deref()
            .is_some_and(|wanted| wanted != channel)
        {
            continue;
        }
        matching += 1;
        let start = reply::safe_integer(item.get("startAt"));
        let end = reply::safe_integer(item.get("endAt"));
        let span = match (start, end) {
            (Some(start), Some(end)) => end - start,
            _ => 0,
        };
        let length = (1..=MAX_SECONDS).contains(&span);
        let timed = length && start >= Some(1) && end <= Some(MAX_EPOCH_SECONDS);
        let times = |value: Option<i64>| value.filter(|_| timed);
        if listed.len() < SCHEDULE_SLOTS {
            listed.push(AbemaScheduleSlotProjection {
                channel_id: channel.to_owned(),
                slot_id: id.to_owned(),
                title,
                duration_seconds: length.then_some(span),
                start_at: times(start),
                end_at: times(end),
            });
        }
    }
    let truncated = matching > listed.len();
    let projection = AbemaScheduleProjection {
        slots: listed,
        truncated,
    };
    // The runtime's projection as it writes it.
    let slots: Vec<serde_json::Value> = projection
        .slots
        .iter()
        .map(|slot| {
            let mut value = serde_json::json!({
                "id": slot.slot_id, "channelId": slot.channel_id, "title": slot.title,
            });
            if let Some(seconds) = slot.duration_seconds {
                value["durationSeconds"] = seconds.into();
            }
            value["startAt"] = slot.start_at.into();
            value["endAt"] = slot.end_at.into();
            value
        })
        .collect();
    let mut text = serde_json::json!({ "slots": slots, "truncated": projection.truncated });
    if let Some(channel) = &channel_id {
        text["channelId"] = channel.as_str().into();
    }
    fits(&text, SCHEDULE_PROJECTION_BYTES)?;
    Ok(projection)
}

/// The runtime's `type`: an integer as itself, else a name's index.
fn content_type(value: Option<&Strict>, names: &[&str]) -> i64 {
    match value {
        Some(Strict::String(name)) => names
            .iter()
            .position(|known| known == name)
            .map_or(-1, |index| index as i64),
        value => reply::number(value)
            .filter(|number| number.fract() == 0.0 && number.abs() < 1e15)
            .map_or(-1, |number| number as i64),
    }
}

const ARMS: [&str; 5] = [
    "videoEpisode",
    "videoSeason",
    "videoSeries",
    "slot",
    "liveEvent",
];
const KINDS: [&str; 5] = ["episode", "season", "series", "slot", "live_event"];
const CONTENT_TYPES: [&str; 6] = [
    "CONTENT_TYPE_UNSPECIFIED",
    "CONTENT_TYPE_VIDEO_EPISODE",
    "CONTENT_TYPE_VIDEO_SEASON",
    "CONTENT_TYPE_VIDEO_SERIES",
    "CONTENT_TYPE_SLOT",
    "CONTENT_TYPE_LIVE_EVENT",
];
const MODULE_TYPES: [&str; 3] = [
    "MODULE_TYPE_UNSPECIFIED",
    "MODULE_TYPE_CONTENT",
    "MODULE_TYPE_SPOT",
];

/// `[a-z][a-z0-9_-]{0,63}`: a result group's ID.
fn module_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_-".contains(byte))
}

/// A search answer's results, given whether they are present: absent is
/// empty, otherwise an array.
fn results(container: &Strict) -> Result<&[Strict], AbemaResponseError> {
    match container.get("results") {
        None => Ok(&[]),
        Some(Strict::Array(items)) => Ok(items),
        Some(_) => Err(INVALID),
    }
}

/// One listed search result: its kind, identity and title.
fn search_entry(result: &Strict) -> Result<AbemaSearchEntryProjection, AbemaResponseError> {
    let content = reply::id(result.get("contentId"), 128).filter(|_| result.is_object());
    let data = reply::record(result.get("contentData"));
    let (Some(content), Some(data)) = (content, data) else {
        return Err(INVALID);
    };
    let kind = content_type(result.get("contentType"), &CONTENT_TYPES);
    let arm = usize::try_from(kind - 1)
        .ok()
        .and_then(|index| ARMS.get(index).map(|arm| (index, *arm)));
    let present: Vec<&str> = data
        .keys()
        .into_iter()
        .filter(|key| reply::given(data.get(key)))
        .collect();
    let Some((index, arm)) = arm else {
        return Err(INVALID);
    };
    if data.keys().iter().any(|key| !ARMS.contains(key)) || present != [arm] {
        return Err(INVALID);
    }
    let fields = reply::record(data.get(arm)).ok_or(INVALID)?;
    let kind = KINDS[index];
    let identity = match kind {
        "season" => {
            let series = reply::id(fields.get("seriesId"), 128).ok_or(INVALID)?;
            format!("{series}/{content}")
        }
        "slot" => {
            let channel = reply::id(fields.get("channelId"), 64).ok_or(INVALID)?;
            if !valid_id(content, 64) {
                return Err(INVALID);
            }
            format!("{channel}/{content}")
        }
        _ => content.to_owned(),
    };
    if identity.chars().count() > MAX_IDENTITY {
        return Err(INVALID);
    }
    Ok(AbemaSearchEntryProjection {
        kind: kind.to_owned(),
        id: identity,
        title: reply::safe_text(fields.get("title"), 160).ok_or(INVALID)?,
    })
}

/// `GET search/modules`: the summary's content result groups (`module_id`
/// `None`) or one group's page (`module_id`), in the answer's order. A
/// summary is an empty object or holds `modules`; a group's page holds that
/// `module`. Groups (at most 16) have unique IDs and `items`; spot groups in
/// a summary are skipped. A content group is one of the six search groups
/// (the requested one for a page), holds content `results` (at most 8 in a
/// summary, 20 in a page) and states a `totalItemCount` (absent is 0) of at
/// least its results and at most 1,000,000, and a `displayName` of 1 to 64
/// units. Each result is one episode, season, series, slot or live event,
/// with its ID (a season's prefixed by its series, a slot's by its channel),
/// listed once in its group and with the same title wherever it is listed.
/// At most six content groups, and the projection at most 64 KiB as JSON.
#[export]
pub fn abema_search_modules(
    body_text: String,
    module_id: Option<String>,
) -> Result<Vec<AbemaSearchModuleProjection>, AbemaResponseError> {
    let root = reply::parse(&body_text, SEARCH)?;
    if !root.is_object() {
        return Err(INVALID);
    }
    let summary = module_id.is_none();
    let single;
    let answered: &[Strict] = if summary {
        if root.keys().is_empty() {
            &[]
        } else {
            root.get("modules")
                .and_then(Strict::as_array)
                .ok_or(INVALID)?
        }
    } else {
        single = [reply::record(root.get("module")).ok_or(INVALID)?.clone()];
        &single
    };
    if answered.len() > MAX_ANSWER_MODULES {
        return Err(INVALID);
    }
    let mut modules = Vec::new();
    let mut ids = HashSet::new();
    let mut titles: HashMap<(String, String), String> = HashMap::new();
    for module in answered {
        let id = reply::string(module.get("id"))
            .filter(|id| module.is_object() && module_name(id))
            .ok_or(INVALID)?;
        let items = reply::record(module.get("items"));
        let (true, Some(items)) = (ids.insert(id), items) else {
            return Err(INVALID);
        };
        let kind = content_type(module.get("moduleType"), &MODULE_TYPES);
        if kind == 2 && summary {
            let spot = reply::record(items.get("spot"));
            match spot {
                Some(spot) if !reply::given(items.get("content")) => results(spot)?,
                _ => return Err(INVALID),
            };
            continue;
        }
        let content = reply::record(items.get("content"));
        let (1, Some(content)) = (kind, content) else {
            return Err(INVALID);
        };
        if !SEARCH_MODULES.contains(&id)
            || module_id.as_deref().is_some_and(|wanted| wanted != id)
            || reply::given(items.get("spot"))
        {
            return Err(INVALID);
        }
        let rows = results(content)?;
        let total = match module.get("totalItemCount") {
            None => Some(0),
            value => reply::safe_integer(value),
        };
        let limit = if summary {
            SEARCH_SUMMARY_ROWS
        } else {
            SEARCH_PAGE_ROWS
        };
        let total = total
            .filter(|total| {
                (0..=MAX_TOTAL).contains(total)
                    && *total >= rows.len() as i64
                    && rows.len() <= limit
            })
            .ok_or(INVALID)?;
        let mut entries = Vec::new();
        let mut listed = HashSet::new();
        for row in rows {
            let entry = search_entry(row)?;
            let key = (entry.kind.clone(), entry.id.clone());
            if !listed.insert(key.clone())
                || titles.get(&key).is_some_and(|title| *title != entry.title)
            {
                return Err(INVALID);
            }
            titles.insert(key, entry.title.clone());
            entries.push(entry);
        }
        modules.push(AbemaSearchModuleProjection {
            id: id.to_owned(),
            title: reply::safe_text(module.get("displayName"), 64).ok_or(INVALID)?,
            total: total as i32,
            entries,
        });
    }
    if modules.len() > MAX_MODULES || !summary && modules.len() != 1 {
        return Err(INVALID);
    }
    let text = serde_json::json!({ "modules": modules });
    fits(&text, SEARCH_PROJECTION_BYTES)?;
    Ok(modules)
}
