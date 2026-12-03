//! ABEMA public links (`A/provider/abema/AbemaPublicResourceParser.kt`).

use super::{LinkError, PublicLinkEntry, https_parts, prepare};
use crate::export;
use crate::resource::{Intent, Resource};

/// `[A-Za-z0-9][A-Za-z0-9_-]*` of 1..=`max` characters.
fn identifier(value: &str, max: usize) -> bool {
    let bytes = value.as_bytes();
    (1..=max).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

/// Tachiai's title for a resource this parser makes, before metadata.
pub fn title_of(resource: &Resource) -> Option<String> {
    let label = match (resource.kind.as_str(), &resource.intent) {
        ("channel", Intent::Channel) => "ABEMA channel",
        ("slot", Intent::Broadcast) => "ABEMA broadcast",
        ("episode", Intent::Video) => "ABEMA episode",
        ("series", Intent::Collection) => "ABEMA series",
        _ => return None,
    };
    Some(format!("{label} · {}", resource.identity))
}

/// Recognizes an ABEMA channel, broadcast slot, episode or series link.
pub fn parse(input: &str) -> Result<PublicLinkEntry, LinkError> {
    let value = prepare(input)?;
    let (host, path) = https_parts(value).ok_or(LinkError::InvalidInput)?;
    if !host.eq_ignore_ascii_case("abema.tv") || path.contains('%') {
        return Err(LinkError::InvalidInput);
    }
    let parts: Vec<&str> = path.split('/').collect();
    if parts.first() != Some(&"") {
        return Err(LinkError::InvalidInput);
    }
    let resource = match parts.as_slice() {
        ["", "channels", channel] if identifier(channel, 64) => {
            Resource::new("channel", channel, Intent::Channel)
        }
        ["", "channels", channel, "slots", slot]
            if identifier(channel, 64) && identifier(slot, 64) =>
        {
            Resource::new("slot", &format!("{channel}/{slot}"), Intent::Broadcast)
        }
        ["", "video", "episode", id] if identifier(id, 128) => {
            Resource::new("episode", id, Intent::Video)
        }
        ["", "video", "title", id] if identifier(id, 128) => {
            Resource::new("series", id, Intent::Collection)
        }
        _ => return Err(LinkError::InvalidInput),
    };
    let title = title_of(&resource).expect("every parsed form has a title");
    Ok(PublicLinkEntry { resource, title })
}

/// Recognizes an ABEMA public link: `/channels/<c>`, `/channels/<c>/slots/<s>`,
/// `/video/episode/<id>` or `/video/title/<id>` on `https://abema.tv`.
#[export]
pub fn parse_abema_link(input: String) -> Result<PublicLinkEntry, LinkError> {
    parse(&input)
}

/// Tachiai's own title for an ABEMA resource a link makes (never translated),
/// or `None` for other resources.
#[export]
pub fn abema_link_title(resource: Resource) -> Option<String> {
    title_of(&resource)
}
