//! The provider-data store and the `tachiai-provider-data` document (#1995,
//! step 2 of #1988): what Tachiai last read from providers, one record per
//! provider resource, with the time each field was read.
//!
//! - A record is keyed by provider instance and resource. Each field is never
//!   read, read as none, or read with a value, and keeps when it was read.
//! - Every read goes through one merge, [`provider_data_merge`]: the
//!   [`merge_read`] rule with read times. A field the read covered takes the
//!   read's value, including none, and its read time; a field it did not
//!   cover keeps both.
//! - Freshness is one function, [`provider_data_stale`], with the windows
//!   together below.
//! - A saved stream keeps its own copy of these fields, which shows offline
//!   and before the store has anything; [`stream_merge_provider_data`] merges
//!   the store's reads into it by [`merge_read`].
//! - At most 5,000 records, the least recently read dropped beyond that, and
//!   a record unread for 30 days is dropped.
//! - Titles are the provider's own text, and times and lengths numbers: no
//!   rendered text is kept.
//! - Like replay positions, the store is a cache: an unreadable document
//!   loads as empty ([`provider_data_load`]) and the next save replaces it.
//!
//! The store crosses the bindings as an opaque handle, so a lookup or a
//! merge does not copy up to 5,000 records each way. A handle never changes:
//! a merge or prune returns a new one.

use std::collections::BTreeSet;
use std::sync::Arc;

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::id::is_uuid;
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::{
    MAX_CATALOG_DURATION_SECONDS, MAX_MS, MAX_PROVIDER_DATA_RECORDS, MAX_SCHEDULED_START_MS,
    MAX_STREAM_TITLE,
};
use crate::link::abema::title_of as link_title_of;
use crate::provider::check_text;
use crate::resource::{Intent, PlaybackKind, Resource, Service, playback_kind_of};
use crate::stream::{
    Availability, ConfiguredStream, StreamField, StreamList, StreamReplayLength, merge_read,
};
use tachiai_core::{
    CatalogBroadcastTimes, CatalogResourceKey, catalog_scheduled_start, catalog_title_is_tachiai,
};

pub const PROVIDER_DATA: DocumentType = DocumentType {
    format: "tachiai-provider-data",
    major: 1,
    minor: 0,
    max_bytes: MAX_PROVIDER_DATA_DOCUMENT_BYTES,
};
/// The next power of two above the largest valid document, unknown fields
/// aside (`tests::document_limit_is_the_next_power_of_two_above_the_largest_document`).
pub const MAX_PROVIDER_DATA_DOCUMENT_BYTES: usize = 8 * 1024 * 1024;

const MINUTE_MS: i64 = 60_000;
const HOUR_MS: i64 = 60 * MINUTE_MS;
const DAY_MS: i64 = 24 * HOUR_MS;

// How long a read stays fresh (#1995). These are the starting windows, kept
// together so that they can be tuned; `fresh_window` applies them.

/// A live resource's availability: its live status.
pub const LIVE_STATUS_FRESH_MS: i64 = MINUTE_MS;
/// A schedule slot's start and length: a broadcast's or a live resource's.
pub const SCHEDULE_SLOT_FRESH_MS: i64 = HOUR_MS;
/// Any other availability, and a broadcast's replay length read as none,
/// which waits on the broadcast's availability.
pub const AVAILABILITY_FRESH_MS: i64 = 6 * HOUR_MS;
/// Titles, and the start and length of anything that is not a schedule slot,
/// such as an episode's length.
pub const LISTING_FRESH_MS: i64 = DAY_MS;

/// A record unread for this long is dropped.
pub const PROVIDER_DATA_UNREAD_MS: i64 = 30 * DAY_MS;

/// A field of a provider-data record.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderDataField {
    Title,
    Availability,
    ScheduledStart,
    /// The listed duration.
    Duration,
    /// A broadcast's real replay length.
    ReplayLength,
}

const FIELDS: [ProviderDataField; 5] = [
    ProviderDataField::Title,
    ProviderDataField::Availability,
    ProviderDataField::ScheduledStart,
    ProviderDataField::Duration,
    ProviderDataField::ReplayLength,
];

impl ProviderDataField {
    /// The field's name in the document, which is also the path of its
    /// unknown fields.
    fn name(self) -> &'static str {
        match self {
            ProviderDataField::Title => "title",
            ProviderDataField::Availability => "availability",
            ProviderDataField::ScheduledStart => "scheduledStartMs",
            ProviderDataField::Duration => "durationSeconds",
            ProviderDataField::ReplayLength => "replayLengthSeconds",
        }
    }
}

/// A record's title: the provider's own text, never a Tachiai placeholder.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderDataTitle {
    NeverRead,
    /// Read, and the provider gave none.
    Absent {
        read_at_ms: i64,
    },
    /// Text ≤ 160.
    Present {
        value: String,
        read_at_ms: i64,
    },
}

/// A record's availability.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderDataAvailability {
    NeverRead,
    /// Read, and the provider gave none.
    Absent {
        read_at_ms: i64,
    },
    Present {
        value: Availability,
        read_at_ms: i64,
    },
}

/// A record's number: a scheduled start in epoch milliseconds, or a length
/// in seconds.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderDataNumber {
    NeverRead,
    /// Read, and the provider gave none.
    Absent {
        read_at_ms: i64,
    },
    Present {
        value: i64,
        read_at_ms: i64,
    },
}

macro_rules! field_state {
    ($name:ident, $value:ty) => {
        impl $name {
            /// When the field was read; `None` when it never was.
            pub fn read_at_ms(&self) -> Option<i64> {
                match self {
                    Self::NeverRead => None,
                    Self::Absent { read_at_ms } | Self::Present { read_at_ms, .. } => {
                        Some(*read_at_ms)
                    }
                }
            }

            /// The value read; `None` when never read or read as none.
            pub fn value(&self) -> Option<&$value> {
                match self {
                    Self::Present { value, .. } => Some(value),
                    _ => None,
                }
            }

            /// A read at `read_at_ms` that found `value`.
            fn read(value: Option<$value>, read_at_ms: i64) -> Self {
                match value {
                    None => Self::Absent { read_at_ms },
                    Some(value) => Self::Present { value, read_at_ms },
                }
            }

            fn from_stored(stored: Option<(i64, Option<$value>)>) -> Self {
                match stored {
                    None => Self::NeverRead,
                    Some((read_at_ms, value)) => Self::read(value, read_at_ms),
                }
            }
        }
    };
}

field_state!(ProviderDataTitle, String);
field_state!(ProviderDataAvailability, Availability);
field_state!(ProviderDataNumber, i64);

/// What the store last read for one provider resource.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderDataRecord {
    /// The provider instance ID.
    pub instance: String,
    pub resource: Resource,
    pub title: ProviderDataTitle,
    pub availability: ProviderDataAvailability,
    /// Epoch ms, `0..=99_999_999_999_000`.
    pub scheduled_start_ms: ProviderDataNumber,
    /// The listed length, `1..=604800`.
    pub duration_seconds: ProviderDataNumber,
    /// A broadcast's real replay length, `1..=604800`; only for `broadcast`.
    pub replay_length_seconds: ProviderDataNumber,
    pub extra: Vec<ExtraField>,
}

/// One read from a provider, for [`provider_data_merge`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderDataRead {
    /// The provider instance ID.
    pub instance: String,
    pub resource: Resource,
    /// When it was read, in epoch ms.
    pub read_at_ms: i64,
    /// The provider's own title, never a Tachiai placeholder.
    pub title: Option<String>,
    pub availability: Option<Availability>,
    pub scheduled_start_ms: Option<i64>,
    pub duration_seconds: Option<i64>,
    pub replay_length_seconds: Option<i64>,
    /// The fields the read did not read. It read every other field,
    /// including as none where its value is `None`.
    pub unread: Vec<ProviderDataField>,
}

/// The provider-data store: at most 5,000 records, distinct by instance and
/// resource, the most recently read first.
#[export(opaque)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderDataStore {
    records: Vec<ProviderDataRecord>,
    stored_minor: u32,
    extra: Vec<ExtraField>,
}

const RECORD_EXTRA_PATHS: [&str; 7] = [
    "",
    "resource",
    "title",
    "availability",
    "scheduledStartMs",
    "durationSeconds",
    "replayLengthSeconds",
];

fn check_range(value: i64, min: i64, max: i64, path: &str) -> Result<(), ModelError> {
    if (min..=max).contains(&value) {
        Ok(())
    } else {
        Err(ModelError::new(path, Reason::OutOfRange))
    }
}

/// The checks every value of a record or read meets; `at` gives the path of
/// a field's value.
fn check_values(
    resource: &Resource,
    title: Option<&String>,
    scheduled_start_ms: Option<i64>,
    duration_seconds: Option<i64>,
    replay_length_seconds: Option<i64>,
    at: impl Fn(ProviderDataField) -> String,
) -> Result<(), ModelError> {
    if let Some(title) = title {
        check_text(title, MAX_STREAM_TITLE, &at(ProviderDataField::Title))?;
    }
    if let Some(start) = scheduled_start_ms {
        check_range(
            start,
            0,
            MAX_SCHEDULED_START_MS,
            &at(ProviderDataField::ScheduledStart),
        )?;
    }
    if let Some(duration) = duration_seconds {
        check_range(
            duration,
            1,
            MAX_CATALOG_DURATION_SECONDS,
            &at(ProviderDataField::Duration),
        )?;
    }
    if let Some(length) = replay_length_seconds {
        check_range(
            length,
            1,
            MAX_CATALOG_DURATION_SECONDS,
            &at(ProviderDataField::ReplayLength),
        )?;
        if resource.intent != Intent::Broadcast {
            return Err(ModelError::new(
                at(ProviderDataField::ReplayLength),
                Reason::State,
            ));
        }
    }
    Ok(())
}

impl ProviderDataRead {
    fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_uuid(&self.instance) {
            return Err(ModelError::new(field(path, "instance"), Reason::Pattern));
        }
        self.resource.check(&field(path, "resource"))?;
        check_range(self.read_at_ms, 0, MAX_MS, &field(path, "readAtMs"))?;
        check_values(
            &self.resource,
            self.title.as_ref(),
            self.scheduled_start_ms,
            self.duration_seconds,
            self.replay_length_seconds,
            |name| field(path, name.name()),
        )
    }

    fn covers(&self, name: ProviderDataField) -> bool {
        !self.unread.contains(&name)
    }
}

impl ProviderDataRecord {
    fn never_read(instance: &str, resource: &Resource) -> Self {
        Self {
            instance: instance.to_owned(),
            resource: resource.clone(),
            title: ProviderDataTitle::NeverRead,
            availability: ProviderDataAvailability::NeverRead,
            scheduled_start_ms: ProviderDataNumber::NeverRead,
            duration_seconds: ProviderDataNumber::NeverRead,
            replay_length_seconds: ProviderDataNumber::NeverRead,
            extra: Vec::new(),
        }
    }

    fn read_at_ms(&self, name: ProviderDataField) -> Option<i64> {
        match name {
            ProviderDataField::Title => self.title.read_at_ms(),
            ProviderDataField::Availability => self.availability.read_at_ms(),
            ProviderDataField::ScheduledStart => self.scheduled_start_ms.read_at_ms(),
            ProviderDataField::Duration => self.duration_seconds.read_at_ms(),
            ProviderDataField::ReplayLength => self.replay_length_seconds.read_at_ms(),
        }
    }

    fn has_value(&self, name: ProviderDataField) -> bool {
        match name {
            ProviderDataField::Title => self.title.value().is_some(),
            ProviderDataField::Availability => self.availability.value().is_some(),
            ProviderDataField::ScheduledStart => self.scheduled_start_ms.value().is_some(),
            ProviderDataField::Duration => self.duration_seconds.value().is_some(),
            ProviderDataField::ReplayLength => self.replay_length_seconds.value().is_some(),
        }
    }

    /// The latest time any field was read; `None` when none was.
    fn last_read_ms(&self) -> Option<i64> {
        FIELDS
            .iter()
            .filter_map(|name| self.read_at_ms(*name))
            .max()
    }

    fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_uuid(&self.instance) {
            return Err(ModelError::new(field(path, "instance"), Reason::Pattern));
        }
        self.resource.check(&field(path, "resource"))?;
        for name in FIELDS {
            if let Some(read_at_ms) = self.read_at_ms(name) {
                let at = field(&field(path, name.name()), "readAtMs");
                check_range(read_at_ms, 0, MAX_MS, &at)?;
            }
        }
        check_values(
            &self.resource,
            self.title.value(),
            self.scheduled_start_ms.value().copied(),
            self.duration_seconds.value().copied(),
            self.replay_length_seconds.value().copied(),
            |name| field(&field(path, name.name()), "value"),
        )?;
        if self.last_read_ms().is_none() {
            return Err(ModelError::new(path, Reason::Empty));
        }
        // A field's unknown fields are read and written inside it, so only a
        // read field has them; a merge that replaces it drops them.
        json::check_extra_paths(&self.extra, &RECORD_EXTRA_PATHS, path)
    }

    /// Merges a read of this record's resource: [`merge_read`]'s rule with
    /// read times. A field the read covered takes its value, including none,
    /// and its read time, unless the field holds a later read; any other field
    /// keeps both. A replaced field drops its unknown fields.
    fn apply(&mut self, read: &ProviderDataRead) {
        let at = read.read_at_ms;
        for name in FIELDS {
            let takes =
                read.covers(name) && self.read_at_ms(name).is_none_or(|stored| stored <= at);
            if !takes {
                continue;
            }
            match name {
                ProviderDataField::Title => {
                    self.title = ProviderDataTitle::read(read.title.clone(), at);
                }
                ProviderDataField::Availability => {
                    self.availability = ProviderDataAvailability::read(read.availability, at);
                }
                ProviderDataField::ScheduledStart => {
                    self.scheduled_start_ms = ProviderDataNumber::read(read.scheduled_start_ms, at);
                }
                ProviderDataField::Duration => {
                    self.duration_seconds = ProviderDataNumber::read(read.duration_seconds, at);
                }
                ProviderDataField::ReplayLength => {
                    self.replay_length_seconds =
                        ProviderDataNumber::read(read.replay_length_seconds, at);
                }
            }
            self.extra.retain(|extra| extra.path != name.name());
        }
    }

    fn to_json(&self, path: &str) -> Result<Json, ModelError> {
        let resource = ObjectWriter::new()
            .string("kind", &self.resource.kind)
            .string("identity", &self.resource.identity)
            .string("intent", self.resource.intent.token())
            .finish(&self.extra, "resource", &field(path, "resource"))?;
        let stored = |name: ProviderDataField, value: Option<Json>| -> Result<Json, ModelError> {
            match self.read_at_ms(name) {
                None => Ok(Json::Null),
                Some(read_at_ms) => ObjectWriter::new()
                    .int("readAtMs", read_at_ms)
                    .field("value", value.unwrap_or(Json::Null))
                    .finish(&self.extra, name.name(), &field(path, name.name())),
            }
        };
        let number = |value: Option<&i64>| value.map(|value| Json::Int((*value).into()));
        ObjectWriter::new()
            .string("instance", &self.instance)
            .field("resource", resource)
            .field(
                "title",
                stored(
                    ProviderDataField::Title,
                    self.title.value().map(|title| Json::String(title.clone())),
                )?,
            )
            .field(
                "availability",
                stored(
                    ProviderDataField::Availability,
                    self.availability
                        .value()
                        .map(|value| Json::String(value.token().to_owned())),
                )?,
            )
            .field(
                "scheduledStartMs",
                stored(
                    ProviderDataField::ScheduledStart,
                    number(self.scheduled_start_ms.value()),
                )?,
            )
            .field(
                "durationSeconds",
                stored(
                    ProviderDataField::Duration,
                    number(self.duration_seconds.value()),
                )?,
            )
            .field(
                "replayLengthSeconds",
                stored(
                    ProviderDataField::ReplayLength,
                    number(self.replay_length_seconds.value()),
                )?,
            )
            .finish(&self.extra, "", path)
    }

    fn read(value: Json, path: &str) -> Result<Self, ModelError> {
        let mut reader = ObjectReader::new(value, path)?;
        let mut extra = Vec::new();
        let instance = reader.string("instance")?;
        let resource = Resource::read(
            reader.required("resource")?,
            &reader.at("resource"),
            &mut extra,
            "resource",
        )?;
        let title = read_stored(&mut reader, "title", &mut extra, json::as_string)?;
        let availability = read_stored(&mut reader, "availability", &mut extra, |value, at| {
            let token = json::as_string(value, at)?;
            Availability::from_token(&token).ok_or_else(|| ModelError::new(at, Reason::Pattern))
        })?;
        let scheduled_start_ms =
            read_stored(&mut reader, "scheduledStartMs", &mut extra, |value, at| {
                json::as_int(value, at, 0, MAX_SCHEDULED_START_MS)
            })?;
        let length = |value, at: &str| json::as_int(value, at, 1, MAX_CATALOG_DURATION_SECONDS);
        let duration_seconds = read_stored(&mut reader, "durationSeconds", &mut extra, length)?;
        let replay_length_seconds =
            read_stored(&mut reader, "replayLengthSeconds", &mut extra, length)?;
        reader.finish(&mut extra, "")?;
        let record = Self {
            instance,
            resource,
            title: ProviderDataTitle::from_stored(title),
            availability: ProviderDataAvailability::from_stored(availability),
            scheduled_start_ms: ProviderDataNumber::from_stored(scheduled_start_ms),
            duration_seconds: ProviderDataNumber::from_stored(duration_seconds),
            replay_length_seconds: ProviderDataNumber::from_stored(replay_length_seconds),
            extra,
        };
        record.check(path)?;
        Ok(record)
    }
}

/// A stored field: `null` when never read, otherwise `{readAtMs, value}`
/// with `value` `null` when read as none.
fn read_stored<T>(
    reader: &mut ObjectReader,
    name: &str,
    extra: &mut Vec<ExtraField>,
    value: impl FnOnce(Json, &str) -> Result<T, ModelError>,
) -> Result<Option<(i64, Option<T>)>, ModelError> {
    let path = reader.at(name);
    let Some(stored) = reader.optional(name) else {
        return Ok(None);
    };
    let mut stored = ObjectReader::new(stored, &path)?;
    let read_at_ms = stored.ms("readAtMs")?;
    let value_path = stored.at("value");
    let value = stored
        .optional("value")
        .map(|found| value(found, &value_path))
        .transpose()?;
    stored.finish(extra, name)?;
    Ok(Some((read_at_ms, value)))
}

impl ProviderDataStore {
    pub fn empty() -> Self {
        Self {
            records: Vec::new(),
            stored_minor: 0,
            extra: Vec::new(),
        }
    }

    pub fn check(&self) -> Result<(), ModelError> {
        if self.records.len() > MAX_PROVIDER_DATA_RECORDS as usize {
            return Err(ModelError::new(
                "records",
                Reason::TooMany {
                    max: MAX_PROVIDER_DATA_RECORDS,
                },
            ));
        }
        let mut seen = BTreeSet::new();
        for (position, record) in self.records.iter().enumerate() {
            let path = index("records", position);
            record.check(&path)?;
            if !seen.insert((record.instance.as_str(), &record.resource)) {
                return Err(ModelError::new(field(&path, "resource"), Reason::Duplicate));
            }
        }
        json::check_extra_paths(&self.extra, &[""], "")
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = PROVIDER_DATA.read(bytes)?;
        let mut reader = envelope.reader;
        let items = reader.array("records")?;
        if items.len() > MAX_PROVIDER_DATA_RECORDS as usize {
            return Err(ModelError::new(
                "records",
                Reason::TooMany {
                    max: MAX_PROVIDER_DATA_RECORDS,
                },
            )
            .into());
        }
        let records = items
            .into_iter()
            .enumerate()
            .map(|(position, item)| ProviderDataRecord::read(item, &index("records", position)))
            .collect::<Result<_, _>>()?;
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let store = Self {
            records,
            stored_minor: envelope.stored_minor,
            extra,
        };
        store.check()?;
        Ok(store)
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check()?;
        let records = self
            .records
            .iter()
            .enumerate()
            .map(|(position, record)| record.to_json(&index("records", position)))
            .collect::<Result<_, _>>()?;
        let writer = PROVIDER_DATA
            .writer(self.stored_minor)
            .field("records", Json::Array(records));
        PROVIDER_DATA.finish(writer, &self.extra)
    }

    pub fn lookup(&self, instance: &str, resource: &Resource) -> Option<&ProviderDataRecord> {
        self.records
            .iter()
            .find(|record| record.instance == instance && record.resource == *resource)
    }

    /// Merges `reads` in order: each moves its record to the front, so the
    /// last read is first. A read that covers no field changes nothing. The
    /// store is then pruned as of `now_ms`.
    pub fn merge(&self, reads: &[ProviderDataRead], now_ms: i64) -> Result<Self, ModelError> {
        for (position, read) in reads.iter().enumerate() {
            read.check(&index("reads", position))?;
        }
        let mut next = self.clone();
        for read in reads {
            if !FIELDS.iter().any(|name| read.covers(*name)) {
                continue;
            }
            let found = next.records.iter().position(|record| {
                record.instance == read.instance && record.resource == read.resource
            });
            let mut record = match found {
                Some(position) => next.records.remove(position),
                None => ProviderDataRecord::never_read(&read.instance, &read.resource),
            };
            record.apply(read);
            next.records.insert(0, record);
        }
        next.prune(now_ms);
        Ok(next)
    }

    /// Drops the records unread for 30 days as of `now_ms`, then the least
    /// recently read beyond 5,000. A record read after `now_ms` is kept.
    pub fn prune(&mut self, now_ms: i64) {
        self.records.retain(|record| {
            record
                .last_read_ms()
                .is_some_and(|last| now_ms.saturating_sub(last) < PROVIDER_DATA_UNREAD_MS)
        });
        self.records.truncate(MAX_PROVIDER_DATA_RECORDS as usize);
    }
}

/// How long a field stays fresh after it was read; `None` when it never
/// goes stale. The windows themselves are the constants above.
fn fresh_window(resource: &Resource, name: ProviderDataField, has_value: bool) -> Option<i64> {
    let live = playback_kind_of(resource) == Some(PlaybackKind::Live);
    let schedule_slot = live || resource.intent == Intent::Broadcast;
    Some(match name {
        ProviderDataField::Title => LISTING_FRESH_MS,
        ProviderDataField::Availability if live => LIVE_STATUS_FRESH_MS,
        ProviderDataField::Availability => AVAILABILITY_FRESH_MS,
        ProviderDataField::ScheduledStart | ProviderDataField::Duration if schedule_slot => {
            SCHEDULE_SLOT_FRESH_MS
        }
        ProviderDataField::ScheduledStart | ProviderDataField::Duration => LISTING_FRESH_MS,
        ProviderDataField::ReplayLength if has_value => return None,
        ProviderDataField::ReplayLength => AVAILABILITY_FRESH_MS,
    })
}

/// Whether `record`'s field is stale at `now_ms` (see [`provider_data_stale`]).
pub fn is_stale(record: &ProviderDataRecord, name: ProviderDataField, now_ms: i64) -> bool {
    let Some(read_at_ms) = record.read_at_ms(name) else {
        return true;
    };
    let Some(window) = fresh_window(&record.resource, name, record.has_value(name)) else {
        return false;
    };
    let elapsed = now_ms.saturating_sub(read_at_ms);
    !(0..window).contains(&elapsed)
}

/// `stream` with `record`'s reads merged in by [`merge_read`] (see
/// [`stream_merge_provider_data`]).
pub fn merge_into_stream(
    stream: &ConfiguredStream,
    record: &ProviderDataRecord,
) -> ConfiguredStream {
    if record.resource != stream.resource {
        return stream.clone();
    }
    let mut unread = Vec::new();
    let mut number =
        |stored: &ProviderDataNumber, name: StreamField, saved: Option<i64>| match stored {
            ProviderDataNumber::NeverRead => {
                unread.push(name);
                saved
            }
            ProviderDataNumber::Absent { .. } => None,
            ProviderDataNumber::Present { value, .. } => Some(*value),
        };
    let scheduled_start_ms = number(
        &record.scheduled_start_ms,
        StreamField::ScheduledStart,
        stream.scheduled_start_ms,
    );
    let duration_seconds = number(
        &record.duration_seconds,
        StreamField::Duration,
        stream.duration_seconds,
    );
    let availability = match &record.availability {
        ProviderDataAvailability::NeverRead => {
            unread.push(StreamField::Availability);
            stream.availability
        }
        ProviderDataAvailability::Absent { .. } => Availability::Unknown,
        ProviderDataAvailability::Present { value, .. } => *value,
    };
    let read = ConfiguredStream {
        title: record
            .title
            .value()
            .cloned()
            .unwrap_or_else(|| stream.title.clone()),
        availability,
        scheduled_start_ms,
        duration_seconds,
        replay_length_seconds: record.replay_length_seconds.value().copied(),
        ..stream.clone()
    };
    merge_read(stream, &read, &unread)
}

/// An empty store.
#[export]
pub fn provider_data_new() -> Arc<ProviderDataStore> {
    Arc::new(ProviderDataStore::empty())
}

/// Parses a stored `tachiai-provider-data` document strictly.
#[export]
pub fn provider_data_from_json(json: String) -> Result<Arc<ProviderDataStore>, DocumentError> {
    ProviderDataStore::from_json(json.as_bytes()).map(Arc::new)
}

/// The stored store for use: an absent or unreadable document, including a
/// newer schema, loads as empty, and the next save replaces it.
#[export]
pub fn provider_data_load(json: Option<String>) -> Arc<ProviderDataStore> {
    Arc::new(
        json.and_then(|json| ProviderDataStore::from_json(json.as_bytes()).ok())
            .unwrap_or_else(ProviderDataStore::empty),
    )
}

/// The canonical document.
#[export]
pub fn provider_data_to_json(store: &ProviderDataStore) -> Result<String, DocumentError> {
    store
        .to_json()
        .map(|bytes| String::from_utf8(bytes).expect("canonical JSON is UTF-8"))
}

/// The one merge every read goes through (#1995): [`merge_read`]'s rule with
/// read times. For each read, in order:
///
/// - A field the read covered (not named in `unread`) takes the read's
///   value, including none, and the read's time, unless the store holds a
///   later read of that field.
/// - A field it did not cover keeps its value and read time.
/// - The record moves to the front: the least recently read are dropped
///   beyond 5,000. A read that covers no field changes nothing.
///
/// Then records unread for 30 days as of `now_ms` are dropped. Refuses the
/// whole batch when a read is invalid: a field outside the saved stream's
/// bounds, or a replay length for a resource that is not a broadcast.
#[export]
pub fn provider_data_merge(
    store: &ProviderDataStore,
    reads: Vec<ProviderDataRead>,
    now_ms: i64,
) -> Result<Arc<ProviderDataStore>, RecordError> {
    Ok(Arc::new(store.merge(&reads, now_ms)?))
}

/// The store without the records unread for 30 days as of `now_ms`.
#[export]
pub fn provider_data_prune(store: &ProviderDataStore, now_ms: i64) -> Arc<ProviderDataStore> {
    let mut next = store.clone();
    next.prune(now_ms);
    Arc::new(next)
}

/// The record of `instance`'s `resource`, if the store has one.
#[export]
pub fn provider_data_lookup(
    store: &ProviderDataStore,
    instance: String,
    resource: Resource,
) -> Option<ProviderDataRecord> {
    store.lookup(&instance, &resource).cloned()
}

/// Every record, the most recently read first.
#[export]
pub fn provider_data_records(store: &ProviderDataStore) -> Vec<ProviderDataRecord> {
    store.records.clone()
}

/// Whether a record's field is stale at `now_ms`, so that it should be read
/// again (#1995). A field never read is stale; otherwise it is stale once
/// its window has passed since it was read, or when it was read after
/// `now_ms` (the clock went back). The windows:
///
/// - a live resource's availability (its live status): 1 minute;
/// - a schedule slot's start and length (a broadcast's or a live
///   resource's): 1 hour;
/// - any other availability: 6 hours;
/// - titles, and any other start or length, such as an episode's: 1 day;
/// - a real replay length: never, once read with a value. One read as none
///   ages like availability, 6 hours, as it waits on the broadcast ending.
#[export]
pub fn provider_data_stale(
    record: ProviderDataRecord,
    field: ProviderDataField,
    now_ms: i64,
) -> bool {
    is_stale(&record, field, now_ms)
}

/// A saved stream with the store's record of its resource merged in by
/// [`merge_read`] (#1995). The saved stream keeps its own copy, which shows
/// offline and before the store has anything; it has no read times, and
/// every read reaches the store before a saved stream, so each field the
/// store has read is at least as new as the saved copy:
///
/// - A field the record never read keeps the saved value.
/// - Availability, the scheduled start and the listed duration take the
///   record's value, including none (availability `unknown`).
/// - The title is the record's when it has one. As in [`merge_read`], every
///   title a saved stream shows is a read's; a title read as none keeps the
///   saved title, since a saved stream always has one.
/// - A saved real replay length is kept unless the record has one, as in
///   [`merge_read`].
/// - The ID, resource, quality preference and unknown fields are the saved
///   stream's.
///
/// A record of another resource leaves the stream as it is.
#[export]
pub fn stream_merge_provider_data(
    stream: ConfiguredStream,
    record: ProviderDataRecord,
) -> ConfiguredStream {
    merge_into_stream(&stream, &record)
}

/// Merges the store's records into a list's saved streams by
/// [`stream_merge_provider_data`], each by the list's instance and the
/// stream's resource. `None` when no stream changes, so the host skips the
/// write; streams are never added, removed or reordered.
#[export]
pub fn stream_list_merge_provider_data(
    list: StreamList,
    store: &ProviderDataStore,
) -> Option<StreamList> {
    let mut list = list;
    let mut changed = false;
    for stream in &mut list.streams {
        if let Some(record) = store.lookup(&list.instance, &stream.resource) {
            let merged = merge_into_stream(stream, record);
            if merged != *stream {
                *stream = merged;
                changed = true;
            }
        }
    }
    changed.then_some(list)
}

/// What a provider catalog's answer states of one entry, a listing's, a
/// lookup's or a refresh's, for [`provider_data_listed`] and
/// [`provider_data_refreshed`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderDataEntry {
    /// The provider instance ID.
    pub instance: String,
    /// The instance's service, which tells Tachiai's own titles.
    pub service: Service,
    pub resource: Resource,
    /// The entry's title: the provider's, or Tachiai's own for an item it
    /// could not read (a link before metadata, an unavailable item).
    pub title: String,
    pub availability: Availability,
    pub scheduled_start_ms: Option<i64>,
    pub duration_seconds: Option<i64>,
    /// A listed broadcast's times, as the provider states them; their start
    /// is read as the scheduled start when the entry has none of its own.
    pub broadcast_times: Option<CatalogBroadcastTimes>,
}

impl ProviderDataEntry {
    /// The scheduled start read: the entry's own, else its broadcast times'
    /// start (`catalog_scheduled_start`, #2028), as Add saves it.
    fn scheduled_start_ms(&self) -> Option<i64> {
        catalog_scheduled_start(self.scheduled_start_ms, self.broadcast_times)
    }

    /// The provider's own title; `None` for one of Tachiai's
    /// (`catalog_title_is_tachiai`), which the store never keeps.
    fn provider_title(&self) -> Option<String> {
        let resource = &self.resource;
        let key = CatalogResourceKey {
            provider: self.service.token().to_owned(),
            kind: resource.kind.clone(),
            identity: resource.identity.clone(),
            intent: resource
                .intent
                .legacy_name()
                .unwrap_or(resource.intent.token())
                .to_owned(),
        };
        let own = catalog_title_is_tachiai(key, self.title.clone(), link_title_of(resource));
        (!own).then(|| self.title.clone())
    }

    fn read(&self, read_at_ms: i64, unread: Vec<ProviderDataField>) -> ProviderDataRead {
        ProviderDataRead {
            instance: self.instance.clone(),
            resource: self.resource.clone(),
            read_at_ms,
            title: self.provider_title(),
            availability: (self.availability != Availability::Unknown).then_some(self.availability),
            scheduled_start_ms: self.scheduled_start_ms(),
            duration_seconds: self.duration_seconds,
            replay_length_seconds: None,
            unread,
        }
    }
}

/// A listed entry as a read for [`provider_data_merge`] (#1995), from a
/// listing or a lookup. Listings differ in what they read (ABEMA's search
/// states no availability, a Twitch channel no length), so a listing reads
/// only what it states:
///
/// - the title, as none when it is Tachiai's own;
/// - availability unless `unknown`, and the scheduled start and listed
///   length when present; one it does not state is unread. A listed
///   broadcast's start from its times is its scheduled start when it has
///   none of its own, as on Add (#2028);
/// - never a real replay length.
#[export]
pub fn provider_data_listed(entry: ProviderDataEntry, read_at_ms: i64) -> ProviderDataRead {
    let mut unread = Vec::new();
    if entry.availability == Availability::Unknown {
        unread.push(ProviderDataField::Availability);
    }
    if entry.scheduled_start_ms().is_none() {
        unread.push(ProviderDataField::ScheduledStart);
    }
    if entry.duration_seconds.is_none() {
        unread.push(ProviderDataField::Duration);
    }
    unread.push(ProviderDataField::ReplayLength);
    entry.read(read_at_ms, unread)
}

/// A refreshed entry as a read for [`provider_data_merge`] (#1995). A
/// refresh names the fields it did not read (`unread`, #1990) and reads
/// every other, including as none (availability `unknown` is none). Its
/// title is none when it is Tachiai's own, such as an unavailable Twitch
/// item's, so the saved stream keeps the title the refresh saved. It never
/// reads a real replay length.
#[export]
pub fn provider_data_refreshed(
    entry: ProviderDataEntry,
    unread: Vec<StreamField>,
    read_at_ms: i64,
) -> ProviderDataRead {
    let mut fields: Vec<ProviderDataField> = unread
        .iter()
        .map(|field| match field {
            StreamField::Availability => ProviderDataField::Availability,
            StreamField::ScheduledStart => ProviderDataField::ScheduledStart,
            StreamField::Duration => ProviderDataField::Duration,
        })
        .collect();
    fields.push(ProviderDataField::ReplayLength);
    entry.read(read_at_ms, fields)
}

/// Real replay lengths read from a provider as reads for
/// [`provider_data_merge`] (#1995), one per length: each reads only the
/// replay length.
#[export]
pub fn provider_data_replay_lengths(
    instance: String,
    lengths: Vec<StreamReplayLength>,
    read_at_ms: i64,
) -> Vec<ProviderDataRead> {
    lengths
        .into_iter()
        .map(|length| ProviderDataRead {
            instance: instance.clone(),
            resource: length.resource,
            read_at_ms,
            title: None,
            availability: None,
            scheduled_start_ms: None,
            duration_seconds: None,
            replay_length_seconds: Some(length.seconds),
            unread: FIELDS
                .into_iter()
                .filter(|name| *name != ProviderDataField::ReplayLength)
                .collect(),
        })
        .collect()
}

/// A live channel's live status as a read for [`provider_data_merge`]
/// (#1995): it reads only availability, `live` or `offline`, as a
/// channel's listing and refresh state it.
#[export]
pub fn provider_data_live_status(
    instance: String,
    resource: Resource,
    live: bool,
    read_at_ms: i64,
) -> ProviderDataRead {
    ProviderDataRead {
        instance,
        resource,
        read_at_ms,
        title: None,
        availability: Some(if live {
            Availability::Live
        } else {
            Availability::Offline
        }),
        scheduled_start_ms: None,
        duration_seconds: None,
        replay_length_seconds: None,
        unread: FIELDS
            .into_iter()
            .filter(|name| *name != ProviderDataField::Availability)
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uuid(n: usize) -> String {
        format!("{:08x}-0000-4000-8000-{:012x}", n, n)
    }

    fn token(n: usize) -> String {
        format!("t{:031}", n)
    }

    /// The most UTF-8 bytes `units` UTF-16 units can take: three-byte BMP
    /// characters (a supplementary character is four bytes for two units).
    fn longest(units: usize, variant: usize) -> String {
        let mut text: String = std::iter::repeat_n('あ', units - 1).collect();
        text.push(char::from_u32(0x4E00 + variant as u32).unwrap());
        text
    }

    fn read(n: usize, read_at_ms: i64) -> ProviderDataRead {
        ProviderDataRead {
            instance: uuid(1),
            resource: Resource::new("slot", &format!("c/{n}"), Intent::Broadcast),
            read_at_ms,
            title: Some(format!("Title {n}")),
            availability: Some(Availability::Available),
            scheduled_start_ms: None,
            duration_seconds: Some(3600),
            replay_length_seconds: None,
            unread: vec![ProviderDataField::ReplayLength],
        }
    }

    #[test]
    fn document_limit_is_the_next_power_of_two_above_the_largest_document() {
        let present = |value| ProviderDataNumber::Present {
            value,
            read_at_ms: MAX_MS,
        };
        let largest = ProviderDataStore {
            records: (0..MAX_PROVIDER_DATA_RECORDS as usize)
                .map(|n| ProviderDataRecord {
                    instance: uuid(n),
                    resource: Resource::new(&token(n), &format!("{n:0>256}"), Intent::Broadcast),
                    title: ProviderDataTitle::Present {
                        value: longest(MAX_STREAM_TITLE as usize, n % 1000),
                        read_at_ms: MAX_MS,
                    },
                    availability: ProviderDataAvailability::Present {
                        value: Availability::Unavailable,
                        read_at_ms: MAX_MS,
                    },
                    scheduled_start_ms: present(MAX_SCHEDULED_START_MS),
                    duration_seconds: present(MAX_CATALOG_DURATION_SECONDS),
                    replay_length_seconds: present(MAX_CATALOG_DURATION_SECONDS),
                    extra: Vec::new(),
                })
                .collect(),
            stored_minor: u32::MAX,
            extra: Vec::new(),
        };
        largest.check().unwrap();
        let mut writer = PROVIDER_DATA.writer(largest.stored_minor);
        let records = largest
            .records
            .iter()
            .enumerate()
            .map(|(position, record)| record.to_json(&index("records", position)).unwrap())
            .collect();
        writer = writer.field("records", Json::Array(records));
        let bytes = json::to_bytes(&writer.build()).len();
        assert_eq!(
            MAX_PROVIDER_DATA_DOCUMENT_BYTES,
            bytes.next_power_of_two(),
            "{bytes}"
        );
        let encoded = largest.to_json().unwrap();
        assert_eq!(ProviderDataStore::from_json(&encoded).unwrap(), largest);
    }

    #[test]
    fn the_least_recently_read_are_dropped_beyond_the_limit() {
        let limit = MAX_PROVIDER_DATA_RECORDS as usize;
        let reads: Vec<_> = (0..limit).map(|n| read(n, 1_000 + n as i64)).collect();
        let full = ProviderDataStore::empty().merge(&reads, 10_000).unwrap();
        assert_eq!(full.records.len(), limit);
        assert_eq!(full.records[0].resource, reads[limit - 1].resource);

        // Reading the oldest again moves it to the front, so a new record
        // drops the next oldest.
        let again = full.merge(&[read(0, 20_000)], 20_000).unwrap();
        assert_eq!(again.records.len(), limit);
        assert_eq!(again.records[0].resource, reads[0].resource);
        let more = again.merge(&[read(limit, 30_000)], 30_000).unwrap();
        assert_eq!(more.records.len(), limit);
        assert!(more.lookup(&uuid(1), &reads[1].resource).is_none());
        assert!(more.lookup(&uuid(1), &reads[0].resource).is_some());
        assert!(more.lookup(&uuid(1), &reads[2].resource).is_some());
        assert_eq!(
            ProviderDataStore::from_json(&more.to_json().unwrap()).unwrap(),
            more
        );
    }

    #[test]
    fn a_damaged_document_never_panics() {
        let store = ProviderDataStore::empty()
            .merge(&[read(1, 5), read(2, 6)], 7)
            .unwrap();
        let bytes = store.to_json().unwrap();
        for end in 0..bytes.len() {
            let _ = ProviderDataStore::from_json(&bytes[..end]);
            let mut flipped = bytes.clone();
            flipped[end] ^= 0x55;
            let _ = ProviderDataStore::from_json(&flipped);
        }
        assert!(
            provider_data_load(Some("\u{FEFF}{}".to_owned()))
                .records
                .is_empty()
        );
    }
}
