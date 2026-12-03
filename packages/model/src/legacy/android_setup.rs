//! Android's legacy setup records: `provider-instances`, `provider-setup`
//! with `source-setup`, `configured-provider-instance-<id>`,
//! `viewer-selection` and `provider-text-translation`.
//!
//! Each helper receives the decrypted plaintext of one record and returns
//! the canonical record, or an error that leaves the legacy record in place.

use crate::error::{MigrationError, ModelError, Reason, field, index};
use crate::export;
use crate::id::{ABEMA_PROVIDER_ID, TWITCH_PROVIDER_ID, is_uuid};
use crate::legacy::java_data::JavaReader;
use crate::limits::{
    MAX_PREVIOUS_ROUTES, MAX_PROVIDER_INSTANCES, MAX_PROVIDER_ROUTES, MAX_STREAMS_PER_PROVIDER,
    MAX_TEXT_SETTINGS_ENTRIES,
};
use crate::provider::{ProviderInstance, ProviderRegistry, RouteRef, check_text};
use crate::quality::{AudioCodec, AudioRequest, QualityPreference, VideoCodec, VideoRequest};
use crate::resource::{Intent, Resource, Service};
use crate::selection::{FeedChoice, ViewerSelection, decode_android_episode};
use crate::stream::{Availability, ConfiguredStream, StreamList};
use crate::text_settings::{LanguageChoice, ProviderTextSettings, SourceLanguage};

/// Android's `SourceRouteChoice`, including the legacy `SOURCE_DEFAULT`.
#[derive(Clone, Debug, PartialEq)]
enum LegacyRoute {
    SourceDefault,
    Route(RouteRef),
}

impl LegacyRoute {
    /// The distinctness key of `distinctBy { it.mode to it.connectionId }`.
    fn key(&self) -> (u8, Option<&str>) {
        match self {
            LegacyRoute::SourceDefault => (0, None),
            LegacyRoute::Route(RouteRef::System) => (1, None),
            LegacyRoute::Route(route) => (2, route.key()),
        }
    }
}

fn invalid(path: impl Into<String>, reason: Reason) -> MigrationError {
    ModelError::new(path, reason).into()
}

/// One `SourceRouteChoice`: mode name, then ID and name for a saved route.
fn read_choice(input: &mut JavaReader<'_>, path: &str) -> Result<LegacyRoute, MigrationError> {
    match input.utf()?.as_str() {
        "SOURCE_DEFAULT" => Ok(LegacyRoute::SourceDefault),
        "SYSTEM" => Ok(LegacyRoute::Route(RouteRef::System)),
        "SAVED_CONNECTION" => {
            let route = input.utf()?;
            let name = input.utf()?;
            if !is_uuid(&route) {
                return Err(invalid(field(path, "route"), Reason::Pattern));
            }
            check_text(
                &name,
                crate::limits::MAX_PROVIDER_NAME,
                &field(path, "nameSnapshot"),
            )?;
            Ok(LegacyRoute::Route(RouteRef::Saved {
                route,
                name_snapshot: Some(name),
            }))
        }
        _ => Err(MigrationError::Malformed),
    }
}

/// A route allowed in a pool or history: never `SOURCE_DEFAULT`.
fn concrete(route: LegacyRoute, path: &str) -> Result<RouteRef, MigrationError> {
    match route {
        LegacyRoute::Route(route) => Ok(route),
        LegacyRoute::SourceDefault => Err(invalid(path, Reason::Pattern)),
    }
}

fn count(input: &mut JavaReader<'_>, min: i32, max: u32) -> Result<usize, MigrationError> {
    let value = input.i32()?;
    if value < min || value > max as i32 {
        return Err(MigrationError::Malformed);
    }
    Ok(value as usize)
}

fn finish_registry(instances: Vec<ProviderInstance>) -> Result<ProviderRegistry, MigrationError> {
    let registry = ProviderRegistry {
        instances,
        schema_minor: 0,
        extra: Vec::new(),
    };
    registry.check()?;
    Ok(registry)
}

/// `provider-instances` versions 1–3 (`ProviderInstanceStore.decode`).
///
/// Version 1 has one optional route, later versions a pool. Versions 1 and 2
/// require both default instances. Retired `YOUTUBE` entries are dropped.
pub fn android_provider_instances(plain: &[u8]) -> Result<ProviderRegistry, MigrationError> {
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if !(1..=3).contains(&version) {
        return Err(MigrationError::UnknownVersion { version });
    }
    let total = count(
        &mut input,
        if version < 3 { 2 } else { 0 },
        MAX_PROVIDER_INSTANCES,
    )?;
    let mut instances = Vec::new();
    for position in 0..total {
        let path = index("instances", position);
        let id = input.utf()?;
        let service = match input.utf()?.as_str() {
            "ABEMA" => Some(Service::Abema),
            "TWITCH" => Some(Service::Twitch),
            "YOUTUBE" => None,
            _ => return Err(MigrationError::Malformed),
        };
        let default_name = input.utf()?;
        let custom_name = if input.bool()? {
            Some(input.utf()?)
        } else {
            None
        };
        let routes_path = field(&path, "routes");
        let routes: Vec<LegacyRoute> = if version == 1 {
            if input.bool()? {
                vec![read_choice(&mut input, &index(&routes_path, 0))?]
            } else {
                Vec::new()
            }
        } else {
            let routes = count(&mut input, 0, MAX_PROVIDER_ROUTES)?;
            (0..routes)
                .map(|route| read_choice(&mut input, &index(&routes_path, route)))
                .collect::<Result<_, _>>()?
        };
        let previous_path = field(&path, "previousRoutes");
        let previous = count(&mut input, 0, MAX_PREVIOUS_ROUTES)?;
        let previous: Vec<LegacyRoute> = (0..previous)
            .map(|route| read_choice(&mut input, &index(&previous_path, route)))
            .collect::<Result<_, _>>()?;
        let Some(service) = service else {
            continue;
        };
        let routes = routes
            .into_iter()
            .enumerate()
            .map(|(route, value)| concrete(value, &index(&routes_path, route)))
            .collect::<Result<_, _>>()?;
        let previous_routes = previous
            .into_iter()
            .enumerate()
            .map(|(route, value)| concrete(value, &index(&previous_path, route)))
            .collect::<Result<_, _>>()?;
        instances.push(ProviderInstance {
            id,
            service,
            default_name,
            custom_name,
            routes,
            previous_routes,
            extra: Vec::new(),
        });
    }
    input.finish()?;
    if version < 3 {
        for (id, service) in [
            (ABEMA_PROVIDER_ID, Service::Abema),
            (TWITCH_PROVIDER_ID, Service::Twitch),
        ] {
            let matching: Vec<_> = instances
                .iter()
                .filter(|instance| instance.id == id)
                .collect();
            if matching.len() != 1 || matching[0].service != service {
                return Err(MigrationError::Malformed);
            }
        }
    }
    finish_registry(instances)
}

/// Android's former built-in sources (`PrototypeSource`), in order.
const SOURCES: [(&str, &str); 6] = [
    ("ABEMA_LIVE", "abema"),
    ("ABEMA_REPLAY", "abema"),
    ("TWITCH_LIVE", "twitch"),
    ("TWITCH_CHILLHOP_LIVE", "twitch"),
    ("TWITCH_VIRTUAL_JAPAN_LIVE", "twitch"),
    ("TWITCH_REPLAY", "twitch"),
];
const ORIGINAL_SOURCES: [&str; 4] = ["ABEMA_LIVE", "ABEMA_REPLAY", "TWITCH_LIVE", "TWITCH_REPLAY"];

/// One source's routes: its default and the feed A and B overrides.
struct SourceSetup {
    default_route: RouteRef,
    feed_a: LegacyRoute,
    feed_b: LegacyRoute,
}

impl SourceSetup {
    fn route(&self, feed: &LegacyRoute) -> LegacyRoute {
        match feed {
            LegacyRoute::SourceDefault => LegacyRoute::Route(self.default_route.clone()),
            other => other.clone(),
        }
    }
}

fn read_source_setup(plain: &[u8]) -> Result<Vec<(&'static str, SourceSetup)>, MigrationError> {
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if version != 1 {
        return Err(MigrationError::UnknownVersion { version });
    }
    let total = input.i32()?;
    if total != ORIGINAL_SOURCES.len() as i32 && total != SOURCES.len() as i32 {
        return Err(MigrationError::Malformed);
    }
    let mut entries: Vec<(&'static str, SourceSetup)> = Vec::new();
    for position in 0..total as usize {
        let path = index("sources", position);
        let source = input.utf()?;
        let source = SOURCES
            .iter()
            .map(|(name, _)| *name)
            .find(|name| *name == source)
            .ok_or(MigrationError::Malformed)?;
        let name = input.utf()?;
        check_text(
            &name,
            crate::limits::MAX_PROVIDER_NAME,
            &field(&path, "name"),
        )?;
        let default_route = concrete(
            read_choice(&mut input, &field(&path, "defaultRoute"))?,
            &field(&path, "defaultRoute"),
        )?;
        let feed_a = read_choice(&mut input, &field(&path, "feedA"))?;
        let feed_b = read_choice(&mut input, &field(&path, "feedB"))?;
        if entries.iter().any(|(existing, _)| *existing == source) {
            return Err(MigrationError::Malformed);
        }
        entries.push((
            source,
            SourceSetup {
                default_route,
                feed_a,
                feed_b,
            },
        ));
    }
    input.finish()?;
    if entries.len() == ORIGINAL_SOURCES.len() {
        if entries
            .iter()
            .all(|(source, _)| ORIGINAL_SOURCES.contains(source))
        {
            // Recognized obsolete metadata, refused rather than migrated.
            return Err(MigrationError::ObsoleteLegacy);
        }
        return Err(MigrationError::Malformed);
    }
    Ok(entries)
}

/// `provider-setup` version 1: an explicit route per service.
fn read_provider_setup(plain: &[u8]) -> Result<Vec<(Service, RouteRef)>, MigrationError> {
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if version != 1 {
        return Err(MigrationError::UnknownVersion { version });
    }
    let total = count(&mut input, 0, 2)?;
    let mut entries: Vec<(Service, RouteRef)> = Vec::new();
    for position in 0..total {
        let path = index("providers", position);
        let service = match input.utf()?.as_str() {
            "ABEMA" => Service::Abema,
            "TWITCH" => Service::Twitch,
            _ => return Err(MigrationError::Malformed),
        };
        let route = concrete(
            read_choice(&mut input, &field(&path, "route"))?,
            &field(&path, "route"),
        )?;
        if entries.iter().any(|(existing, _)| *existing == service) {
            return Err(MigrationError::Malformed);
        }
        entries.push((service, route));
    }
    input.finish()?;
    Ok(entries)
}

/// The default registry derived from Android's legacy per-service
/// (`provider-setup`) and per-stream (`source-setup`) routes, as
/// `defaultProviderInstances(legacyProviderSetups(…) + explicit)` builds it.
/// Empty plaintext stands for an absent record. A four-entry `source-setup`
/// is the obsolete set Android refuses.
pub fn android_legacy_setups(
    provider_setup: &[u8],
    source_setup: &[u8],
) -> Result<ProviderRegistry, MigrationError> {
    let sources = if source_setup.is_empty() {
        SOURCES
            .iter()
            .map(|(name, _)| {
                (
                    *name,
                    SourceSetup {
                        default_route: RouteRef::System,
                        feed_a: LegacyRoute::SourceDefault,
                        feed_b: LegacyRoute::SourceDefault,
                    },
                )
            })
            .collect()
    } else {
        read_source_setup(source_setup)?
    };
    let explicit = if provider_setup.is_empty() {
        Vec::new()
    } else {
        read_provider_setup(provider_setup)?
    };
    let mut instances = Vec::new();
    for (id, service, token, title) in [
        (ABEMA_PROVIDER_ID, Service::Abema, "abema", "ABEMA"),
        (TWITCH_PROVIDER_ID, Service::Twitch, "twitch", "Twitch"),
    ] {
        let (routes, previous_routes) = match explicit.iter().find(|(owner, _)| *owner == service) {
            Some((_, route)) => (vec![route.clone()], Vec::new()),
            None => {
                let settings: Vec<&SourceSetup> = SOURCES
                    .iter()
                    .filter(|(_, owner)| *owner == token)
                    .filter_map(|(name, _)| sources.iter().find(|(source, _)| source == name))
                    .map(|(_, setup)| setup)
                    .collect();
                let mut routes: Vec<LegacyRoute> = Vec::new();
                for setup in &settings {
                    for route in [
                        LegacyRoute::Route(setup.default_route.clone()),
                        setup.route(&setup.feed_a),
                        setup.route(&setup.feed_b),
                    ] {
                        if !routes.iter().any(|existing| existing.key() == route.key()) {
                            routes.push(route);
                        }
                    }
                }
                let overrides = settings.iter().any(|setup| {
                    setup.feed_a != LegacyRoute::SourceDefault
                        || setup.feed_b != LegacyRoute::SourceDefault
                });
                let routes: Vec<RouteRef> = routes
                    .into_iter()
                    .map(|route| concrete(route, "routes"))
                    .collect::<Result<_, _>>()?;
                // A single unambiguous route stays primary; otherwise the
                // choice is required and the old routes are history.
                let pool = if routes.len() == 1 && !overrides {
                    routes.clone()
                } else {
                    Vec::new()
                };
                (pool, routes)
            }
        };
        instances.push(ProviderInstance {
            id: id.to_owned(),
            service,
            default_name: title.to_owned(),
            custom_name: None,
            routes,
            previous_routes,
            extra: Vec::new(),
        });
    }
    finish_registry(instances)
}

/// MD5, for Java's name-based (version 3) UUIDs of legacy stream IDs.
fn md5(message: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];
    let mut state: [u32; 4] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    let mut data = message.to_vec();
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&((message.len() as u64).wrapping_mul(8)).to_le_bytes());
    for chunk in data.chunks(64) {
        let words: Vec<u32> = chunk
            .chunks(4)
            .map(|word| u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
            .collect();
        let [mut a, mut b, mut c, mut d] = state;
        for i in 0..64 {
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let rotated = a
                .wrapping_add(f)
                .wrapping_add(K[i])
                .wrapping_add(words[g])
                .rotate_left(S[i]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(rotated);
        }
        state = [
            state[0].wrapping_add(a),
            state[1].wrapping_add(b),
            state[2].wrapping_add(c),
            state[3].wrapping_add(d),
        ];
    }
    let mut out = [0u8; 16];
    for (position, word) in state.iter().enumerate() {
        out[position * 4..position * 4 + 4].copy_from_slice(&word.to_le_bytes());
    }
    out
}

/// Java's `UUID.nameUUIDFromBytes`.
fn name_uuid(name: &[u8]) -> String {
    let mut bytes = md5(name);
    bytes[6] = (bytes[6] & 0x0f) | 0x30;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = crate::encoding::hex(&bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Android's `configuredLegacyId(instance, source)`.
pub fn configured_legacy_id(instance: &str, source: &str) -> String {
    name_uuid(format!("tachiai:configured:v1:{instance}:{source}").as_bytes())
}

/// Saved built-in Twitch live entries name a login, not a broadcaster, so
/// Android drops them on read (`legacyTwitchLiveSource`).
fn legacy_twitch_live(instance: &str, provider: &Service, stream: &ConfiguredStream) -> bool {
    *provider == Service::Twitch
        && [
            ("TWITCH_LIVE", "izgonnabemei"),
            ("TWITCH_CHILLHOP_LIVE", "chillhopradio"),
            ("TWITCH_VIRTUAL_JAPAN_LIVE", "virtualjapan"),
        ]
        .iter()
        .any(|(source, login)| {
            stream.id == configured_legacy_id(instance, source)
                && stream.resource == Resource::new("channel", login, Intent::Channel)
        })
}

fn legacy_intent(name: &str) -> Result<Intent, MigrationError> {
    Ok(match name {
        "CHANNEL" => Intent::Channel,
        "BROADCAST" => Intent::Broadcast,
        "VIDEO" => Intent::Video,
        "COLLECTION" => Intent::Collection,
        _ => return Err(MigrationError::Malformed),
    })
}

fn legacy_number(input: &mut JavaReader<'_>) -> Result<Option<i64>, MigrationError> {
    let value = input.i32()?;
    Ok((value != -1).then_some(i64::from(value)))
}

fn legacy_video(
    input: &mut JavaReader<'_>,
    path: &str,
) -> Result<Option<VideoRequest>, MigrationError> {
    if !input.bool()? {
        return Ok(None);
    }
    let codec = match input.utf()?.as_str() {
        "AVC" => VideoCodec::Avc,
        "HEVC" => VideoCodec::Hevc,
        "AV1" => VideoCodec::Av1,
        "VP8" => VideoCodec::Vp8,
        "VP9" => VideoCodec::Vp9,
        "AAC" | "OPUS" | "VORBIS" | "AC3" | "EAC3" | "MP3" | "OTHER" => {
            return Err(invalid(field(path, "codec"), Reason::Pattern));
        }
        _ => return Err(MigrationError::Malformed),
    };
    let bitrate_bps = legacy_number(input)?;
    let width =
        legacy_number(input)?.ok_or_else(|| invalid(field(path, "width"), Reason::Missing))?;
    let height =
        legacy_number(input)?.ok_or_else(|| invalid(field(path, "height"), Reason::Missing))?;
    Ok(Some(VideoRequest {
        codec,
        bitrate_bps,
        width,
        height,
    }))
}

fn legacy_audio(
    input: &mut JavaReader<'_>,
    path: &str,
) -> Result<Option<AudioRequest>, MigrationError> {
    if !input.bool()? {
        return Ok(None);
    }
    let codec = match input.utf()?.as_str() {
        "AAC" => AudioCodec::Aac,
        "OPUS" => AudioCodec::Opus,
        "VORBIS" => AudioCodec::Vorbis,
        "AC3" => AudioCodec::Ac3,
        "EAC3" => AudioCodec::Eac3,
        "MP3" => AudioCodec::Mp3,
        "AVC" | "HEVC" | "AV1" | "VP8" | "VP9" | "OTHER" => {
            return Err(invalid(field(path, "codec"), Reason::Pattern));
        }
        _ => return Err(MigrationError::Malformed),
    };
    let bitrate_bps = legacy_number(input)?;
    let channel_count = legacy_number(input)?
        .ok_or_else(|| invalid(field(path, "channelCount"), Reason::Missing))?;
    let sample_rate_hz = legacy_number(input)?
        .ok_or_else(|| invalid(field(path, "sampleRateHz"), Reason::Missing))?;
    Ok(Some(AudioRequest {
        codec,
        bitrate_bps,
        channel_count,
        sample_rate_hz,
    }))
}

/// `configured-provider-instance-<instance>` versions 1–2
/// (`ConfiguredSourceStore`), for the instance of `provider`. Legacy
/// built-in Twitch live entries are dropped, as Android's read drops them; a
/// quality bitrate of -1 is none.
pub fn android_stream_list(
    plain: &[u8],
    instance: &str,
    provider: &Service,
) -> Result<StreamList, MigrationError> {
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if !(1..=2).contains(&version) {
        return Err(MigrationError::UnknownVersion { version });
    }
    if input.utf()? != instance {
        return Err(invalid("instance", Reason::NotFound));
    }
    if input.utf()? != provider.token() {
        return Err(invalid("provider", Reason::ServiceMismatch));
    }
    let total = count(&mut input, 0, MAX_STREAMS_PER_PROVIDER)?;
    let mut streams = Vec::with_capacity(total);
    for position in 0..total {
        let path = index("streams", position);
        let id = input.utf()?;
        let kind = input.utf()?;
        let identity = input.utf()?;
        let intent = legacy_intent(&input.utf()?)?;
        let title = input.utf()?;
        let availability = match input.utf()?.as_str() {
            "UNKNOWN" => Availability::Unknown,
            "UPCOMING" => Availability::Upcoming,
            "LIVE" => Availability::Live,
            "OFFLINE" => Availability::Offline,
            "AVAILABLE" => Availability::Available,
            "EXPIRED" => Availability::Expired,
            "UNAVAILABLE" => Availability::Unavailable,
            _ => return Err(MigrationError::Malformed),
        };
        let scheduled_start_ms = if input.bool()? {
            Some(input.i64()?)
        } else {
            None
        };
        let length = |input: &mut JavaReader<'_>| -> Result<Option<i64>, MigrationError> {
            Ok(if version >= 2 && input.bool()? {
                Some(i64::from(input.i32()?))
            } else {
                None
            })
        };
        let duration_seconds = length(&mut input)?;
        let replay_length_seconds = length(&mut input)?;
        let quality_path = field(&path, "quality");
        let video = legacy_video(&mut input, &field(&quality_path, "video"))?;
        let audio = legacy_audio(&mut input, &field(&quality_path, "audio"))?;
        streams.push(ConfiguredStream {
            id,
            resource: Resource::new(&kind, &identity, intent),
            title,
            availability,
            scheduled_start_ms,
            duration_seconds,
            replay_length_seconds,
            quality: QualityPreference { video, audio },
            extra: Vec::new(),
        });
    }
    input.finish()?;
    let mut list = StreamList {
        instance: instance.to_owned(),
        provider: provider.clone(),
        streams,
        schema_minor: 0,
        extra: Vec::new(),
    };
    list.check("")?;
    list.streams
        .retain(|stream| !legacy_twitch_live(instance, provider, stream));
    Ok(list)
}

/// `viewer-selection` (magic `TVSL`) versions 1–2. An episode string that
/// no longer decodes is dropped and its slot kept.
pub fn android_viewer_selection(plain: &[u8]) -> Result<ViewerSelection, MigrationError> {
    if plain.len() < 10 {
        return Err(MigrationError::Truncated);
    }
    let mut input = JavaReader::new(plain);
    if input.i32()? != 0x5456_534c {
        return Err(MigrationError::Malformed);
    }
    let version = input.i32()?;
    if !(1..=2).contains(&version) {
        return Err(MigrationError::UnknownVersion { version });
    }
    let slot = |input: &mut JavaReader<'_>,
                name: &str|
     -> Result<Option<FeedChoice>, MigrationError> {
        match input.u8()? {
            0 => Ok(None),
            1 => {
                let mut id = |part: &str| -> Result<String, MigrationError> {
                    let bytes = input.take(36)?;
                    let text = std::str::from_utf8(bytes).map_err(|_| MigrationError::Encoding)?;
                    if !is_uuid(text) {
                        return Err(invalid(field(name, part), Reason::Pattern));
                    }
                    Ok(text.to_owned())
                };
                let stream = id("stream")?;
                let instance = id("instance")?;
                let episode = if version == 1 {
                    None
                } else {
                    match input.u8()? {
                        0 => None,
                        1 => decode_android_episode(&input.utf()?),
                        _ => return Err(MigrationError::Encoding),
                    }
                };
                Ok(Some(FeedChoice {
                    stream,
                    instance,
                    episode,
                }))
            }
            _ => Err(MigrationError::Encoding),
        }
    };
    let a = slot(&mut input, "a")?;
    let b = slot(&mut input, "b")?;
    input.finish()?;
    let selection = ViewerSelection {
        a,
        b,
        schema_minor: 0,
        extra: Vec::new(),
    };
    selection.check("")?;
    Ok(selection)
}

/// `provider-text-translation` versions 1–3. The former global switch of
/// versions 1 and 2 is discarded, as Android discards it.
pub fn android_text_settings(plain: &[u8]) -> Result<ProviderTextSettings, MigrationError> {
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if !(1..=3).contains(&version) {
        return Err(MigrationError::UnknownVersion { version });
    }
    if version != 3 {
        input.bool()?;
    }
    let total = count(&mut input, 0, MAX_TEXT_SETTINGS_ENTRIES)?;
    let mut languages: Vec<LanguageChoice> = Vec::with_capacity(total);
    for position in 0..total {
        let instance = input.utf()?;
        let tag = input.utf()?;
        if languages.iter().any(|choice| choice.instance == instance) {
            return Err(invalid(
                field(&index("languages", position), "instance"),
                Reason::Duplicate,
            ));
        }
        // Android stores only `auto` and the offered languages.
        let language = SourceLanguage::from_tag(&tag)
            .filter(|language| !matches!(language, SourceLanguage::Unsupported { .. }))
            .ok_or_else(|| {
                invalid(
                    field(&index("languages", position), "language"),
                    Reason::Pattern,
                )
            })?;
        languages.push(LanguageChoice { instance, language });
    }
    let instances =
        |input: &mut JavaReader<'_>, name: &str| -> Result<Vec<String>, MigrationError> {
            let total = count(input, 0, MAX_TEXT_SETTINGS_ENTRIES)?;
            let mut ids: Vec<String> = Vec::with_capacity(total);
            for position in 0..total {
                let id = input.utf()?;
                if ids.contains(&id) {
                    return Err(invalid(index(name, position), Reason::Duplicate));
                }
                ids.push(id);
            }
            Ok(ids)
        };
    let frame_text = if version == 1 {
        Vec::new()
    } else {
        instances(&mut input, "frameText")?
    };
    let provider_text = if version == 3 {
        instances(&mut input, "providerText")?
    } else {
        Vec::new()
    };
    input.finish()?;
    let settings = ProviderTextSettings {
        languages,
        frame_text,
        provider_text,
        schema_minor: 0,
        extra: Vec::new(),
    };
    settings.check("")?;
    Ok(settings.normalized())
}

/// Migrates Android's `provider-instances` record (versions 1–3).
#[export]
pub fn migrate_from_android_provider_instances(
    plain: Vec<u8>,
) -> Result<ProviderRegistry, MigrationError> {
    android_provider_instances(&plain)
}

/// Builds the registry from Android's legacy `provider-setup` and
/// `source-setup` records when no registry is stored. Pass empty bytes for
/// an absent record.
#[export]
pub fn migrate_from_android_legacy_setups(
    provider_setup: Vec<u8>,
    source_setup: Vec<u8>,
) -> Result<ProviderRegistry, MigrationError> {
    android_legacy_setups(&provider_setup, &source_setup)
}

/// Migrates Android's `configured-provider-instance-<instance>` record.
#[export]
pub fn migrate_from_android_stream_list(
    plain: Vec<u8>,
    instance: String,
    provider: Service,
) -> Result<StreamList, MigrationError> {
    android_stream_list(&plain, &instance, &provider)
}

/// Migrates Android's `viewer-selection` record.
#[export]
pub fn migrate_from_android_viewer_selection(
    plain: Vec<u8>,
) -> Result<ViewerSelection, MigrationError> {
    android_viewer_selection(&plain)
}

/// Migrates Android's `provider-text-translation` record.
#[export]
pub fn migrate_from_android_text_settings(
    plain: Vec<u8>,
) -> Result<ProviderTextSettings, MigrationError> {
    android_text_settings(&plain)
}

/// Android's legacy configured-stream ID for a former built-in source
/// (`UUID.nameUUIDFromBytes("tachiai:configured:v1:<instance>:<SOURCE>")`).
#[export]
pub fn android_configured_legacy_id(instance: String, source: String) -> String {
    configured_legacy_id(&instance, &source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn md5_and_name_uuids() {
        assert_eq!(
            crate::encoding::hex(&md5(b"")),
            "d41d8cd98f00b204e9800998ecf8427e"
        );
        assert_eq!(
            crate::encoding::hex(&md5(b"The quick brown fox jumps over the lazy dog")),
            "9e107d9d372bb6826bd81d3542a419d6"
        );
        // The web's seeds are Android's legacy IDs for the default instances.
        assert_eq!(
            configured_legacy_id(ABEMA_PROVIDER_ID, "ABEMA_LIVE"),
            "75bd57ba-c5fc-3463-bd77-095104506aa6"
        );
        assert_eq!(
            configured_legacy_id(TWITCH_PROVIDER_ID, "TWITCH_REPLAY"),
            "a26c30c2-1f45-34c1-a8f2-e5c6b1da6a09"
        );
    }
}
