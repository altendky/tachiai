//! The ABEMA metadata runtime's app-owned projections, as Android reads them
//! when they cross from the isolated runtime (`AbemaSearchProjection.kt`,
//! `AbemaSeriesProjection.kt`, `AbemaScheduleProjection.kt`,
//! `AbemaReplayLength.kt`, the source bindings and
//! `AbemaPlaybackAvailability.kt`).
//!
//! The runtime's own JavaScript, which reads ABEMA's answers, is not here.
//! These functions check each projection's exact shape and bounds and return
//! neutral values; `None` refuses the whole projection. Hosts keep the
//! requests, the URI policies and their catalog types. A source URI is
//! returned only as a plain string, never inside a record.

use crate::export;
use crate::provider::strict::Strict;
use crate::provider::text::{self, kotlin_space};

/// The longest listed or replay length, in seconds (a week).
const MAX_DURATION_SECONDS: i64 = 7 * 24 * 60 * 60;
/// The latest schedule time, in epoch seconds.
const MAX_EPOCH_SECONDS: i64 = 99_999_999_999;
/// The largest millisecond time JavaScript holds exactly.
const MAX_SAFE_MS: i64 = 9_007_199_254_740_991;
const SEARCH_BYTES: usize = 64 * 1024;
const SERIES_BYTES: usize = 32 * 1024;
const SCHEDULE_BYTES: usize = 256 * 1024;
const REPLAY_LENGTH_BYTES: usize = 8 * 1024;
/// A binding or availability projection's length in UTF-16 units.
const BINDING_UNITS: usize = 4096;
const SEARCH_MODULES: usize = 6;
const SERIES_GROUPS: usize = 16;
const SERIES_ENTRIES: usize = 20;
const SERIES_VIEWING_TYPES: usize = 4;
const SCHEDULE_SLOTS: usize = 501;

/// `[A-Za-z0-9][A-Za-z0-9_-]{0,max-1}`.
fn identifier(value: &str, max: usize) -> bool {
    let bytes = value.as_bytes();
    (1..=max).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn series_id(value: &str) -> bool {
    identifier(value, 128)
}

fn slot_id(value: &str) -> bool {
    identifier(value, 64)
}

/// Android's `safeAbemaSeriesText`: 1 to `max` UTF-16 units, not surrounded
/// by white space, without control or format characters in any plane.
pub(super) fn safe_text(value: &str, max: usize) -> bool {
    (1..=max).contains(&text::utf16_len(value))
        && value.trim_matches(kotlin_space) == value
        && !value
            .chars()
            .any(|character| character.is_control() || text::is_format(character))
}

/// The runtime projections' hand-written reader (Android's
/// `SeriesProjectionReader` and its siblings): JSON with only space, tab, CR
/// and LF between tokens, strings without raw control characters, escapes
/// that pair their surrogates, and values read in the projection's shape.
struct Reader<'a> {
    text: &'a str,
    at: usize,
}

type Read<T> = Option<T>;

impl<'a> Reader<'a> {
    fn new(text: &'a str) -> Self {
        Self { text, at: 0 }
    }

    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
            self.at += 1;
        }
    }

    fn take(&mut self, byte: u8) -> bool {
        self.space();
        let taken = self.peek() == Some(byte);
        if taken {
            self.at += 1;
        }
        taken
    }

    fn need(&mut self, byte: u8) -> Read<()> {
        self.take(byte).then_some(())
    }

    fn word(&mut self, word: &str) -> bool {
        let found = self.text[self.at..].starts_with(word);
        if found {
            self.at += word.len();
        }
        found
    }

    fn hex(&mut self) -> Read<u32> {
        let digits = self.text.get(self.at..self.at + 4)?;
        if !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        self.at += 4;
        u32::from_str_radix(digits, 16).ok()
    }

    fn string(&mut self) -> Read<String> {
        self.space();
        self.need(b'"')?;
        let mut out = String::new();
        loop {
            let character = self.text[self.at..].chars().next()?;
            self.at += character.len_utf8();
            match character {
                '"' => return Some(out),
                '\u{0}'..='\u{1f}' => return None,
                '\\' => {
                    let escape = self.peek()?;
                    self.at += 1;
                    out.push(match escape {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let unit = self.hex()?;
                            match unit {
                                0xD800..=0xDBFF => {
                                    if !self.text[self.at..].starts_with("\\u") {
                                        return None;
                                    }
                                    self.at += 2;
                                    let low = self.hex()?;
                                    if !(0xDC00..=0xDFFF).contains(&low) {
                                        return None;
                                    }
                                    char::from_u32(
                                        0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00),
                                    )?
                                }
                                _ => char::from_u32(unit)?,
                            }
                        }
                        _ => return None,
                    });
                }
                other => out.push(other),
            }
        }
    }

    fn boolean(&mut self) -> Read<bool> {
        self.space();
        if self.word("true") {
            Some(true)
        } else if self.word("false") {
            Some(false)
        } else {
            None
        }
    }

    /// 1 to `max` digits without a leading zero.
    fn digits(&mut self, max: usize) -> Read<i64> {
        self.space();
        let start = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        let digits = &self.text[start..self.at];
        if !(1..=max).contains(&digits.len()) || digits.starts_with('0') {
            return None;
        }
        digits.parse().ok()
    }

    /// A listed length: 1 second to a week.
    fn seconds(&mut self) -> Read<i64> {
        self.digits(6)
            .filter(|seconds| (1..=MAX_DURATION_SECONDS).contains(seconds))
    }

    /// An object whose keys are all of `required` and any of `optional`,
    /// each once, in any order.
    fn fields(
        &mut self,
        required: &[&str],
        optional: &[&str],
        mut value: impl FnMut(&mut Self, &str) -> Read<()>,
    ) -> Read<()> {
        self.need(b'{')?;
        let mut seen: Vec<String> = Vec::new();
        if !self.take(b'}') {
            loop {
                let key = self.string()?;
                let known = required.contains(&key.as_str()) || optional.contains(&key.as_str());
                if !known || seen.contains(&key) {
                    return None;
                }
                self.need(b':')?;
                value(self, &key)?;
                seen.push(key);
                if !self.take(b',') {
                    break;
                }
            }
            self.need(b'}')?;
        }
        required
            .iter()
            .all(|key| seen.iter().any(|name| name == key))
            .then_some(())
    }

    /// An object with exactly these keys in this order.
    fn ordered(
        &mut self,
        names: &[&str],
        mut value: impl FnMut(&mut Self, &str) -> Read<()>,
    ) -> Read<()> {
        self.need(b'{')?;
        for (index, name) in names.iter().enumerate() {
            if index > 0 {
                self.need(b',')?;
            }
            if self.string()? != *name {
                return None;
            }
            self.need(b':')?;
            value(self, name)?;
        }
        self.need(b'}')
    }

    fn array(&mut self, mut item: impl FnMut(&mut Self) -> Read<()>) -> Read<()> {
        self.need(b'[')?;
        if !self.take(b']') {
            loop {
                item(self)?;
                if !self.take(b',') {
                    break;
                }
            }
            self.need(b']')?;
        }
        Some(())
    }

    fn end(&mut self) -> Read<()> {
        self.space();
        (self.at == self.text.len()).then_some(())
    }
}

fn within(text: &str, limit: usize) -> bool {
    text.len() <= limit
}

// Search.

/// One search module's projected rows.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSearchModuleProjection {
    pub id: String,
    pub title: String,
    pub total: i32,
    pub entries: Vec<AbemaSearchEntryProjection>,
}

/// A search row: the resource kind, its identity and its title, which the
/// host checks as a catalog resource.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSearchEntryProjection {
    pub kind: String,
    pub id: String,
    pub title: String,
}

/// Android's `decodeAbemaSearchProjection`: at most 64 KiB of strict JSON
/// (`abema_json_check`) holding exactly `{"modules":[…]}` with at most six
/// modules of exactly `id`, `title`, an integer `total` and `entries`, each
/// row exactly a string `kind`, `id` and `title`. At most 8 rows per module
/// for the first page and 20 for one module's page (`module_page`).
#[export]
pub fn abema_search_projection(
    text: String,
    module_page: bool,
) -> Option<Vec<AbemaSearchModuleProjection>> {
    if !within(&text, SEARCH_BYTES) {
        return None;
    }
    let root = super::strict_body(&text).ok()?;
    let exact = |value: &Strict, names: &[&str]| {
        let keys = value.keys();
        value.is_object()
            && keys.len() == names.len()
            && names.iter().all(|name| keys.contains(name))
    };
    let string =
        |value: &Strict, key: &str| value.get(key).and_then(Strict::as_str).map(str::to_owned);
    if !exact(&root, &["modules"]) {
        return None;
    }
    let modules = root.get("modules")?.as_array()?;
    if modules.len() > SEARCH_MODULES {
        return None;
    }
    let rows = if module_page { 20 } else { 8 };
    modules
        .iter()
        .map(|module| {
            if !exact(module, &["id", "title", "total", "entries"]) {
                return None;
            }
            let total = match module.get("total")? {
                Strict::Number(number) if !number.contains(['.', 'e', 'E']) => {
                    number.parse().ok()?
                }
                _ => return None,
            };
            let items = module.get("entries")?.as_array()?;
            if items.len() > rows {
                return None;
            }
            let entries = items
                .iter()
                .map(|item| {
                    exact(item, &["kind", "id", "title"]).then_some(())?;
                    Some(AbemaSearchEntryProjection {
                        kind: string(item, "kind")?,
                        id: string(item, "id")?,
                        title: string(item, "title")?,
                    })
                })
                .collect::<Option<Vec<_>>>()?;
            Some(AbemaSearchModuleProjection {
                id: string(module, "id")?,
                title: string(module, "title")?,
                total,
                entries,
            })
        })
        .collect()
}

// Series.

/// A series page's projection; the host checks it answers its request.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesProjection {
    pub series_id: String,
    pub season_id: Option<String>,
    pub season_name: Option<String>,
    pub groups: Option<Vec<AbemaSeriesGroupProjection>>,
    pub group_id: Option<String>,
    pub viewing_types: Vec<i32>,
    pub entries: Vec<AbemaSeriesEntryProjection>,
    pub more: bool,
}

#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesGroupProjection {
    pub id: String,
    pub name: String,
}

/// An on-demand episode (no channel) or a broadcast slot on `channel_id`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesEntryProjection {
    pub channel_id: Option<String>,
    pub id: String,
    pub title: String,
    pub duration_seconds: Option<i64>,
}

/// Android's `decodeAbemaSeriesProjection`: at most 32 KiB holding
/// `seriesId`, `viewingTypes` (at most four numbers 1 to 99), `items` (at
/// most 20) and `more`, and optionally `seasonId`, `seasonName`, `groups` (at
/// most 16 objects of exactly `id` and `name`) and `groupId`. Each item has
/// `kind`, `id` and a safe `title` of at most 160 units, and optionally
/// `channelId` and `durationSeconds` (1 second to a week): an `episode` has
/// a series ID and no channel; a `slot` has slot IDs for both.
#[export]
pub fn abema_series_projection(text: String) -> Option<AbemaSeriesProjection> {
    if !within(&text, SERIES_BYTES) {
        return None;
    }
    let mut reader = Reader::new(&text);
    let mut series = None;
    let mut season_id = None;
    let mut season_name = None;
    let mut group_id = None;
    let mut groups: Option<Vec<AbemaSeriesGroupProjection>> = None;
    let mut viewing_types: Option<Vec<i32>> = None;
    let mut more = None;
    let mut entries = Vec::new();
    reader.fields(
        &["seriesId", "viewingTypes", "items", "more"],
        &["seasonId", "seasonName", "groups", "groupId"],
        |reader, key| {
            match key {
                "seriesId" => series = Some(reader.string()?),
                "seasonId" => season_id = Some(reader.string()?),
                "seasonName" => season_name = Some(reader.string()?),
                "groupId" => group_id = Some(reader.string()?),
                "more" => more = Some(reader.boolean()?),
                "viewingTypes" => {
                    let mut values = Vec::new();
                    reader.array(|reader| {
                        if values.len() >= SERIES_VIEWING_TYPES {
                            return None;
                        }
                        values.push(i32::try_from(reader.digits(2)?).ok()?);
                        Some(())
                    })?;
                    viewing_types = Some(values);
                }
                "groups" => {
                    let mut values = Vec::new();
                    reader.array(|reader| {
                        if values.len() >= SERIES_GROUPS {
                            return None;
                        }
                        let (mut id, mut name) = (None, None);
                        reader.fields(&["id", "name"], &[], |reader, field| {
                            let value = Some(reader.string()?);
                            if field == "id" {
                                id = value
                            } else {
                                name = value
                            }
                            Some(())
                        })?;
                        values.push(AbemaSeriesGroupProjection {
                            id: id?,
                            name: name?,
                        });
                        Some(())
                    })?;
                    groups = Some(values);
                }
                _ => {
                    reader.array(|reader| {
                        if entries.len() >= SERIES_ENTRIES {
                            return None;
                        }
                        let (mut kind, mut id, mut channel, mut title, mut duration) =
                            (None, None, None, None, None);
                        reader.fields(
                            &["kind", "id", "title"],
                            &["channelId", "durationSeconds"],
                            |reader, field| {
                                match field {
                                    "kind" => kind = Some(reader.string()?),
                                    "id" => id = Some(reader.string()?),
                                    "channelId" => channel = Some(reader.string()?),
                                    "title" => title = Some(reader.string()?),
                                    _ => duration = Some(reader.seconds()?),
                                }
                                Some(())
                            },
                        )?;
                        let (id, title): (String, String) = (id?, title?);
                        if !safe_text(&title, 160) {
                            return None;
                        }
                        let valid = match kind?.as_str() {
                            "episode" => channel.is_none() && series_id(&id),
                            "slot" => channel.as_deref().is_some_and(slot_id) && slot_id(&id),
                            _ => false,
                        };
                        valid.then_some(())?;
                        entries.push(AbemaSeriesEntryProjection {
                            channel_id: channel,
                            id,
                            title,
                            duration_seconds: duration,
                        });
                        Some(())
                    })?;
                }
            }
            Some(())
        },
    )?;
    reader.end()?;
    Some(AbemaSeriesProjection {
        series_id: series?,
        season_id,
        season_name,
        groups,
        group_id,
        viewing_types: viewing_types?,
        entries,
        more: more?,
    })
}

// Schedule.

#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaScheduleProjection {
    pub slots: Vec<AbemaScheduleSlotProjection>,
    pub truncated: bool,
}

/// A listed broadcast. Its times (epoch seconds) are present only in a
/// channel's snapshot, and then both or neither.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaScheduleSlotProjection {
    pub channel_id: String,
    pub slot_id: String,
    pub title: String,
    pub duration_seconds: Option<i64>,
    pub start_at: Option<i64>,
    pub end_at: Option<i64>,
}

/// Android's `decodeAbemaScheduleProjection`: at most 256 KiB holding
/// `slots` (at most 501) and `truncated`, and for a channel's snapshot
/// (`channel_id`) that `channelId`. Each slot has slot IDs `id` and
/// `channelId`, a safe `title` of at most 160 units and optionally
/// `durationSeconds` (1 second to a week); in a channel's snapshot also
/// `startAt` and `endAt`, each `null` or 1 to 99,999,999,999 epoch seconds,
/// both known or both `null`, with known times 1 second to a week apart and
/// equal to the duration.
#[export]
pub fn abema_schedule_projection(
    text: String,
    channel_id: Option<String>,
) -> Option<AbemaScheduleProjection> {
    if !within(&text, SCHEDULE_BYTES) {
        return None;
    }
    let filtered = channel_id.is_some();
    let mut reader = Reader::new(&text);
    let mut slots = Vec::new();
    let mut truncated = false;
    let required: &[&str] = if filtered {
        &["slots", "truncated", "channelId"]
    } else {
        &["slots", "truncated"]
    };
    reader.fields(required, &[], |reader, key| {
        match key {
            "channelId" => (Some(reader.string()?) == channel_id).then_some(())?,
            "truncated" => truncated = reader.boolean()?,
            _ => reader.array(|reader| {
                if slots.len() >= SCHEDULE_SLOTS {
                    return None;
                }
                let (mut id, mut channel, mut title, mut duration) = (None, None, None, None);
                let (mut start, mut end): (Option<Option<i64>>, Option<Option<i64>>) = (None, None);
                let names: &[&str] = if filtered {
                    &["id", "channelId", "title", "startAt", "endAt"]
                } else {
                    &["id", "channelId", "title"]
                };
                reader.fields(names, &["durationSeconds"], |reader, field| {
                    match field {
                        "id" => id = Some(reader.string()?),
                        "channelId" => channel = Some(reader.string()?),
                        "title" => title = Some(reader.string()?),
                        "startAt" => start = Some(epoch_seconds(reader)?),
                        "endAt" => end = Some(epoch_seconds(reader)?),
                        _ => duration = Some(reader.seconds()?),
                    }
                    Some(())
                })?;
                let (id, channel, title): (String, String, String) = (id?, channel?, title?);
                if !slot_id(&channel) || !slot_id(&id) || !safe_text(&title, 160) {
                    return None;
                }
                let (start, end) = (start.flatten(), end.flatten());
                match (start, end) {
                    (None, None) => {}
                    (Some(start), Some(end)) => {
                        let span = end - start;
                        if !(1..=MAX_DURATION_SECONDS).contains(&span) || duration != Some(span) {
                            return None;
                        }
                    }
                    _ => return None,
                }
                slots.push(AbemaScheduleSlotProjection {
                    channel_id: channel,
                    slot_id: id,
                    title,
                    duration_seconds: duration,
                    start_at: start,
                    end_at: end,
                });
                Some(())
            })?,
        }
        Some(())
    })?;
    reader.end()?;
    Some(AbemaScheduleProjection { slots, truncated })
}

/// `null`, or 1 to 11 digits of epoch seconds up to the schedule's ceiling.
fn epoch_seconds(reader: &mut Reader) -> Read<Option<i64>> {
    reader.space();
    if reader.word("null") {
        return Some(None);
    }
    reader
        .digits(11)
        .filter(|seconds| (1..=MAX_EPOCH_SECONDS).contains(seconds))
        .map(Some)
}

// Replay lengths.

/// A requested broadcast, in request order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSlotKey {
    pub channel_id: String,
    pub slot_id: String,
}

/// The read lengths by request index (increasing), and how many requested
/// broadcasts at the end were left unread.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReplayLengthProjection {
    pub lengths: Vec<AbemaReplayLengthEntry>,
    pub unread: i32,
}

#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaReplayLengthEntry {
    pub index: i32,
    pub seconds: i64,
}

/// Android's `decodeAbemaReplayLengthProjection`: at most 8 KiB holding
/// exactly `{"lengths":[{"channelId","slotId","durationSeconds"}…],"unread":n}`
/// in that key order. Each length names a requested broadcast after the
/// previous one's, with 1 second to a week; `unread` is 0 or 1 to 6 digits,
/// at most the request's size.
#[export]
pub fn abema_replay_length_projection(
    text: String,
    request: Vec<AbemaSlotKey>,
) -> Option<AbemaReplayLengthProjection> {
    if !within(&text, REPLAY_LENGTH_BYTES) {
        return None;
    }
    let mut reader = Reader::new(&text);
    let mut lengths: Vec<AbemaReplayLengthEntry> = Vec::new();
    let mut unread = 0;
    reader.ordered(&["lengths", "unread"], |reader, field| {
        if field == "unread" {
            reader.space();
            unread = if reader.peek() == Some(b'0') {
                reader.at += 1;
                0
            } else {
                reader.seconds()?
            };
            return (unread <= request.len() as i64).then_some(());
        }
        reader.array(|reader| {
            let (mut channel, mut slot, mut seconds) = (None, None, None);
            reader.ordered(
                &["channelId", "slotId", "durationSeconds"],
                |reader, name| {
                    match name {
                        "channelId" => channel = Some(reader.string()?),
                        "slotId" => slot = Some(reader.string()?),
                        _ => seconds = Some(reader.seconds()?),
                    }
                    Some(())
                },
            )?;
            let (channel, slot) = (channel?, slot?);
            let mut matches = request
                .iter()
                .enumerate()
                .filter(|(_, key)| key.channel_id == channel && key.slot_id == slot);
            let (index, _) = matches.next()?;
            if matches.next().is_some() {
                return None;
            }
            let index = i32::try_from(index).ok()?;
            if lengths.last().is_some_and(|last| index <= last.index) {
                return None;
            }
            lengths.push(AbemaReplayLengthEntry {
                index,
                seconds: seconds?,
            });
            Some(())
        })
    })?;
    reader.end()?;
    Some(AbemaReplayLengthProjection {
        lengths,
        unread: i32::try_from(unread).ok()?,
    })
}

// Source bindings and availability.

/// The JSON strings of a canonical one-line projection, read from the start
/// of `rest`: the decoded value and what follows.
fn canonical_string(rest: &str) -> Option<(String, &str)> {
    let mut reader = Reader::new(rest);
    if reader.peek() != Some(b'"') {
        return None;
    }
    let value = reader.string()?;
    Some((value, &rest[reader.at..]))
}

/// `{"<owner>":"…","uri":"…"}` with nothing between tokens: the owner and URI.
fn owned_uri<'a>(text: &'a str, owner: &str) -> Option<(String, String, &'a str)> {
    let rest = text.strip_prefix(&format!("{{\"{owner}\":"))?;
    let (id, rest) = canonical_string(rest)?;
    let rest = rest.strip_prefix(",\"uri\":")?;
    let (uri, rest) = canonical_string(rest)?;
    Some((id, uri, rest))
}

fn binding_text(text: &Option<String>) -> Option<&str> {
    text.as_deref()
        .filter(|text| (1..=BINDING_UNITS).contains(&text::utf16_len(text)))
}

/// Whose source a binding names.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSourceOwner {
    /// `episodeId`.
    Episode,
    /// `channelId`.
    Channel,
}

/// Android's `parseAbemaEpisodeSourceBinding` and
/// `parseAbemaChannelSourceBinding` before their URI policies: exactly
/// `{"episodeId":…,"uri":…}` or `{"channelId":…,"uri":…}` (1 to 4096 UTF-16
/// units, no white space) naming `expected_id`. The URI, for the host to
/// parse and allow.
#[export]
pub fn abema_source_binding_uri(
    text: Option<String>,
    owner: AbemaSourceOwner,
    expected_id: String,
) -> Option<String> {
    let text = binding_text(&text)?;
    let key = match owner {
        AbemaSourceOwner::Episode => "episodeId",
        AbemaSourceOwner::Channel => "channelId",
    };
    let (id, uri, rest) = owned_uri(text, key)?;
    (rest == "}" && id == expected_id).then_some(uri)
}

/// How a broadcast binding plays.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSlotBindingMode {
    Ordinary,
    Chase,
    Linear,
}

fn slot_binding(
    text: &Option<String>,
    channel_id: &str,
    slot_id: &str,
    allow_linear: bool,
) -> Option<(String, AbemaSlotBindingMode)> {
    let text = binding_text(text)?;
    let rest = text.strip_prefix("{\"channelId\":")?;
    let (channel, rest) = canonical_string(rest)?;
    let rest = rest.strip_prefix(",\"slotId\":")?;
    let (slot, rest) = canonical_string(rest)?;
    let rest = rest.strip_prefix(",\"uri\":")?;
    let (uri, rest) = canonical_string(rest)?;
    let mode = match rest {
        "}" => AbemaSlotBindingMode::Ordinary,
        ",\"chase\":true}" => AbemaSlotBindingMode::Chase,
        ",\"linear\":true}" if allow_linear => AbemaSlotBindingMode::Linear,
        _ => return None,
    };
    if channel != channel_id || slot != slot_id {
        return None;
    }
    // Admitted IDs and URI are written without escapes.
    let suffix = match mode {
        AbemaSlotBindingMode::Ordinary => "",
        AbemaSlotBindingMode::Chase => ",\"chase\":true",
        AbemaSlotBindingMode::Linear => ",\"linear\":true",
    };
    let canonical = format!(
        "{{\"channelId\":\"{channel_id}\",\"slotId\":\"{slot_id}\",\"uri\":\"{uri}\"{suffix}}}"
    );
    (text == canonical).then_some((uri, mode))
}

/// Android's `parseAbemaSlotPlaybackBinding` before its URI policies: the
/// canonical `{"channelId":…,"slotId":…,"uri":…}`, optionally ending
/// `,"chase":true` or (when `allow_linear`) `,"linear":true`, written
/// without escapes and naming the expected broadcast. Its mode; the URI is
/// [`abema_slot_binding_uri`].
#[export]
pub fn abema_slot_binding_mode(
    text: Option<String>,
    channel_id: String,
    slot_id: String,
    allow_linear: bool,
) -> Option<AbemaSlotBindingMode> {
    slot_binding(&text, &channel_id, &slot_id, allow_linear).map(|(_, mode)| mode)
}

/// The URI of a binding [`abema_slot_binding_mode`] accepts, for the host to
/// parse and allow.
#[export]
pub fn abema_slot_binding_uri(
    text: Option<String>,
    channel_id: String,
    slot_id: String,
    allow_linear: bool,
) -> Option<String> {
    slot_binding(&text, &channel_id, &slot_id, allow_linear).map(|(uri, _)| uri)
}

/// A source's declared playback window.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaPlaybackWindow {
    /// `None`: no finite window was declared.
    pub expires_at_ms: Option<i64>,
}

/// Android's `parseAbemaPlaybackAvailability`: exactly
/// `{"uri":"<expected_uri>","expiresAtMs":…}` (1 to 4096 UTF-16 units, no
/// white space or escapes), the expiry `null` (refused when
/// `require_expiry`) or 1 to 16 digits after `wall_ms` and at most what
/// JavaScript holds exactly. `wall_ms` must be positive.
#[export]
pub fn abema_playback_window(
    text: Option<String>,
    expected_uri: String,
    require_expiry: bool,
    wall_ms: i64,
) -> Option<AbemaPlaybackWindow> {
    let text = binding_text(&text)?;
    if wall_ms <= 0 {
        return None;
    }
    let rest = text.strip_prefix("{\"uri\":")?;
    let (uri, rest) = canonical_string(rest)?;
    let rest = rest.strip_prefix(",\"expiresAtMs\":")?;
    let number = rest.strip_suffix('}')?;
    let expiry = if number == "null" {
        None
    } else {
        let bytes = number.as_bytes();
        let digits = (1..=16).contains(&bytes.len())
            && bytes[0] != b'0'
            && bytes.iter().all(u8::is_ascii_digit);
        Some(number.parse::<i64>().ok().filter(|_| digits)?)
    };
    if uri != expected_uri
        || require_expiry && expiry.is_none()
        || expiry.is_some_and(|expiry| expiry <= wall_ms || expiry > MAX_SAFE_MS)
    {
        return None;
    }
    let canonical = format!(
        "{{\"uri\":\"{expected_uri}\",\"expiresAtMs\":{}}}",
        expiry.map_or_else(|| "null".to_owned(), |expiry| expiry.to_string())
    );
    (text == canonical).then_some(AbemaPlaybackWindow {
        expires_at_ms: expiry,
    })
}
