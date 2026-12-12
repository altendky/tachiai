//! The former built-in configured streams' identities, and which saved ones
//! a setup read drops (Android's `configuredLegacyId` and
//! `legacyTwitchLiveSource`).

use md5::{Digest, Md5};

use crate::{CatalogResourceKey, PickerChoice, export};

/// The built-in Twitch live entries (Android's `PrototypeSource` names) and
/// the login each named.
const TWITCH_LIVE: [(&str, &str); 3] = [
    ("TWITCH_LIVE", "izgonnabemei"),
    ("TWITCH_CHILLHOP_LIVE", "chillhopradio"),
    ("TWITCH_VIRTUAL_JAPAN_LIVE", "virtualjapan"),
];

/// A built-in source's configured stream id under an instance: Java's
/// `UUID.nameUUIDFromBytes` (MD5, version 3, IETF variant) of
/// `tachiai:configured:v1:<instance_id>:<source>` in US-ASCII, where each
/// other character is `?` as Java encodes it.
#[export]
pub fn configured_legacy_id(instance_id: String, source: String) -> String {
    let name: Vec<u8> = format!("tachiai:configured:v1:{instance_id}:{source}")
        .chars()
        .map(|character| {
            u8::try_from(character)
                .ok()
                .filter(u8::is_ascii)
                .unwrap_or(b'?')
        })
        .collect();
    let mut bytes: [u8; 16] = Md5::digest(&name).into();
    bytes[6] = (bytes[6] & 0x0f) | 0x30;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Whether a saved stream is a former built-in Twitch live entry: its id is
/// that entry's under its own instance and it names that login channel.
/// Such entries cannot play (configured playback needs a broadcaster id), so
/// reading a setup drops them and saves that once; the picker's `SetupRead`
/// then empties a feed that chose one.
#[export]
pub fn picker_legacy_twitch_live(
    instance: String,
    stream: String,
    resource: CatalogResourceKey,
) -> bool {
    resource.provider == "twitch"
        && resource.kind == "channel"
        && resource.intent == "CHANNEL"
        && TWITCH_LIVE.iter().any(|(source, login)| {
            resource.identity == *login
                && stream == configured_legacy_id(instance.clone(), (*source).to_owned())
        })
}

/// Android's built-in sources (`PrototypeSource` names), which a former
/// saved feed choice names.
const BUILT_IN_SOURCES: [&str; 6] = [
    "ABEMA_LIVE",
    "ABEMA_REPLAY",
    "TWITCH_LIVE",
    "TWITCH_CHILLHOP_LIVE",
    "TWITCH_VIRTUAL_JAPAN_LIVE",
    "TWITCH_REPLAY",
];

/// A former feed choice: a built-in source and its provider instance.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerLegacyChoice {
    pub source: String,
    pub instance: String,
}

/// Whether `value` is a canonical (lowercase, hyphenated) UUID, as Java's
/// `UUID.fromString(value).toString() == value` (Android's
/// `validProviderInstanceId`).
fn canonical_uuid(value: &str) -> bool {
    value.len() == 36
        && value.char_indices().all(|(index, character)| match index {
            8 | 13 | 18 | 23 => character == '-',
            _ => matches!(character, '0'..='9' | 'a'..='f'),
        })
}

/// A feed choice as Android saves it in the picker's saved state and its
/// recovery checkpoint: `v2|<stream>|<instance>` (Android's
/// `encodeConfiguredFeedChoice`).
#[export]
pub fn picker_choice_encode(choice: PickerChoice) -> String {
    format!("v2|{}|{}", choice.stream, choice.instance)
}

/// Android's saved feed choice, or `None`: `v2|<stream>|<instance>`, or a
/// former built-in source's `<SOURCE>|<instance>`, which chooses that
/// source's stream under the instance ([`configured_legacy_id`]). Both ids
/// are canonical UUIDs (Android's `decodeConfiguredFeedChoice`).
#[export]
pub fn picker_choice_decode(encoded: String) -> Option<PickerChoice> {
    let Some(rest) = encoded.strip_prefix("v2|") else {
        let legacy = picker_legacy_choice_decode(encoded)?;
        return Some(PickerChoice {
            stream: configured_legacy_id(legacy.instance.clone(), legacy.source),
            instance: legacy.instance,
        });
    };
    let parts: Vec<&str> = rest.split('|').collect();
    match parts.as_slice() {
        [stream, instance] if canonical_uuid(stream) && canonical_uuid(instance) => {
            Some(PickerChoice {
                stream: (*stream).to_owned(),
                instance: (*instance).to_owned(),
            })
        }
        _ => None,
    }
}

/// A former feed choice as Android saved it: `<SOURCE>|<instance>`
/// (Android's `encodePrototypeFeedChoice`).
#[export]
pub fn picker_legacy_choice_encode(choice: PickerLegacyChoice) -> String {
    format!("{}|{}", choice.source, choice.instance)
}

/// A former feed choice Android saved, or `None`: a built-in source name and
/// a canonical instance UUID (Android's `decodePrototypeFeedChoice`).
#[export]
pub fn picker_legacy_choice_decode(encoded: String) -> Option<PickerLegacyChoice> {
    let parts: Vec<&str> = encoded.split('|').collect();
    match parts.as_slice() {
        [source, instance] if BUILT_IN_SOURCES.contains(source) && canonical_uuid(instance) => {
            Some(PickerLegacyChoice {
                source: (*source).to_owned(),
                instance: (*instance).to_owned(),
            })
        }
        _ => None,
    }
}

/// The former built-in streams' resources and titles (Android's
/// `PrototypeSource` and `prototypeCatalogResource`): provider, kind,
/// identity, intent, service title and the stream's title after it.
const BUILT_IN_TITLES: [(&str, &str, &str, &str, &str, &str); 6] = [
    (
        "abema",
        "channel",
        "abema-news",
        "CHANNEL",
        "ABEMA",
        "News · Live",
    ),
    (
        "abema",
        "episode",
        "394-72_s10_p8529",
        "VIDEO",
        "ABEMA",
        "Sumo · Replay",
    ),
    (
        "twitch",
        "channel",
        "izgonnabemei",
        "CHANNEL",
        "Twitch",
        "Izgonnabemei · Live",
    ),
    (
        "twitch",
        "channel",
        "chillhopradio",
        "CHANNEL",
        "Twitch",
        "Chillhop Radio · Live",
    ),
    (
        "twitch",
        "channel",
        "virtualjapan",
        "CHANNEL",
        "Twitch",
        "Virtual Japan · Live",
    ),
    (
        "twitch",
        "video",
        "2080217716",
        "VIDEO",
        "Twitch",
        "Rocket League · Replay",
    ),
];

/// A former built-in stream's full title ("ABEMA · News · Live") and short
/// title ("News · Live"), when `resource` is one.
fn built_in_titles(resource: &CatalogResourceKey) -> Option<(String, &'static str)> {
    BUILT_IN_TITLES
        .iter()
        .find(|(provider, kind, identity, intent, _, _)| {
            resource.provider == *provider
                && resource.kind == *kind
                && resource.identity == *identity
                && resource.intent == *intent
        })
        .map(|(.., service, short)| (format!("{service} · {short}"), *short))
}

/// A configured stream's shown title: a former built-in stream that still
/// has its built-in title shows its short title, without the service
/// (Android's `configuredSourceDisplayTitle`, #1496); any other keeps its own.
#[export]
pub fn configured_stream_display_title(resource: CatalogResourceKey, title: String) -> String {
    match built_in_titles(&resource) {
        Some((full, short)) if title == full => short.to_owned(),
        _ => title,
    }
}

/// Whether a catalog title is Tachiai's own, so it is never translated
/// (Android's `tachiaiCatalogTitle`, #1496): an ABEMA link's placeholder
/// (`link_title`, the model's `abema_link_title` for this resource),
/// Twitch's titles for an unavailable item or an unchecked video, or a
/// former built-in stream's full or short title.
#[export]
pub fn catalog_title_is_tachiai(
    resource: CatalogResourceKey,
    title: String,
    link_title: Option<String>,
) -> bool {
    let own = match resource.provider.as_str() {
        "abema" => link_title.as_deref() == Some(title.as_str()),
        "twitch" => {
            title
                == crate::twitch_unavailable_title(
                    resource.kind == "video",
                    resource.identity.clone(),
                )
                || title == crate::twitch_unchecked_video_title(resource.identity.clone())
        }
        _ => false,
    };
    own || built_in_titles(&resource).is_some_and(|(full, short)| title == full || title == short)
}
