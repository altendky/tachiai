//! The part of `java.net.URI` the proxy handlers depend on: a hierarchical
//! URI with a server-based authority, `scheme://authority` plus an empty or
//! `/` path and no query or fragment.
//!
//! Emulated: the authority ends at the first `/`, `?` or `#`; user info runs
//! to the first `@` and may hold unreserved, `;:&=+$,`, `%HH` and "other"
//! characters (non-ASCII, not space separators or ISO controls); the host is
//! a bracketed IPv6 reference, an IPv4 address (octets of one to three
//! digits) or a hostname whose rightmost label starts with a letter when it
//! has several labels; a port is `:` followed by ASCII digits, absent when
//! empty, refused above `i32`. Where Java would fall back to a registry-based
//! authority (no host) or throw, this returns `None`; both are refused by
//! every caller. The bracketed IPv6 grammar is left to the callers'
//! `endpoint_host`, which accepts only literals `std::net::Ipv6Addr` parses.

use super::ip::strict_ipv4;

pub struct ServerUri<'a> {
    pub raw_user_info: Option<&'a str>,
    /// As `URI.getHost()`: brackets kept for IPv6.
    pub host: &'a str,
    /// `-1` when absent.
    pub port: i32,
    pub raw_authority: &'a str,
}

fn user_info_character(character: char) -> bool {
    character.is_ascii_alphanumeric()
        || "-_.!~*'();:&=+$,".contains(character)
        || (u32::from(character) > 128 && !is_space_char(character) && !character.is_control())
}

/// Java `Character.isSpaceChar`: categories Zs, Zl and Zp.
fn is_space_char(character: char) -> bool {
    matches!(
        character,
        ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
    )
}

fn valid_user_info(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut characters = value.char_indices();
    while let Some((at, character)) = characters.next() {
        if character == '%' {
            if !(bytes.get(at + 1).is_some_and(u8::is_ascii_hexdigit)
                && bytes.get(at + 2).is_some_and(u8::is_ascii_hexdigit))
            {
                return false;
            }
            characters.next();
            characters.next();
        } else if !user_info_character(character) {
            return false;
        }
    }
    true
}

/// Java's IPv4-then-hostname host acceptance for the unbracketed host.
fn java_host(host: &str) -> bool {
    let ipv4 = {
        let parts: Vec<&str> = host.split('.').collect();
        parts.len() == 4
            && parts.iter().all(|part| {
                (1..=3).contains(&part.len())
                    && part.bytes().all(|byte| byte.is_ascii_digit())
                    && part.parse::<u16>().is_ok_and(|octet| octet <= 255)
            })
    };
    if ipv4 || strict_ipv4(host).is_some() {
        return true;
    }
    let trimmed = host.strip_suffix('.').unwrap_or(host);
    let labels: Vec<&str> = trimmed.split('.').collect();
    let label_ok = |label: &&str| {
        let bytes = label.as_bytes();
        !bytes.is_empty()
            && bytes[0].is_ascii_alphanumeric()
            && bytes[bytes.len() - 1] != b'-'
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
    };
    labels.iter().all(label_ok)
        && (labels.len() == 1 || labels[labels.len() - 1].as_bytes()[0].is_ascii_alphabetic())
}

/// Parses `prefix` + authority + tail, as Java would for `scheme://…`.
pub fn parse<'a>(text: &'a str, prefix: &str) -> Option<ServerUri<'a>> {
    let rest = text.strip_prefix(prefix)?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if !(tail.is_empty() || tail == "/") || authority.is_empty() {
        return None;
    }
    let (raw_user_info, host_port) = match authority.find('@') {
        Some(at) => {
            let user_info = &authority[..at];
            if !valid_user_info(user_info) {
                return None;
            }
            (Some(user_info), &authority[at + 1..])
        }
        None => (None, authority),
    };
    let (host, port_text) = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let inner = &host_port[1..close];
        if inner.is_empty() {
            return None;
        }
        (&host_port[..=close], &host_port[close + 1..])
    } else {
        let end = host_port.find(':').unwrap_or(host_port.len());
        let host = &host_port[..end];
        if host.is_empty() || !java_host(host) {
            return None;
        }
        (host, &host_port[end..])
    };
    let port = match port_text.strip_prefix(':') {
        None if port_text.is_empty() => -1,
        None => return None,
        Some("") => -1,
        Some(digits) if digits.bytes().all(|byte| byte.is_ascii_digit()) => {
            digits.parse::<i32>().ok()?
        }
        Some(_) => return None,
    };
    Some(ServerUri {
        raw_user_info,
        host,
        port,
        raw_authority: authority,
    })
}

/// `URI.toASCIIString()` of an already valid URI: non-ASCII characters
/// percent-encoded as UTF-8 with uppercase hex. Java first normalizes to NFC;
/// that is not emulated, so input that is not NFC keeps its code points.
pub fn to_ascii_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for character in text.chars() {
        if character.is_ascii() {
            out.push(character);
        } else {
            let mut buffer = [0u8; 4];
            for byte in character.encode_utf8(&mut buffer).bytes() {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}
