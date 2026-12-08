//! Twitch's answers, the catalog's Helix requests, the Following
//! listing's plan, Continue watching and seek previews.

mod catalog;
mod continue_watching;
mod following;
mod helix;
mod oauth;
mod playback;
mod seek_previews;

pub use catalog::*;
pub use continue_watching::*;
pub use following::*;
pub use helix::*;
pub use oauth::*;
pub use playback::*;
pub use seek_previews::*;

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
