//! What may be named of an HLS playlist that does not play (#1710): the tags
//! the app's gateway leaves out or refuses ([`super::live_gateway_playlist`]),
//! and the servers its keys come from. The user allowed both for the log of
//! the iPhone's Debug build, with ABEMA's playlists, and nowhere else.
//!
//! A playlist is the provider's text, with tokens in it. So a name is only
//! given when it has the shape of one: never a value, an address or a part of
//! one, and never an IP address or a name long enough to be a token.

use super::hls_admission::{encrypting_line, hls_lines};
use super::hls_gateway::{HlsKeys, HlsLine, attributes, hls_line, unquoted};
use crate::export;

/// Written for a tag whose name does not look like one.
const OTHER: &str = "OTHER";
const MAX_TAGS: usize = 24;
const MAX_HOSTS: usize = 4;

const KEY: &str = "#EXT-X-KEY";
const SESSION_KEY: &str = "#EXT-X-SESSION-KEY";

/// The names of a playlist's tags that the player is not given, each once and
/// in order, without `#` or a value (`EXT-X-BYTERANGE`).
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct HlsUnusedTags {
    /// The player does without them.
    pub left_out: Vec<String>,
    /// Each ends the feed, at least as the playlist wrote it.
    pub refused: Vec<String>,
}

/// The tags of a provider's playlist that a gateway with `keys` leaves out or
/// refuses. A comment is no tag, and text that is no playlist has none.
#[export]
pub fn hls_unused_tags(text: String, keys: HlsKeys) -> HlsUnusedTags {
    let mut unused = HlsUnusedTags::default();
    if !text.starts_with("#EXTM3U") {
        return unused;
    }
    for line in hls_lines(&text) {
        if !line.starts_with("#EXT") {
            continue;
        }
        let tag = line.split_once(':').map_or(line, |(tag, _)| tag);
        let names = if refused(line, tag, keys) {
            &mut unused.refused
        } else if tag == SESSION_KEY || hls_line(line) == Some(HlsLine::LeftOut) {
            &mut unused.left_out
        } else {
            continue;
        };
        let name = tag_name(tag);
        if names.len() < MAX_TAGS && !names.contains(&name) {
            names.push(name);
        }
    }
    unused
}

fn refused(line: &str, tag: &str, keys: HlsKeys) -> bool {
    if keys == HlsKeys::Refused && encrypting_line(line) {
        return true;
    }
    if tag == SESSION_KEY {
        return hls_line(&line.replacen(SESSION_KEY, KEY, 1)).is_none();
    }
    hls_line(line).is_none()
}

fn tag_name(tag: &str) -> String {
    let name = tag.strip_prefix('#').unwrap_or(tag);
    let plain = name.len() <= 40
        && name.bytes().filter(u8::is_ascii_digit).count() <= 3
        && name.split('-').all(|word| {
            (1..=16).contains(&word.len())
                && word
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
        });
    if plain { name } else { OTHER }.to_owned()
}

/// The servers a playlist's keys come from, also keys the app refuses.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct HlsKeyHosts {
    /// Bare host names, each once and in order.
    pub hosts: Vec<String>,
    /// A key has no server that may be named: its address is not a web
    /// address, names an IP address or a user, or cannot be read.
    pub unnamed: bool,
}

/// The servers of the keys in the playlist at `address`, where a relative key
/// address leads too.
#[export]
pub fn hls_key_hosts(text: String, address: String) -> HlsKeyHosts {
    let mut found = HlsKeyHosts::default();
    if !text.starts_with("#EXTM3U") {
        return found;
    }
    for line in hls_lines(&text) {
        let Some((KEY | SESSION_KEY, list)) = line.split_once(':') else {
            continue;
        };
        let list = attributes(list).unwrap_or_default();
        let value = |name| {
            list.iter()
                .find(|(known, _)| *known == name)
                .map(|(_, value)| *value)
        };
        if value("METHOD") == Some("NONE") {
            continue;
        }
        match value("URI")
            .and_then(unquoted)
            .and_then(|uri| key_host(uri, &address))
        {
            Some(host) if found.hosts.iter().any(|known| known == host) => {}
            Some(host) if found.hosts.len() < MAX_HOSTS => found.hosts.push(host.to_owned()),
            Some(_) => {}
            None => found.unnamed = true,
        }
    }
    found
}

fn key_host<'a>(uri: &'a str, playlist: &'a str) -> Option<&'a str> {
    if let Some(rest) = web_address(uri).or_else(|| uri.strip_prefix("//")) {
        return bare_host(rest);
    }
    // What another scheme names is not a server: ABEMA's own has held a ticket
    // there, and a `data:` address is the key itself.
    let path = uri.split(['/', '?', '#']).next().unwrap_or_default();
    if uri.is_empty() || path.contains(':') || uri.contains('\\') {
        return None;
    }
    bare_host(web_address(playlist)?)
}

fn web_address(address: &str) -> Option<&str> {
    address
        .strip_prefix("https://")
        .or_else(|| address.strip_prefix("http://"))
}

/// The host that what follows an address's `//` begins with, if it is a plain
/// DNS name.
fn bare_host(rest: &str) -> Option<&str> {
    let authority = rest.split(['/', '?', '#']).next()?;
    // Also refuses who has a user name before the host, or a backslash.
    let host = match authority.split_once(':') {
        Some((host, port)) => port.parse::<u16>().is_ok().then_some(host)?,
        None => authority,
    };
    let labels: Vec<&str> = host.split('.').collect();
    let label = |label: &&str| {
        (1..=24).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.bytes().filter(u8::is_ascii_digit).count() <= 8
            && label
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    };
    let top = labels.last()?;
    ((2..=6).contains(&labels.len())
        && host.len() <= 80
        && labels.iter().all(label)
        && (2..=12).contains(&top.len())
        && top.bytes().all(|byte| byte.is_ascii_lowercase()))
    .then_some(host)
}
