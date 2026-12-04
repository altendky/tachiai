//! Twitch public input (`A/provider/twitch/catalog/TwitchCatalogPublicInput.kt`).
//!
//! Results are aliases: a login or broadcaster ID becomes a resource only
//! after a Helix lookup; a video ID becomes `video`/`<id>`/`video`.

use super::{LinkError, https_parts, prepare};
use crate::export;

const RESERVED_ROUTES: &[&str] = &[
    "directory",
    "videos",
    "settings",
    "downloads",
    "login",
    "signup",
    "subscriptions",
    "inventory",
    "wallet",
    "search",
    "p",
    "jobs",
    "turbo",
    "prime",
    "friends",
    "messages",
    "moderator",
    "broadcast",
    "creatorcamp",
];

/// A recognized Twitch input.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TwitchInput {
    /// A numeric user ID, `[1-9][0-9]{0,31}`.
    BroadcasterId { id: String },
    /// A login, `[a-z0-9_]{1,64}`, to look up.
    Login { login: String },
    /// A video ID from `/videos/<id>`.
    VideoId { id: String },
}

/// `[1-9][0-9]{0,31}`.
pub fn valid_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=32).contains(&bytes.len())
        && (b'1'..=b'9').contains(&bytes[0])
        && bytes.iter().all(u8::is_ascii_digit)
}

/// `[a-z0-9_]{1,64}`.
pub fn valid_login(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

/// `/<pattern>` or `/<pattern>/`: the segment.
fn single_segment<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = path.strip_prefix(prefix)?;
    Some(rest.strip_suffix('/').unwrap_or(rest))
}

pub fn parse(input: &str) -> Result<TwitchInput, LinkError> {
    let value = prepare(input)?;
    if valid_id(value) {
        return Ok(TwitchInput::BroadcasterId {
            id: value.to_owned(),
        });
    }
    // Any other all-digit input is not a login. (Android counts Unicode
    // digits too; those never form a login or a URI, so the result agrees.)
    if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(LinkError::InvalidInput);
    }
    let login = value.to_lowercase();
    if valid_login(&login) {
        return Ok(TwitchInput::Login { login });
    }
    let (host, path) = https_parts(value).ok_or(LinkError::InvalidInput)?;
    if !(host.eq_ignore_ascii_case("twitch.tv") || host.eq_ignore_ascii_case("www.twitch.tv")) {
        return Err(LinkError::InvalidInput);
    }
    // The raw path must equal the decoded path: no percent-encoding.
    if path.contains('%') {
        return Err(LinkError::InvalidInput);
    }
    if let Some(id) = single_segment(path, "/videos/").filter(|id| valid_id(id)) {
        return Ok(TwitchInput::VideoId { id: id.to_owned() });
    }
    let channel = single_segment(path, "/")
        .filter(|channel| {
            (1..=64).contains(&channel.len())
                && channel
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        })
        .ok_or(LinkError::InvalidInput)?
        .to_ascii_lowercase();
    if RESERVED_ROUTES.contains(&channel.as_str()) {
        return Err(LinkError::InvalidInput);
    }
    Ok(TwitchInput::Login { login: channel })
}

/// Recognizes a Twitch broadcaster ID, login, channel link or video link.
/// Reserved route names are refused only in links, not as bare logins.
#[export]
pub fn parse_twitch_input(input: String) -> Result<TwitchInput, LinkError> {
    parse(&input)
}
