//! The setup bundle: registry, stream lists, viewer selection and text
//! settings in one document, for platforms that store setup as one record
//! (the web). Each part is written without its own envelope.

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::provider::{InstanceRecord, ProviderRegistry};
use crate::selection::ViewerSelection;
use crate::stream::{StreamList, check_stream_ids};
use crate::text_settings::ProviderTextSettings;

pub const SETUP_BUNDLE: DocumentType = DocumentType {
    format: "tachiai-setup-bundle",
    major: 1,
    minor: 0,
    max_bytes: MAX_SETUP_BUNDLE_DOCUMENT_BYTES,
};
/// Sized by `tests::largest_documents` for a setup full to its counts.
pub const MAX_SETUP_BUNDLE_DOCUMENT_BYTES: usize = 1024 * 1024;

/// The whole public setup. `streams` holds at most one list per registry
/// instance, in registry order; an instance without a list has no streams.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupBundle {
    pub registry: ProviderRegistry,
    pub streams: Vec<StreamList>,
    pub selection: ViewerSelection,
    pub text_settings: ProviderTextSettings,
    pub schema_minor: u32,
    pub extra: Vec<ExtraField>,
}

impl SetupBundle {
    /// The uncommitted default registry with nothing else configured.
    pub fn uncommitted_default() -> Self {
        Self {
            registry: ProviderRegistry::uncommitted_default(),
            streams: Vec::new(),
            selection: ViewerSelection::default(),
            text_settings: ProviderTextSettings::default(),
            schema_minor: 0,
            extra: Vec::new(),
        }
    }

    pub fn check(&self) -> Result<(), ModelError> {
        self.registry
            .check()
            .map_err(|error| ModelError::new(field("registry", &error.path), error.reason))?;
        json::check_extra_paths(&self.registry.extra, &[""], "registry")?;
        let mut previous: Option<usize> = None;
        for (position, list) in self.streams.iter().enumerate() {
            let path = index("streams", position);
            list.check(&path)?;
            let Some(owner) = self
                .registry
                .instances
                .iter()
                .position(|instance| instance.id == list.instance)
            else {
                return Err(ModelError::new(field(&path, "instance"), Reason::NotFound));
            };
            if previous.is_some_and(|previous| previous >= owner) {
                // Lists follow registry order, one per instance.
                let reason = if previous == Some(owner) {
                    Reason::Duplicate
                } else {
                    Reason::Pattern
                };
                return Err(ModelError::new(field(&path, "instance"), reason));
            }
            previous = Some(owner);
            if self.registry.instances[owner].service != list.provider {
                return Err(ModelError::new(
                    field(&path, "provider"),
                    Reason::ServiceMismatch,
                ));
            }
        }
        check_stream_ids(&self.streams, "streams")?;
        self.selection.check("selection")?;
        self.text_settings.check("textSettings")?;
        json::check_extra_paths(&self.extra, &[""], "")
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = SETUP_BUNDLE.read(bytes)?;
        let mut reader = envelope.reader;

        let mut registry_reader = ObjectReader::new(reader.required("registry")?, "registry")?;
        let instances = ProviderRegistry::read_body(&mut registry_reader)?;
        let mut registry_extra = Vec::new();
        registry_reader.finish(&mut registry_extra, "")?;

        let path = reader.at("streams");
        let mut streams = Vec::new();
        for (position, item) in reader.array("streams")?.into_iter().enumerate() {
            let mut list_reader = ObjectReader::new(item, &index(&path, position))?;
            let (instance, provider, items) = StreamList::read_body(&mut list_reader)?;
            let mut extra = Vec::new();
            list_reader.finish(&mut extra, "")?;
            streams.push(StreamList {
                instance,
                provider,
                streams: items,
                schema_minor: 0,
                extra,
            });
        }

        let mut selection_reader = ObjectReader::new(reader.required("selection")?, "selection")?;
        let mut selection_extra = Vec::new();
        let (a, b) = ViewerSelection::read_body(&mut selection_reader, &mut selection_extra)?;
        selection_reader.finish(&mut selection_extra, "")?;

        let mut text_reader = ObjectReader::new(reader.required("textSettings")?, "textSettings")?;
        let (languages, frame_text, provider_text) =
            ProviderTextSettings::read_body(&mut text_reader)?;
        let mut text_extra = Vec::new();
        text_reader.finish(&mut text_extra, "")?;

        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let bundle = Self {
            registry: ProviderRegistry {
                instances,
                schema_minor: 0,
                extra: registry_extra,
            },
            streams,
            selection: ViewerSelection {
                a,
                b,
                schema_minor: 0,
                extra: selection_extra,
            },
            text_settings: ProviderTextSettings {
                languages,
                frame_text,
                provider_text,
                schema_minor: 0,
                extra: text_extra,
            }
            .normalized(),
            schema_minor: envelope.stored_minor,
            extra,
        };
        bundle.check()?;
        Ok(bundle)
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check()?;
        let registry = self
            .registry
            .body(ObjectWriter::new(), "registry")?
            .finish(&self.registry.extra, "", "registry")?;
        let streams = self
            .streams
            .iter()
            .enumerate()
            .map(|(position, list)| {
                let path = index("streams", position);
                list.body(ObjectWriter::new(), &path)?
                    .finish(&list.extra, "", &path)
            })
            .collect::<Result<Vec<Json>, ModelError>>()?;
        let selection = self
            .selection
            .body(ObjectWriter::new(), "selection")?
            .finish(&self.selection.extra, "", "selection")?;
        let text_settings = self.text_settings.body(ObjectWriter::new()).finish(
            &self.text_settings.extra,
            "",
            "textSettings",
        )?;
        let writer = SETUP_BUNDLE
            .writer(self.schema_minor)
            .field("registry", registry)
            .field("streams", Json::Array(streams))
            .field("selection", selection)
            .field("textSettings", text_settings);
        SETUP_BUNDLE.finish(writer, &self.extra)
    }
}

#[export]
pub fn setup_bundle_from_json(json: Vec<u8>) -> Result<SetupBundle, DocumentError> {
    SetupBundle::from_json(&json)
}

#[export]
pub fn setup_bundle_to_json(bundle: SetupBundle) -> Result<Vec<u8>, DocumentError> {
    bundle.to_json()
}

/// Why a bundle is invalid (including stream IDs repeated across lists,
/// decision Q7), or `None`.
#[export]
pub fn setup_bundle_problem(bundle: SetupBundle) -> Option<ModelError> {
    bundle.check().err()
}

/// The setup shown while nothing is stored: the uncommitted default
/// registry, no streams, an empty selection and default text settings.
#[export]
pub fn setup_bundle_uncommitted_default() -> SetupBundle {
    SetupBundle::uncommitted_default()
}

impl SetupBundle {
    /// The lists in registry order, one per instance.
    fn ordered(mut self) -> Self {
        let instances = &self.registry.instances;
        self.streams
            .sort_by_key(|list| instances.iter().position(|item| item.id == list.instance));
        self
    }

    /// An instance's stream list, or a new empty one when it has none.
    pub fn stream_list(&self, instance: &str) -> Result<StreamList, ModelError> {
        if let Some(list) = self.streams.iter().find(|list| list.instance == instance) {
            return Ok(list.clone());
        }
        let owner = self
            .registry
            .instance(instance)
            .ok_or_else(|| ModelError::new("instance", Reason::NotFound))?;
        StreamList::new(instance, owner.service.clone())
    }

    /// The bundle with `list` as its instance's stream list, in registry order.
    pub fn with_stream_list(&self, list: StreamList) -> Result<Self, ModelError> {
        if self.registry.instance(&list.instance).is_none() {
            return Err(ModelError::new(field("list", "instance"), Reason::NotFound));
        }
        let mut next = self.clone();
        next.streams.retain(|item| item.instance != list.instance);
        next.streams.push(list);
        Ok(next.ordered())
    }

    /// Reorders the instances this version shows (instances of a service it
    /// does not offer keep their places at the end); the lists follow.
    pub fn reorder_providers(&self, order: &[String]) -> Result<Self, ModelError> {
        Ok(Self {
            registry: self.registry.reorder_shown(order)?,
            ..self.clone()
        }
        .ordered())
    }

    /// Removes an instance with its stream list and text settings entries.
    /// Its grant records are the platform's to delete.
    pub fn remove_provider(&self, id: &str) -> Result<Self, ModelError> {
        let removal = self.registry.remove(id)?;
        let mut next = Self {
            registry: removal.registry,
            ..self.clone()
        };
        for record in removal.records {
            match record {
                InstanceRecord::StreamList => next.streams.retain(|list| list.instance != id),
                InstanceRecord::TextSettings => {
                    next.text_settings = next.text_settings.without_instance(id)
                }
                InstanceRecord::AbemaGrant | InstanceRecord::TwitchGrant => {}
            }
        }
        Ok(next)
    }

    /// The bundle with no stale A/B choice: a slot whose stream or instance
    /// is gone is emptied, and an episode its stream no longer holds dropped.
    pub fn resolved(&self) -> Self {
        Self {
            selection: self.selection.resolved_in(&self.registry, &self.streams),
            ..self.clone()
        }
    }
}

/// An instance's stream list in the bundle, or a new empty one when it has
/// none (`NotFound` for an instance the registry lacks).
#[export]
pub fn setup_bundle_stream_list(
    bundle: SetupBundle,
    instance: String,
) -> Result<StreamList, RecordError> {
    Ok(bundle.stream_list(&instance)?)
}

/// The bundle with `list` replacing its instance's stream list (or added),
/// the lists kept in registry order.
#[export]
pub fn setup_bundle_set_stream_list(
    bundle: SetupBundle,
    list: StreamList,
) -> Result<SetupBundle, RecordError> {
    Ok(bundle.with_stream_list(list)?)
}

/// Reorders the instances this version shows to `order`, which names each
/// exactly once; instances of a service it does not offer keep their places
/// at the end, and the stream lists follow the new order.
#[export]
pub fn setup_bundle_reorder_providers(
    bundle: SetupBundle,
    order: Vec<String>,
) -> Result<SetupBundle, RecordError> {
    Ok(bundle.reorder_providers(&order)?)
}

/// Removes an instance and the bundle's records of it: its stream list and
/// its text settings entries. Its grant records are the platform's.
#[export]
pub fn setup_bundle_remove_provider(
    bundle: SetupBundle,
    id: String,
) -> Result<SetupBundle, RecordError> {
    Ok(bundle.remove_provider(&id)?)
}

/// The bundle with its selection resolved against its registry and lists
/// (`viewer_selection_resolved_in`): every changed setup is written so.
#[export]
pub fn setup_bundle_resolved(bundle: SetupBundle) -> SetupBundle {
    bundle.resolved()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{MAX_PROVIDER_REGISTRY_DOCUMENT_BYTES, ProviderInstance, RouteRef};
    use crate::quality::{AudioCodec, AudioRequest, QualityPreference, VideoCodec, VideoRequest};
    use crate::resource::{Intent, Resource, Service};
    use crate::selection::{EpisodeChoice, FeedChoice, MAX_VIEWER_SELECTION_DOCUMENT_BYTES};
    use crate::stream::{Availability, ConfiguredStream, MAX_STREAM_LIST_DOCUMENT_BYTES};
    use crate::text_settings::{LanguageChoice, MAX_TEXT_SETTINGS_DOCUMENT_BYTES, SourceLanguage};

    /// The most UTF-8 bytes `units` UTF-16 units can take: three-byte BMP
    /// characters (a supplementary character is four bytes for two units).
    fn longest(units: usize, variant: usize) -> String {
        let mut text: String = std::iter::repeat_n('あ', units - 1).collect();
        text.push(char::from_u32(0x4E00 + variant as u32).unwrap());
        text
    }

    fn uuid(n: usize) -> String {
        format!("{:08x}-0000-4000-8000-{:012x}", n, n)
    }

    fn token(n: usize) -> String {
        format!("t{:031}", n)
    }

    fn largest_registry() -> ProviderRegistry {
        let instances = (0..16)
            .map(|n| ProviderInstance {
                id: uuid(1000 + n),
                service: Service::Unsupported { token: token(n) },
                default_name: longest(64, n),
                custom_name: Some(longest(64, n + 100)),
                routes: (0..8)
                    .map(|r| RouteRef::Saved {
                        route: uuid(2000 + r),
                        name_snapshot: Some(longest(64, r)),
                    })
                    .collect(),
                previous_routes: (0..32)
                    .map(|r| RouteRef::Saved {
                        route: uuid(3000 + r),
                        name_snapshot: Some(longest(64, r)),
                    })
                    .collect(),
                extra: Vec::new(),
            })
            .collect();
        ProviderRegistry {
            instances,
            schema_minor: u32::MAX,
            extra: Vec::new(),
        }
    }

    fn largest_list(owner: usize, service: Service) -> StreamList {
        let streams = (0..32)
            .map(|n| ConfiguredStream {
                id: uuid(10_000 * (owner + 1) + n),
                resource: Resource::new(&token(n), &format!("{n:0>256}"), Intent::Broadcast),
                title: longest(160, n),
                availability: Availability::Unavailable,
                scheduled_start_ms: Some(99_999_999_999_000),
                duration_seconds: Some(604_800),
                replay_length_seconds: Some(604_800),
                quality: QualityPreference {
                    video: Some(VideoRequest {
                        codec: VideoCodec::Unsupported { token: token(1) },
                        bitrate_bps: Some(1_000_000_000),
                        width: 16_384,
                        height: 16_384,
                    }),
                    audio: Some(AudioRequest {
                        codec: AudioCodec::Unsupported { token: token(2) },
                        bitrate_bps: Some(1_000_000_000),
                        channel_count: 64,
                        sample_rate_hz: 768_000,
                    }),
                },
                extra: Vec::new(),
            })
            .collect();
        StreamList {
            instance: uuid(1000 + owner),
            provider: service,
            streams,
            schema_minor: u32::MAX,
            extra: Vec::new(),
        }
    }

    fn largest_selection() -> ViewerSelection {
        let choice = |n: usize| FeedChoice {
            stream: uuid(n),
            instance: uuid(n + 1),
            episode: Some(EpisodeChoice {
                provider: token(0),
                collection: Resource::new(&token(1), &"c".repeat(256), Intent::Collection),
                episode: Resource::new(&token(2), &"e".repeat(256), Intent::Broadcast),
                title: longest(160, n),
            }),
        };
        ViewerSelection {
            a: Some(choice(1)),
            b: Some(choice(2)),
            schema_minor: u32::MAX,
            extra: Vec::new(),
        }
    }

    fn largest_text_settings() -> ProviderTextSettings {
        let tag = "abcdefgh-12345678-12345678-1234567";
        assert_eq!(tag.len(), 34);
        ProviderTextSettings {
            languages: (0..64)
                .map(|n| LanguageChoice {
                    instance: uuid(n),
                    language: SourceLanguage::Unsupported {
                        tag: format!("{tag}{}", n % 10),
                    },
                })
                .collect(),
            frame_text: (0..64).map(uuid).collect(),
            provider_text: (0..64).map(uuid).collect(),
            schema_minor: u32::MAX,
            extra: Vec::new(),
        }
    }

    /// Each limit is the next power of two above the largest valid document
    /// (every count at its maximum, every string at its longest; unknown
    /// fields excluded, as they must fit within the limit).
    #[test]
    fn largest_documents() {
        let limit = |size: usize| size.next_power_of_two();
        let registry = largest_registry();
        let size = registry.to_json().unwrap().len();
        assert_eq!(
            limit(size),
            MAX_PROVIDER_REGISTRY_DOCUMENT_BYTES,
            "registry {size}"
        );

        let list = largest_list(0, Service::Unsupported { token: token(0) });
        let size = list.to_json().unwrap().len();
        assert_eq!(
            limit(size),
            MAX_STREAM_LIST_DOCUMENT_BYTES,
            "stream list {size}"
        );

        let selection = largest_selection();
        let size = selection.to_json().unwrap().len();
        assert_eq!(
            limit(size),
            MAX_VIEWER_SELECTION_DOCUMENT_BYTES,
            "selection {size}"
        );

        let settings = largest_text_settings();
        let size = settings.to_json().unwrap().len();
        assert_eq!(
            limit(size),
            MAX_TEXT_SETTINGS_DOCUMENT_BYTES,
            "text settings {size}"
        );

        let streams: Vec<StreamList> = registry
            .instances
            .iter()
            .enumerate()
            .map(|(owner, instance)| largest_list(owner, instance.service.clone()))
            .collect();
        let bundle = SetupBundle {
            registry,
            streams,
            selection,
            text_settings: settings,
            schema_minor: u32::MAX,
            extra: Vec::new(),
        };
        let size = bundle.to_json().unwrap().len();
        assert_eq!(
            limit(size),
            MAX_SETUP_BUNDLE_DOCUMENT_BYTES,
            "bundle {size}"
        );
    }
}
