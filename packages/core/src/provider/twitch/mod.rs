//! Twitch's answers, the catalog's Helix requests, the Following
//! listing's plan and Continue watching.

mod catalog;
mod continue_watching;
mod following;
mod helix;
mod oauth;
mod playback;

pub use catalog::*;
pub use continue_watching::*;
pub use following::*;
pub use helix::*;
pub use oauth::*;
pub use playback::*;

/// Whether `value` is a Twitch login: 1 to 64 ASCII lowercase letters, digits
/// or underscores. The one rule for every Twitch login the core and the model
/// read.
pub fn twitch_login_valid(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}
