//! Twitch's answers, the catalog's Helix requests, the Following
//! listing's plan, Continue watching, seek previews and media playback rules.

use crate::export;

mod catalog;
mod continue_watching;
mod following;
mod headers;
mod helix;
mod listing;
mod media;
mod oauth;
mod playback;
mod preparation;
mod seek_previews;
mod titles;

pub use catalog::*;
pub use continue_watching::*;
pub use following::*;
pub use headers::*;
pub use helix::*;
pub use listing::*;
pub use media::*;
pub use oauth::*;
pub use playback::*;
pub use preparation::*;
pub use seek_previews::*;
pub use titles::*;

/// Whether `value` is a Twitch login: 1 to 64 ASCII lowercase letters, digits
/// or underscores. The one rule for every Twitch login the core and the model
/// read.
pub fn twitch_login_valid(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

/// Whether `value` is a Twitch numeric ID (a user, broadcaster or video):
/// 1 to 32 digits without a leading zero. The one rule for every Twitch ID
/// the core and the model read.
pub fn twitch_id_valid(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=32).contains(&bytes.len())
        && (b'1'..=b'9').contains(&bytes[0])
        && bytes.iter().all(u8::is_ascii_digit)
}

/// Whether `value` is a public Twitch login, for hosts: the core's one login
/// rule ([`twitch_login_valid`]).
#[export]
pub fn twitch_public_login_valid(value: String) -> bool {
    twitch_login_valid(&value)
}

/// Whether `value` is a public Twitch numeric ID (a user, broadcaster or
/// video), for hosts: the core's one ID rule ([`twitch_id_valid`]).
#[export]
pub fn twitch_public_id_valid(value: String) -> bool {
    twitch_id_valid(&value)
}
