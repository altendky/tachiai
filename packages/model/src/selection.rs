//! The A/B viewer selection. Local: never synced.
//!
//! Follows Android (`A/presentation/ConfiguredSources.kt`,
//! `A/feature/connections/ViewerSelectionStore.kt`): both slots may name the
//! same stream; changing a slot's stream clears its episode, re-checking the
//! same stream keeps it, unchecking empties the slot; a slot whose stream is
//! gone is emptied rather than kept for repair (drift 9).

use crate::document::DocumentType;
use crate::encoding;
use crate::error::{DocumentError, ModelError, Reason, field};
use crate::export;
use crate::id::is_uuid;
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::MAX_STREAM_TITLE;
use crate::provider::{ProviderRegistry, check_text};
use crate::resource::{Intent, Resource, is_kind};
use crate::stream::StreamList;

pub const VIEWER_SELECTION: DocumentType = DocumentType {
    format: "tachiai-viewer-selection",
    major: 1,
    minor: 0,
    max_bytes: MAX_VIEWER_SELECTION_DOCUMENT_BYTES,
};
/// Sized by `tests::largest_documents`.
pub const MAX_VIEWER_SELECTION_DOCUMENT_BYTES: usize = 4 * 1024;

/// One of the two viewer slots.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerSlot {
    A,
    B,
}

impl ViewerSlot {
    fn name(self) -> &'static str {
        match self {
            ViewerSlot::A => "a",
            ViewerSlot::B => "b",
        }
    }
}

/// An exact episode chosen from a configured collection for one slot.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpisodeChoice {
    /// The provider ID shared by both resources, `[a-z][a-z0-9_-]{0,31}`.
    pub provider: String,
    /// Intent `collection`.
    pub collection: Resource,
    /// Intent `video` or `broadcast`.
    pub episode: Resource,
    /// Text ≤ 160 under the common rule.
    pub title: String,
}

impl EpisodeChoice {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_kind(&self.provider) {
            return Err(ModelError::new(field(path, "provider"), Reason::Pattern));
        }
        self.collection.check(&field(path, "collection"))?;
        if self.collection.intent != Intent::Collection {
            return Err(ModelError::new(
                field(&field(path, "collection"), "intent"),
                Reason::Pattern,
            ));
        }
        self.episode.check(&field(path, "episode"))?;
        if !matches!(self.episode.intent, Intent::Video | Intent::Broadcast) {
            return Err(ModelError::new(
                field(&field(path, "episode"), "intent"),
                Reason::Pattern,
            ));
        }
        check_text(&self.title, MAX_STREAM_TITLE, &field(path, "title"))
    }

    fn same(&self, other: &EpisodeChoice) -> bool {
        self.collection == other.collection && self.episode == other.episode
    }

    fn to_json(
        &self,
        extra: &[ExtraField],
        relative: &str,
        path: &str,
    ) -> Result<Json, ModelError> {
        let resource = |name: &str, resource: &Resource| {
            ObjectWriter::new()
                .string("kind", &resource.kind)
                .string("identity", &resource.identity)
                .string("intent", resource.intent.token())
                .finish(extra, &field(relative, name), &field(path, name))
        };
        ObjectWriter::new()
            .string("provider", &self.provider)
            .field("collection", resource("collection", &self.collection)?)
            .field("episode", resource("episode", &self.episode)?)
            .string("title", &self.title)
            .finish(extra, relative, path)
    }

    fn read(
        value: Json,
        path: &str,
        extra: &mut Vec<ExtraField>,
        relative: &str,
    ) -> Result<Self, ModelError> {
        let mut reader = ObjectReader::new(value, path)?;
        let provider = reader.string("provider")?;
        let collection = Resource::read(
            reader.required("collection")?,
            &reader.at("collection"),
            extra,
            &field(relative, "collection"),
        )?;
        let episode = Resource::read(
            reader.required("episode")?,
            &reader.at("episode"),
            extra,
            &field(relative, "episode"),
        )?;
        let title = reader.string("title")?;
        reader.finish(extra, relative)?;
        let choice = Self {
            provider,
            collection,
            episode,
            title,
        };
        choice.check(path)?;
        Ok(choice)
    }
}

/// A slot's configured stream, by stream and instance ID, with an optional
/// episode of a collection stream.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedChoice {
    pub stream: String,
    pub instance: String,
    pub episode: Option<EpisodeChoice>,
}

impl FeedChoice {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_uuid(&self.stream) {
            return Err(ModelError::new(field(path, "stream"), Reason::Pattern));
        }
        if !is_uuid(&self.instance) {
            return Err(ModelError::new(field(path, "instance"), Reason::Pattern));
        }
        if let Some(episode) = &self.episode {
            episode.check(&field(path, "episode"))?;
        }
        Ok(())
    }

    fn same_stream(&self, stream: &str, instance: &str) -> bool {
        self.stream == stream && self.instance == instance
    }
}

/// Both viewer slots; `None` is an empty slot.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ViewerSelection {
    pub a: Option<FeedChoice>,
    pub b: Option<FeedChoice>,
    pub schema_minor: u32,
    /// Unknown fields of the document (`""`) and of its slot objects (`a`,
    /// `a.episode`, `a.episode.collection`, …).
    pub extra: Vec<ExtraField>,
}

const SELECTION_EXTRA_PATHS: [&str; 9] = [
    "",
    "a",
    "a.episode",
    "a.episode.collection",
    "a.episode.episode",
    "b",
    "b.episode",
    "b.episode.collection",
    "b.episode.episode",
];

impl ViewerSelection {
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if let Some(choice) = &self.a {
            choice.check(&field(path, "a"))?;
        }
        if let Some(choice) = &self.b {
            choice.check(&field(path, "b"))?;
        }
        json::check_extra_paths(&self.extra, &SELECTION_EXTRA_PATHS, path)
    }

    fn slot(&self, slot: ViewerSlot) -> Option<&FeedChoice> {
        match slot {
            ViewerSlot::A => self.a.as_ref(),
            ViewerSlot::B => self.b.as_ref(),
        }
    }

    /// The selection with `slot` set to `choice`. Unknown fields of the slot's
    /// object are dropped when it now holds a different stream or episode.
    fn with(&self, slot: ViewerSlot, choice: Option<FeedChoice>) -> Self {
        let mut next = self.clone();
        if next.slot(slot) != choice.as_ref() {
            let name = slot.name();
            next.extra
                .retain(|extra| extra.path != name && !extra.path.starts_with(&format!("{name}.")));
        }
        match slot {
            ViewerSlot::A => next.a = choice,
            ViewerSlot::B => next.b = choice,
        }
        next
    }

    /// Checking a stream sets the slot, keeping its episode only when the
    /// stream is unchanged; unchecking the slot's stream empties it.
    pub fn assign(&self, slot: ViewerSlot, stream: &str, instance: &str, checked: bool) -> Self {
        let previous = self.slot(slot);
        let same = previous.is_some_and(|choice| choice.same_stream(stream, instance));
        if checked {
            let episode = previous
                .filter(|_| same)
                .and_then(|choice| choice.episode.clone());
            self.with(
                slot,
                Some(FeedChoice {
                    stream: stream.to_owned(),
                    instance: instance.to_owned(),
                    episode,
                }),
            )
        } else if same {
            self.with(slot, None)
        } else {
            self.clone()
        }
    }

    /// Checking assigns one exact episode of a collection stream; unchecking
    /// that same episode empties the slot.
    pub fn assign_episode(
        &self,
        slot: ViewerSlot,
        stream: &str,
        instance: &str,
        episode: EpisodeChoice,
        checked: bool,
    ) -> Self {
        if checked {
            return self.with(
                slot,
                Some(FeedChoice {
                    stream: stream.to_owned(),
                    instance: instance.to_owned(),
                    episode: Some(episode),
                }),
            );
        }
        let same = self.slot(slot).is_some_and(|choice| {
            choice.same_stream(stream, instance)
                && choice
                    .episode
                    .as_ref()
                    .is_some_and(|current| current.same(&episode))
        });
        if same {
            self.with(slot, None)
        } else {
            self.clone()
        }
    }

    /// Empties a slot whose instance or stream is gone, and drops an episode
    /// whose stream no longer holds that collection.
    pub fn resolved_in(&self, registry: &ProviderRegistry, lists: &[StreamList]) -> Self {
        let resolve = |choice: Option<&FeedChoice>| -> Option<FeedChoice> {
            let choice = choice?;
            registry.instance(&choice.instance)?;
            let stream = lists
                .iter()
                .filter(|list| list.instance == choice.instance)
                .flat_map(|list| list.streams.iter())
                .find(|stream| stream.id == choice.stream)?;
            let episode = choice
                .episode
                .clone()
                .filter(|episode| episode.collection == stream.resource);
            Some(FeedChoice {
                episode,
                ..choice.clone()
            })
        };
        let a = resolve(self.a.as_ref());
        let b = resolve(self.b.as_ref());
        self.with(ViewerSlot::A, a).with(ViewerSlot::B, b)
    }

    pub fn body(&self, writer: ObjectWriter, path: &str) -> Result<ObjectWriter, ModelError> {
        let slot = |name: &str, choice: &Option<FeedChoice>| -> Result<Json, ModelError> {
            let Some(choice) = choice else {
                return Ok(Json::Null);
            };
            let episode = match &choice.episode {
                None => Json::Null,
                Some(episode) => episode.to_json(
                    &self.extra,
                    &format!("{name}.episode"),
                    &field(&field(path, name), "episode"),
                )?,
            };
            ObjectWriter::new()
                .string("stream", &choice.stream)
                .string("instance", &choice.instance)
                .field("episode", episode)
                .finish(&self.extra, name, &field(path, name))
        };
        Ok(writer
            .field("a", slot("a", &self.a)?)
            .field("b", slot("b", &self.b)?))
    }

    /// Reads the slots; unknown slot fields go to `extra`.
    pub fn read_body(
        reader: &mut ObjectReader,
        extra: &mut Vec<ExtraField>,
    ) -> Result<(Option<FeedChoice>, Option<FeedChoice>), ModelError> {
        let mut slot =
            |reader: &mut ObjectReader, name: &str| -> Result<Option<FeedChoice>, ModelError> {
                let Some(value) = reader.optional(name) else {
                    return Ok(None);
                };
                let path = reader.at(name);
                let mut slot = ObjectReader::new(value, &path)?;
                let stream = slot.string("stream")?;
                let instance = slot.string("instance")?;
                let episode = match slot.optional("episode") {
                    None => None,
                    Some(value) => Some(EpisodeChoice::read(
                        value,
                        &slot.at("episode"),
                        extra,
                        &format!("{name}.episode"),
                    )?),
                };
                slot.finish(extra, name)?;
                let choice = FeedChoice {
                    stream,
                    instance,
                    episode,
                };
                choice.check(&path)?;
                Ok(Some(choice))
            };
        let a = slot(reader, "a")?;
        let b = slot(reader, "b")?;
        Ok((a, b))
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = VIEWER_SELECTION.read(bytes)?;
        let mut reader = envelope.reader;
        let mut extra = Vec::new();
        let (a, b) = Self::read_body(&mut reader, &mut extra)?;
        reader.finish(&mut extra, "")?;
        let selection = Self {
            a,
            b,
            schema_minor: envelope.stored_minor,
            extra,
        };
        selection.check("")?;
        Ok(selection)
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check("")?;
        let writer = self.body(VIEWER_SELECTION.writer(self.schema_minor), "")?;
        VIEWER_SELECTION.finish(writer, &self.extra)
    }
}

/// Android's episode string, `e1|…` for a video and `e2|…|<INTENT>|…`
/// otherwise, at most 1024 characters, with a base64url title; it must
/// re-encode identically. The title must pass the full text rule.
pub fn decode_android_episode(encoded: &str) -> Option<EpisodeChoice> {
    if encoded.encode_utf16().count() > 1024 {
        return None;
    }
    let parts: Vec<&str> = encoded.split('|').collect();
    let intent = match (parts.first().copied(), parts.len()) {
        (Some("e1"), 7) => Intent::Video,
        (Some("e2"), 8) => match parts[6] {
            "BROADCAST" => Intent::Broadcast,
            "VIDEO" => Intent::Video,
            "CHANNEL" => Intent::Channel,
            "COLLECTION" => Intent::Collection,
            _ => return None,
        },
        _ => return None,
    };
    let title_bytes = encoding::from_base64_url(parts.last()?)?;
    let title = String::from_utf8(title_bytes).ok()?;
    let choice = EpisodeChoice {
        provider: parts[1].to_owned(),
        collection: Resource::new(parts[2], parts[3], Intent::Collection),
        episode: Resource::new(parts[4], parts[5], intent),
        title,
    };
    choice.check("").ok()?;
    (encode_android_episode(&choice) == encoded).then_some(choice)
}

/// Android's episode string for a choice (ASCII only).
pub fn encode_android_episode(choice: &EpisodeChoice) -> String {
    let title = encoding::to_base64(choice.title.as_bytes())
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_");
    let video = choice.episode.intent == Intent::Video;
    let mut parts = vec![
        if video { "e1" } else { "e2" }.to_owned(),
        choice.provider.clone(),
        choice.collection.kind.clone(),
        choice.collection.identity.clone(),
        choice.episode.kind.clone(),
        choice.episode.identity.clone(),
    ];
    if !video {
        parts.push(
            choice
                .episode
                .intent
                .legacy_name()
                .unwrap_or_default()
                .to_owned(),
        );
    }
    parts.push(title);
    parts.join("|")
}

#[export]
pub fn viewer_selection_from_json(json: Vec<u8>) -> Result<ViewerSelection, DocumentError> {
    ViewerSelection::from_json(&json)
}

#[export]
pub fn viewer_selection_to_json(selection: ViewerSelection) -> Result<Vec<u8>, DocumentError> {
    selection.to_json()
}

#[export]
pub fn viewer_selection_problem(selection: ViewerSelection) -> Option<ModelError> {
    selection.check("").err()
}

/// Checks (`checked`) or unchecks a stream in a slot.
#[export]
pub fn viewer_selection_assign(
    selection: ViewerSelection,
    slot: ViewerSlot,
    stream: String,
    instance: String,
    checked: bool,
) -> ViewerSelection {
    selection.assign(slot, &stream, &instance, checked)
}

/// Both slots set at once from the previous document (`None` for none):
/// its minor version and document-level unknown fields stay, and a slot
/// keeps its own unknown fields only while it holds the same choice.
#[export]
pub fn viewer_selection_assign_both(
    previous: Option<ViewerSelection>,
    a: Option<FeedChoice>,
    b: Option<FeedChoice>,
) -> ViewerSelection {
    previous
        .unwrap_or_default()
        .with(ViewerSlot::A, a)
        .with(ViewerSlot::B, b)
}

/// Checks or unchecks one episode of a collection stream in a slot.
#[export]
pub fn viewer_selection_assign_episode(
    selection: ViewerSelection,
    slot: ViewerSlot,
    stream: String,
    instance: String,
    episode: EpisodeChoice,
    checked: bool,
) -> ViewerSelection {
    selection.assign_episode(slot, &stream, &instance, episode, checked)
}

/// The selection with slots whose stream or instance is gone emptied, and
/// episodes whose stream no longer holds their collection dropped.
#[export]
pub fn viewer_selection_resolved_in(
    selection: ViewerSelection,
    registry: ProviderRegistry,
    lists: Vec<StreamList>,
) -> ViewerSelection {
    selection.resolved_in(&registry, &lists)
}

/// Why an episode choice is invalid, or `None`: a collection and a video or
/// broadcast of one provider, titled under the text rule (at most 160). A
/// listed child that fails it cannot be chosen.
#[export]
pub fn episode_choice_problem(choice: EpisodeChoice) -> Option<ModelError> {
    choice.check("").err()
}

/// Decodes Android's saved episode string (`e1|…`/`e2|…`), or `None`.
#[export]
pub fn decode_android_episode_choice(encoded: String) -> Option<EpisodeChoice> {
    decode_android_episode(&encoded)
}

/// Android's saved episode string for a choice (`e1|…`/`e2|…`, Android's
/// `ConfiguredEpisodeChoice.encode`).
#[export]
pub fn encode_android_episode_choice(choice: EpisodeChoice) -> String {
    encode_android_episode(&choice)
}
