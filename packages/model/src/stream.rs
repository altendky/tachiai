//! Configured streams: one instance's saved resources, in order.
//!
//! Follows Android (`A/presentation/ConfiguredSources.kt`,
//! `A/feature/connections/ConfiguredSourceStore.kt`,
//! `A/provider/catalog/ProviderCatalog.kt`).

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::id::is_uuid;
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::{
    MAX_CATALOG_DURATION_SECONDS, MAX_SCHEDULED_START_MS, MAX_STREAM_TITLE,
    MAX_STREAMS_PER_PROVIDER,
};
use crate::provider::{check_service, check_text, shown_order};
use crate::quality::{AudioCodec, QualityPreference, VideoCodec};
use crate::resource::{Intent, Resource, Service, read_service};

pub const STREAM_LIST: DocumentType = DocumentType {
    format: "tachiai-stream-list",
    major: 1,
    minor: 0,
    max_bytes: MAX_STREAM_LIST_DOCUMENT_BYTES,
};
/// Sized by `tests::largest_documents` for a list full to its counts.
pub const MAX_STREAM_LIST_DOCUMENT_BYTES: usize = 64 * 1024;

/// A display cache of the provider's last listed state. Local: never synced.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Availability {
    Unknown,
    Upcoming,
    Live,
    Offline,
    Available,
    Expired,
    Unavailable,
}

const AVAILABILITY: [(Availability, &str); 7] = [
    (Availability::Unknown, "unknown"),
    (Availability::Upcoming, "upcoming"),
    (Availability::Live, "live"),
    (Availability::Offline, "offline"),
    (Availability::Available, "available"),
    (Availability::Expired, "expired"),
    (Availability::Unavailable, "unavailable"),
];

impl Availability {
    pub fn token(self) -> &'static str {
        AVAILABILITY
            .iter()
            .find(|(value, _)| *value == self)
            .map(|(_, token)| *token)
            .expect("every availability has a token")
    }

    pub fn from_token(token: &str) -> Option<Self> {
        AVAILABILITY
            .iter()
            .find(|(_, candidate)| *candidate == token)
            .map(|(value, _)| *value)
    }
}

/// A stream field a metadata read can leave unread (#1990). Every read
/// reads the title.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StreamField {
    Availability,
    ScheduledStart,
    Duration,
}

/// One configured stream.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfiguredStream {
    /// Unique across the whole setup (decision Q7).
    pub id: String,
    pub resource: Resource,
    /// Text ≤ 160; titles may repeat.
    pub title: String,
    pub availability: Availability,
    /// Epoch ms, `0..=99_999_999_999_000`. Local display cache.
    pub scheduled_start_ms: Option<i64>,
    /// Listed length, `1..=604800`. Local display cache.
    pub duration_seconds: Option<i64>,
    /// A broadcast's real replay length, `1..=604800`; only for `broadcast`.
    pub replay_length_seconds: Option<i64>,
    pub quality: QualityPreference,
    pub extra: Vec<ExtraField>,
}

const STREAM_EXTRA_PATHS: [&str; 5] = ["", "resource", "quality", "quality.video", "quality.audio"];

fn optional_range(value: Option<i64>, min: i64, max: i64, path: String) -> Result<(), ModelError> {
    match value {
        Some(value) if !(min..=max).contains(&value) => {
            Err(ModelError::new(path, Reason::OutOfRange))
        }
        _ => Ok(()),
    }
}

impl ConfiguredStream {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_uuid(&self.id) {
            return Err(ModelError::new(field(path, "id"), Reason::Pattern));
        }
        self.resource.check(&field(path, "resource"))?;
        check_text(&self.title, MAX_STREAM_TITLE, &field(path, "title"))?;
        optional_range(
            self.scheduled_start_ms,
            0,
            MAX_SCHEDULED_START_MS,
            field(path, "scheduledStartMs"),
        )?;
        optional_range(
            self.duration_seconds,
            1,
            MAX_CATALOG_DURATION_SECONDS,
            field(path, "durationSeconds"),
        )?;
        optional_range(
            self.replay_length_seconds,
            1,
            MAX_CATALOG_DURATION_SECONDS,
            field(path, "replayLengthSeconds"),
        )?;
        if self.replay_length_seconds.is_some() && self.resource.intent != Intent::Broadcast {
            return Err(ModelError::new(
                field(path, "replayLengthSeconds"),
                Reason::State,
            ));
        }
        self.quality.check(&field(path, "quality"))?;
        json::check_extra_paths(&self.extra, &STREAM_EXTRA_PATHS, path)
    }

    /// Whether this version can show the stream: its intent and any
    /// requested codecs are ones it knows.
    pub fn is_shown(&self) -> bool {
        !matches!(self.resource.intent, Intent::Unsupported { .. })
            && !self
                .quality
                .video
                .as_ref()
                .is_some_and(|video| matches!(video.codec, VideoCodec::Unsupported { .. }))
            && !self
                .quality
                .audio
                .as_ref()
                .is_some_and(|audio| matches!(audio.codec, AudioCodec::Unsupported { .. }))
    }

    pub fn to_json(&self, path: &str) -> Result<Json, ModelError> {
        let resource = ObjectWriter::new()
            .string("kind", &self.resource.kind)
            .string("identity", &self.resource.identity)
            .string("intent", self.resource.intent.token())
            .finish(&self.extra, "resource", &field(path, "resource"))?;
        let quality = self
            .quality
            .to_json(&self.extra, "quality", &field(path, "quality"))?;
        ObjectWriter::new()
            .string("id", &self.id)
            .field("resource", resource)
            .string("title", &self.title)
            .string("availability", self.availability.token())
            .optional_int("scheduledStartMs", self.scheduled_start_ms)
            .optional_int("durationSeconds", self.duration_seconds)
            .optional_int("replayLengthSeconds", self.replay_length_seconds)
            .field("quality", quality)
            .finish(&self.extra, "", path)
    }

    pub fn read(value: Json, path: &str) -> Result<Self, ModelError> {
        let mut reader = ObjectReader::new(value, path)?;
        let mut extra = Vec::new();
        let id = reader.string("id")?;
        let resource = Resource::read(
            reader.required("resource")?,
            &reader.at("resource"),
            &mut extra,
            "resource",
        )?;
        let title = reader.string("title")?;
        let availability = match reader.optional("availability") {
            None => Availability::Unknown,
            Some(value) => {
                let token = json::as_string(value, &reader.at("availability"))?;
                Availability::from_token(&token)
                    .ok_or_else(|| reader.error("availability", Reason::Pattern))?
            }
        };
        let scheduled_start_ms =
            reader.optional_int("scheduledStartMs", 0, MAX_SCHEDULED_START_MS)?;
        let duration_seconds =
            reader.optional_int("durationSeconds", 1, MAX_CATALOG_DURATION_SECONDS)?;
        let replay_length_seconds =
            reader.optional_int("replayLengthSeconds", 1, MAX_CATALOG_DURATION_SECONDS)?;
        let quality = match reader.optional("quality") {
            None => QualityPreference::default(),
            Some(value) => {
                QualityPreference::read(value, &reader.at("quality"), &mut extra, "quality")?
            }
        };
        reader.finish(&mut extra, "")?;
        let stream = Self {
            id,
            resource,
            title,
            availability,
            scheduled_start_ms,
            duration_seconds,
            replay_length_seconds,
            quality,
            extra,
        };
        stream.check(path)?;
        Ok(stream)
    }
}

/// One instance's configured streams; list order is the stream order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamList {
    pub instance: String,
    /// The owning instance's service; resources belong to it.
    pub provider: Service,
    pub streams: Vec<ConfiguredStream>,
    pub schema_minor: u32,
    pub extra: Vec<ExtraField>,
}

impl StreamList {
    pub fn new(instance: &str, provider: Service) -> Result<Self, ModelError> {
        let list = Self {
            instance: instance.to_owned(),
            provider,
            streams: Vec::new(),
            schema_minor: 0,
            extra: Vec::new(),
        };
        list.check("")?;
        Ok(list)
    }

    /// `path` is the list's path ("" for a stand-alone document).
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_uuid(&self.instance) {
            return Err(ModelError::new(field(path, "instance"), Reason::Pattern));
        }
        check_service(&self.provider, &field(path, "provider"))?;
        let streams = field(path, "streams");
        if self.streams.len() > MAX_STREAMS_PER_PROVIDER as usize {
            return Err(ModelError::new(
                streams,
                Reason::TooMany {
                    max: MAX_STREAMS_PER_PROVIDER,
                },
            ));
        }
        for (position, stream) in self.streams.iter().enumerate() {
            let at = index(&streams, position);
            stream.check(&at)?;
            let earlier = &self.streams[..position];
            if earlier.iter().any(|other| other.id == stream.id) {
                return Err(ModelError::new(field(&at, "id"), Reason::Duplicate));
            }
            if earlier
                .iter()
                .any(|other| other.resource == stream.resource)
            {
                return Err(ModelError::new(field(&at, "resource"), Reason::Duplicate));
            }
        }
        json::check_extra_paths(&self.extra, &[""], path)
    }

    fn position(&self, id: &str) -> Result<usize, ModelError> {
        self.streams
            .iter()
            .position(|stream| stream.id == id)
            .ok_or_else(|| ModelError::new("id", Reason::NotFound))
    }

    fn checked(self) -> Result<Self, ModelError> {
        self.check("")?;
        Ok(self)
    }

    /// Appends `stream`; an already configured resource leaves the list
    /// unchanged, as on Android.
    pub fn add(&self, stream: ConfiguredStream) -> Result<Self, ModelError> {
        if self
            .streams
            .iter()
            .any(|other| other.resource == stream.resource)
        {
            return Ok(self.clone());
        }
        let mut next = self.clone();
        next.streams.push(stream);
        next.checked()
    }

    pub fn remove(&self, id: &str) -> Result<Self, ModelError> {
        let position = self.position(id)?;
        let mut next = self.clone();
        next.streams.remove(position);
        next.checked()
    }

    pub fn reorder(&self, order: &[String]) -> Result<Self, ModelError> {
        if order.len() != self.streams.len() {
            return Err(ModelError::new("order", Reason::NotFound));
        }
        let mut streams = Vec::with_capacity(order.len());
        for (position, id) in order.iter().enumerate() {
            if order[..position].contains(id) {
                return Err(ModelError::new(index("order", position), Reason::Duplicate));
            }
            let stream = self
                .streams
                .iter()
                .find(|stream| stream.id == *id)
                .ok_or_else(|| ModelError::new(index("order", position), Reason::NotFound))?;
            streams.push(stream.clone());
        }
        Self {
            streams,
            ..self.clone()
        }
        .checked()
    }

    /// Reorders the streams this version shows to `order`, which names each
    /// exactly once; any it cannot show keep their places, in order, at the end.
    pub fn reorder_shown(&self, order: &[String]) -> Result<Self, ModelError> {
        let ids: Vec<(&str, bool)> = self
            .streams
            .iter()
            .map(|stream| (stream.id.as_str(), stream.is_shown()))
            .collect();
        self.reorder(&shown_order(&ids, order)?)
    }

    /// Moves a stream one place up (`-1`) or down (`1`).
    pub fn move_by(&self, id: &str, delta: i64) -> Result<Self, ModelError> {
        let position = self.position(id)?;
        let target = match delta {
            -1 => position.checked_sub(1),
            1 => Some(position + 1).filter(|target| *target < self.streams.len()),
            _ => None,
        }
        .ok_or_else(|| ModelError::new("delta", Reason::OutOfRange))?;
        let mut next = self.clone();
        next.streams.swap(position, target);
        next.checked()
    }

    /// Merges a newer read of a stream's metadata (`entry`, with the same ID
    /// and resource) into it by [`merge_read`]; `unread` names the fields the
    /// read did not read.
    pub fn refresh(
        &self,
        entry: ConfiguredStream,
        unread: &[StreamField],
    ) -> Result<Self, ModelError> {
        let position = self.position(&entry.id)?;
        let mut next = self.clone();
        let existing = &mut next.streams[position];
        if existing.resource != entry.resource {
            return Err(ModelError::new("resource", Reason::NotFound));
        }
        *existing = merge_read(existing, &entry, unread);
        next.checked()
    }

    pub fn set_quality(&self, id: &str, quality: QualityPreference) -> Result<Self, ModelError> {
        let position = self.position(id)?;
        let mut next = self.clone();
        let stream = &mut next.streams[position];
        stream.quality = quality;
        stream
            .extra
            .retain(|extra| extra.path != "quality.video" && extra.path != "quality.audio");
        next.checked()
    }

    /// The body without an envelope (also used inside the setup bundle).
    pub fn body(&self, writer: ObjectWriter, path: &str) -> Result<ObjectWriter, ModelError> {
        let streams = self
            .streams
            .iter()
            .enumerate()
            .map(|(position, stream)| stream.to_json(&index(&field(path, "streams"), position)))
            .collect::<Result<_, _>>()?;
        Ok(writer
            .string("instance", &self.instance)
            .string("provider", self.provider.token())
            .field("streams", Json::Array(streams)))
    }

    /// Reads the body fields; the caller finishes `reader`.
    pub fn read_body(
        reader: &mut ObjectReader,
    ) -> Result<(String, Service, Vec<ConfiguredStream>), ModelError> {
        let instance = reader.string("instance")?;
        let provider = read_service(reader.required("provider")?, &reader.at("provider"))?;
        let path = reader.at("streams");
        let items = reader.array("streams")?;
        if items.len() > MAX_STREAMS_PER_PROVIDER as usize {
            return Err(ModelError::new(
                path,
                Reason::TooMany {
                    max: MAX_STREAMS_PER_PROVIDER,
                },
            ));
        }
        let streams = items
            .into_iter()
            .enumerate()
            .map(|(position, item)| ConfiguredStream::read(item, &index(&path, position)))
            .collect::<Result<_, _>>()?;
        Ok((instance, provider, streams))
    }

    /// Parses the stored list of the store keyed by `instance` and `provider`.
    pub fn from_json(
        bytes: &[u8],
        instance: &str,
        provider: &Service,
    ) -> Result<Self, DocumentError> {
        let envelope = STREAM_LIST.read(bytes)?;
        let mut reader = envelope.reader;
        let (stored_instance, stored_provider, streams) = Self::read_body(&mut reader)?;
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let list = Self {
            instance: stored_instance,
            provider: stored_provider,
            streams,
            schema_minor: envelope.stored_minor,
            extra,
        };
        list.check("")?;
        if list.instance != instance {
            return Err(ModelError::new("instance", Reason::NotFound).into());
        }
        if list.provider != *provider {
            return Err(ModelError::new("provider", Reason::ServiceMismatch).into());
        }
        Ok(list)
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check("")?;
        let writer = self.body(STREAM_LIST.writer(self.schema_minor), "")?;
        STREAM_LIST.finish(writer, &self.extra)
    }
}

/// Stream IDs must be unique across the whole setup (decision Q7).
pub fn check_stream_ids(lists: &[StreamList], path: &str) -> Result<(), ModelError> {
    let mut seen = std::collections::BTreeSet::new();
    for (list_position, list) in lists.iter().enumerate() {
        for (position, stream) in list.streams.iter().enumerate() {
            if !seen.insert(stream.id.as_str()) {
                let at = index(&field(&index(path, list_position), "streams"), position);
                return Err(ModelError::new(field(&at, "id"), Reason::Duplicate));
            }
        }
    }
    Ok(())
}

/// Parses the stored list of the store keyed by `instance` and `provider`.
#[export]
pub fn stream_list_from_json(
    json: Vec<u8>,
    instance: String,
    provider: Service,
) -> Result<StreamList, DocumentError> {
    StreamList::from_json(&json, &instance, &provider)
}

/// The canonical document; refuses an invalid list.
#[export]
pub fn stream_list_to_json(list: StreamList) -> Result<Vec<u8>, DocumentError> {
    list.to_json()
}

/// An empty list for `instance` of `provider`.
#[export]
pub fn stream_list_new(instance: String, provider: Service) -> Result<StreamList, RecordError> {
    Ok(StreamList::new(&instance, provider)?)
}

/// Why a list is invalid, or `None`.
#[export]
pub fn stream_list_problem(list: StreamList) -> Option<ModelError> {
    list.check("").err()
}

/// Appends a stream; an already configured resource leaves the list unchanged.
#[export]
pub fn stream_list_add(
    list: StreamList,
    stream: ConfiguredStream,
) -> Result<StreamList, RecordError> {
    Ok(list.add(stream)?)
}

#[export]
pub fn stream_list_remove(list: StreamList, id: String) -> Result<StreamList, RecordError> {
    Ok(list.remove(&id)?)
}

/// Reorders the streams to `order`, which names each exactly once.
#[export]
pub fn stream_list_reorder(
    list: StreamList,
    order: Vec<String>,
) -> Result<StreamList, RecordError> {
    Ok(list.reorder(&order)?)
}

/// Reorders the streams this version shows to `order`, which names each
/// exactly once; a stream it cannot show (an unsupported intent or codec)
/// keeps its place, in order, at the end (the setup screens' reorder).
#[export]
pub fn stream_list_reorder_shown(
    list: StreamList,
    order: Vec<String>,
) -> Result<StreamList, RecordError> {
    Ok(list.reorder_shown(&order)?)
}

/// Moves a stream one place up (`delta` -1) or down (1).
#[export]
pub fn stream_list_move(
    list: StreamList,
    id: String,
    delta: i64,
) -> Result<StreamList, RecordError> {
    Ok(list.move_by(&id, delta)?)
}

/// The one rule for merging a newer read of a stream's metadata into the
/// stored stream (#1988, #1990), so that changing it changes every caller:
///
/// - The title is always the read's.
/// - Availability, the scheduled start and the listed duration are each the
///   read's, including none when the read found none, unless `unread` names
///   it; an unread field keeps the stored value.
/// - Metadata reads never read a real replay length: the stored one is kept
///   unless `read` carries one.
/// - The ID, resource, quality preference and unknown fields are the
///   stored stream's.
pub fn merge_read(
    stored: &ConfiguredStream,
    read: &ConfiguredStream,
    unread: &[StreamField],
) -> ConfiguredStream {
    let kept = |field: StreamField| unread.contains(&field);
    ConfiguredStream {
        title: read.title.clone(),
        availability: if kept(StreamField::Availability) {
            stored.availability
        } else {
            read.availability
        },
        scheduled_start_ms: if kept(StreamField::ScheduledStart) {
            stored.scheduled_start_ms
        } else {
            read.scheduled_start_ms
        },
        duration_seconds: if kept(StreamField::Duration) {
            stored.duration_seconds
        } else {
            read.duration_seconds
        },
        replay_length_seconds: read.replay_length_seconds.or(stored.replay_length_seconds),
        ..stored.clone()
    }
}

/// [`merge_read`]: the stored stream with a newer read of its metadata
/// merged in.
#[export]
pub fn stream_merge_read(
    stored: ConfiguredStream,
    read: ConfiguredStream,
    unread: Vec<StreamField>,
) -> ConfiguredStream {
    merge_read(&stored, &read, &unread)
}

/// Merges a newer read of a stream's metadata (`entry`, same ID and
/// resource) into the list by [`merge_read`]; `unread` names the fields the
/// read did not read.
#[export]
pub fn stream_list_refresh(
    list: StreamList,
    entry: ConfiguredStream,
    unread: Vec<StreamField>,
) -> Result<StreamList, RecordError> {
    Ok(list.refresh(entry, &unread)?)
}

/// Sets a stream's quality preference.
#[export]
pub fn stream_list_set_quality(
    list: StreamList,
    id: String,
    quality: QualityPreference,
) -> Result<StreamList, RecordError> {
    Ok(list.set_quality(&id, quality)?)
}

/// A broadcast's real replay length, read from its provider.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamReplayLength {
    pub resource: Resource,
    pub seconds: i64,
}

/// Saves real replay lengths read for configured broadcasts lacking one
/// (Android's `ConfiguredSourceStore.recordReplayLengths`): each `broadcast`
/// stream without a replay length takes the first length given for its
/// resource when it is 1 second to 7 days. `None` when no stream gains one,
/// so the host skips the write; streams are never added or removed.
#[export]
pub fn stream_list_record_replay_lengths(
    list: StreamList,
    lengths: Vec<StreamReplayLength>,
) -> Option<StreamList> {
    let mut list = list;
    let mut changed = false;
    for stream in &mut list.streams {
        if stream.replay_length_seconds.is_some() || stream.resource.intent != Intent::Broadcast {
            continue;
        }
        let found = lengths
            .iter()
            .find(|length| length.resource == stream.resource)
            .map(|length| length.seconds)
            .filter(|seconds| (1..=MAX_CATALOG_DURATION_SECONDS).contains(seconds));
        if found.is_some() {
            stream.replay_length_seconds = found;
            changed = true;
        }
    }
    changed.then_some(list)
}

/// Why the lists' stream IDs are not unique across the setup, or `None`.
#[export]
pub fn stream_lists_id_problem(lists: Vec<StreamList>) -> Option<ModelError> {
    check_stream_ids(&lists, "lists").err()
}
