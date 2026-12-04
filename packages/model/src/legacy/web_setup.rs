//! The web's legacy public setup: `tachiai-app-public` / `setup` / `config`
//! (schema 1, `W/app-config.ts`) and `tachiai-app-quality` / `defaults` /
//! `record` (`W/app-quality-store.ts`), merged into one setup bundle.
//!
//! The page passes both records as JSON text (`JSON.stringify` of the stored
//! structured-clone values). Shapes the web never stored are `Malformed`;
//! values that break the shared rules are `Invalid`.

use crate::error::MigrationError;
use crate::export;
use crate::json::{self, Json};
use crate::legacy::android_setup::legacy_twitch_live;
use crate::provider::{ProviderInstance, ProviderRegistry, RouteRef};
use crate::quality::{AudioCodec, AudioRequest, QualityPreference, VideoCodec, VideoRequest};
use crate::resource::{Intent, Resource, Service};
use crate::selection::{EpisodeChoice, FeedChoice, ViewerSelection};
use crate::setup::SetupBundle;
use crate::stream::{Availability, ConfiguredStream, StreamList};
use crate::text_settings::ProviderTextSettings;

type Fields = Vec<(String, Json)>;

/// An object with exactly `keys` (in any order).
fn exact(value: Json, keys: &[&str]) -> Result<Fields, MigrationError> {
    match value {
        Json::Object(fields)
            if fields.len() == keys.len()
                && fields.iter().all(|(key, _)| keys.contains(&key.as_str())) =>
        {
            Ok(fields)
        }
        _ => Err(MigrationError::Malformed),
    }
}

/// An object whose keys are all in `allowed`.
fn within(value: Json, allowed: &[&str]) -> Result<Fields, MigrationError> {
    match value {
        Json::Object(fields)
            if fields
                .iter()
                .all(|(key, _)| allowed.contains(&key.as_str())) =>
        {
            Ok(fields)
        }
        _ => Err(MigrationError::Malformed),
    }
}

fn take(fields: &mut Fields, key: &str) -> Option<Json> {
    let position = fields.iter().position(|(name, _)| name == key)?;
    Some(fields.remove(position).1)
}

fn string(fields: &mut Fields, key: &str) -> Result<String, MigrationError> {
    match take(fields, key) {
        Some(Json::String(text)) => Ok(text),
        _ => Err(MigrationError::Malformed),
    }
}

fn array(fields: &mut Fields, key: &str, maximum: usize) -> Result<Vec<Json>, MigrationError> {
    match take(fields, key) {
        Some(Json::Array(items)) if items.len() <= maximum => Ok(items),
        _ => Err(MigrationError::Malformed),
    }
}

fn intent(name: &str) -> Result<Intent, MigrationError> {
    Ok(match name {
        "CHANNEL" => Intent::Channel,
        "BROADCAST" => Intent::Broadcast,
        "VIDEO" => Intent::Video,
        "COLLECTION" => Intent::Collection,
        _ => return Err(MigrationError::Malformed),
    })
}

/// Android's `CatalogAvailability` name, as the web stores it (#970).
fn availability(name: &str) -> Result<Availability, MigrationError> {
    Ok(match name {
        "UNKNOWN" => Availability::Unknown,
        "UPCOMING" => Availability::Upcoming,
        "LIVE" => Availability::Live,
        "OFFLINE" => Availability::Offline,
        "AVAILABLE" => Availability::Available,
        "EXPIRED" => Availability::Expired,
        "UNAVAILABLE" => Availability::Unavailable,
        _ => return Err(MigrationError::Malformed),
    })
}

fn resource(value: Json) -> Result<Resource, MigrationError> {
    let mut fields = exact(value, &["kind", "identity", "intent"])?;
    let kind = string(&mut fields, "kind")?;
    let identity = string(&mut fields, "identity")?;
    let intent = intent(&string(&mut fields, "intent")?)?;
    Ok(Resource::new(&kind, &identity, intent))
}

fn number(fields: &mut Fields, key: &str, required: bool) -> Result<Option<i64>, MigrationError> {
    match take(fields, key) {
        None if !required => Ok(None),
        Some(Json::Int(value)) if i64::try_from(value).is_ok() => Ok(Some(value as i64)),
        _ => Err(MigrationError::Malformed),
    }
}

/// One `QualityRequest` (`W/quality.ts`): `null` or a track with an
/// uppercase codec. Bounds are the shared rules' (checked by the bundle).
fn quality(value: Json) -> Result<QualityPreference, MigrationError> {
    let mut fields = exact(value, &["video", "audio"])?;
    let video = match take(&mut fields, "video") {
        Some(Json::Null) => None,
        Some(value) => {
            let mut track = within(value, &["kind", "codec", "bitrateBps", "width", "height"])?;
            if string(&mut track, "kind")? != "video" {
                return Err(MigrationError::Malformed);
            }
            let codec = match string(&mut track, "codec")?.as_str() {
                "AVC" => VideoCodec::Avc,
                "HEVC" => VideoCodec::Hevc,
                "AV1" => VideoCodec::Av1,
                "VP8" => VideoCodec::Vp8,
                "VP9" => VideoCodec::Vp9,
                _ => return Err(MigrationError::Malformed),
            };
            Some(VideoRequest {
                codec,
                bitrate_bps: number(&mut track, "bitrateBps", false)?,
                width: number(&mut track, "width", true)?.unwrap_or_default(),
                height: number(&mut track, "height", true)?.unwrap_or_default(),
            })
        }
        None => return Err(MigrationError::Malformed),
    };
    let audio = match take(&mut fields, "audio") {
        Some(Json::Null) => None,
        Some(value) => {
            let mut track = within(
                value,
                &[
                    "kind",
                    "codec",
                    "bitrateBps",
                    "channelCount",
                    "sampleRateHz",
                ],
            )?;
            if string(&mut track, "kind")? != "audio" {
                return Err(MigrationError::Malformed);
            }
            let codec = match string(&mut track, "codec")?.as_str() {
                "AAC" => AudioCodec::Aac,
                "OPUS" => AudioCodec::Opus,
                "VORBIS" => AudioCodec::Vorbis,
                "AC3" => AudioCodec::Ac3,
                "EAC3" => AudioCodec::Eac3,
                "MP3" => AudioCodec::Mp3,
                _ => return Err(MigrationError::Malformed),
            };
            Some(AudioRequest {
                codec,
                bitrate_bps: number(&mut track, "bitrateBps", false)?,
                channel_count: number(&mut track, "channelCount", true)?.unwrap_or_default(),
                sample_rate_hz: number(&mut track, "sampleRateHz", true)?.unwrap_or_default(),
            })
        }
        None => return Err(MigrationError::Malformed),
    };
    Ok(QualityPreference { video, audio })
}

/// The quality record's `defaults`, keyed `<instance>:<stream>`.
fn quality_defaults(text: &str) -> Result<Vec<(String, QualityPreference)>, MigrationError> {
    let mut record = exact(
        json::parse(text.as_bytes()).ok_or(MigrationError::Malformed)?,
        &["schema", "defaults"],
    )?;
    if take(&mut record, "schema") != Some(Json::Int(1)) {
        return Err(MigrationError::Malformed);
    }
    let Some(Json::Object(defaults)) = take(&mut record, "defaults") else {
        return Err(MigrationError::Malformed);
    };
    defaults
        .into_iter()
        .map(|(key, value)| Ok((key, quality(value)?)))
        .collect()
}

/// A route reference: `'system'` or a saved profile's UUID, without a name
/// snapshot (the web stores none).
fn route(value: Json) -> Result<RouteRef, MigrationError> {
    match value {
        Json::String(text) if text == "system" => Ok(RouteRef::System),
        Json::String(route) => Ok(RouteRef::Saved {
            route,
            name_snapshot: None,
        }),
        _ => Err(MigrationError::Malformed),
    }
}

/// Migrates the web's public setup and stream quality records into one
/// bundle. Intents, availability and codecs are lowercased, a stream's
/// scheduled start and length are kept (#970), route IDs become references
/// without a name snapshot, built-in Twitch live entries are dropped and A/B
/// choices whose stream is gone are emptied (Android's rules). There are no
/// text settings.
pub fn web_app_config(config: &str, quality: Option<&str>) -> Result<SetupBundle, MigrationError> {
    let mut root = exact(
        json::parse(config.as_bytes()).ok_or(MigrationError::Malformed)?,
        &["schema", "providers", "assignments"],
    )?;
    if take(&mut root, "schema") != Some(Json::Int(1)) {
        return Err(MigrationError::Malformed);
    }
    let qualities = quality
        .map(quality_defaults)
        .transpose()?
        .unwrap_or_default();
    let mut instances = Vec::new();
    let mut lists = Vec::new();
    for provider in array(&mut root, "providers", 16)? {
        let mut fields = exact(
            provider,
            &[
                "id",
                "service",
                "defaultName",
                "customName",
                "routes",
                "streams",
            ],
        )?;
        let id = string(&mut fields, "id")?;
        let service = match string(&mut fields, "service")?.as_str() {
            "abema" => Service::Abema,
            "twitch" => Service::Twitch,
            _ => return Err(MigrationError::Malformed),
        };
        let default_name = string(&mut fields, "defaultName")?;
        let custom_name = match take(&mut fields, "customName") {
            Some(Json::Null) => None,
            Some(Json::String(name)) => Some(name),
            _ => return Err(MigrationError::Malformed),
        };
        let routes = array(&mut fields, "routes", 8)?
            .into_iter()
            .map(route)
            .collect::<Result<_, _>>()?;
        let mut streams = Vec::new();
        for stream in array(&mut fields, "streams", 32)? {
            let mut stream = within(
                stream,
                &[
                    "id",
                    "title",
                    "resource",
                    "availability",
                    "scheduledStartMs",
                    "durationSeconds",
                ],
            )?;
            let stream_id = string(&mut stream, "id")?;
            let title = string(&mut stream, "title")?;
            let resource =
                resource(take(&mut stream, "resource").ok_or(MigrationError::Malformed)?)?;
            let availability = availability(&string(&mut stream, "availability")?)?;
            let scheduled_start_ms = number(&mut stream, "scheduledStartMs", false)?;
            let duration_seconds = number(&mut stream, "durationSeconds", false)?;
            let key = format!("{id}:{stream_id}");
            let quality = qualities
                .iter()
                .find(|(candidate, _)| *candidate == key)
                .map(|(_, quality)| quality.clone())
                .unwrap_or_default();
            streams.push(ConfiguredStream {
                id: stream_id,
                resource,
                title,
                availability,
                scheduled_start_ms,
                duration_seconds,
                replay_length_seconds: None,
                quality,
                extra: Vec::new(),
            });
        }
        lists.push(StreamList {
            instance: id.clone(),
            provider: service.clone(),
            streams,
            schema_minor: 0,
            extra: Vec::new(),
        });
        instances.push(ProviderInstance {
            id,
            service,
            default_name,
            custom_name,
            routes,
            previous_routes: Vec::new(),
            extra: Vec::new(),
        });
    }
    let registry = ProviderRegistry {
        instances,
        schema_minor: 0,
        extra: Vec::new(),
    };
    let mut assignments = exact(
        take(&mut root, "assignments").ok_or(MigrationError::Malformed)?,
        &["A", "B"],
    )?;
    let mut slot = |side: &str| -> Result<Option<FeedChoice>, MigrationError> {
        let value = take(&mut assignments, side).ok_or(MigrationError::Malformed)?;
        if value == Json::Null {
            return Ok(None);
        }
        let mut choice = within(value, &["itemId", "instanceId", "episode"])?;
        let stream = string(&mut choice, "itemId")?;
        let instance = string(&mut choice, "instanceId")?;
        let episode = match take(&mut choice, "episode") {
            None => None,
            Some(value) => {
                let mut fields = exact(value, &["collection", "episode", "title"])?;
                let collection =
                    resource(take(&mut fields, "collection").ok_or(MigrationError::Malformed)?)?;
                let episode =
                    resource(take(&mut fields, "episode").ok_or(MigrationError::Malformed)?)?;
                let title = string(&mut fields, "title")?;
                // The web stores no provider; the episode belongs to the
                // slot's instance, whose service names it. A stale slot is
                // emptied below.
                registry.instance(&instance).map(|owner| EpisodeChoice {
                    provider: owner.service.token().to_owned(),
                    collection,
                    episode,
                    title,
                })
            }
        };
        Ok(Some(FeedChoice {
            stream,
            instance,
            episode,
        }))
    };
    let a = slot("A")?;
    let b = slot("B")?;
    let selection = ViewerSelection {
        a,
        b,
        schema_minor: 0,
        extra: Vec::new(),
    };
    selection.check("selection")?;
    // The web drops unplayable built-in Twitch live entries when it reads
    // the setup, as Android does (the core's rule); a choice of one empties.
    for list in &mut lists {
        list.streams
            .retain(|stream| !legacy_twitch_live(&list.instance, &list.provider, stream));
    }
    let selection = selection.resolved_in(&registry, &lists);
    let bundle = SetupBundle {
        registry,
        streams: lists,
        selection,
        text_settings: ProviderTextSettings::default(),
        schema_minor: 0,
        extra: Vec::new(),
    };
    bundle.check()?;
    Ok(bundle)
}

/// Migrates the web's `tachiai-app-public` setup record, merging the
/// `tachiai-app-quality` record (`None` when absent), into a setup bundle.
#[export]
pub fn migrate_from_web_app_config(
    config: String,
    quality: Option<String>,
) -> Result<SetupBundle, MigrationError> {
    web_app_config(&config, quality.as_deref())
}
