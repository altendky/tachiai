//! The setup bundle: registry, stream lists, viewer selection and text
//! settings in one document, for platforms that store setup as one record
//! (the web). Each part is written without its own envelope.

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, field, index};
use crate::export;
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::provider::ProviderRegistry;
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
