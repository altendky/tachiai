//! Canonical identifiers.

use crate::export;

/// The reserved ABEMA provider instance ID.
pub const ABEMA_PROVIDER_ID: &str = "00000000-0000-0000-0000-000000000001";
/// The reserved Twitch provider instance ID.
pub const TWITCH_PROVIDER_ID: &str = "00000000-0000-0000-0000-000000000002";

/// Canonical lowercase UUID text (`8-4-4-4-12` hex), any version nibble.
pub fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(byte),
        })
}

/// Whether `value` is a canonical lowercase UUID.
#[export]
pub fn is_canonical_uuid(value: String) -> bool {
    is_uuid(&value)
}

/// A lowercase token, `[a-z][a-z0-9-]{0,31}`, as enum values are spelled.
pub fn is_token(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=32).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}
