//! The former built-in configured streams' identities, and which saved ones
//! a setup read drops (Android's `configuredLegacyId` and
//! `legacyTwitchLiveSource`).

use md5::{Digest, Md5};

use crate::{CatalogResourceKey, export};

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
