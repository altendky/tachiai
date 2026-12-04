//! The shared address validators (`A/platform/network/ConnectionValidation.kt`)
//! and the Kotlin text helpers the parsers depend on.
//!
//! Android parses IPv6 literals with `InetAddress` (getaddrinfo with
//! `AI_NUMERICHOST` on devices), which turns IPv4-mapped addresses into
//! `Inet4Address`; the shared rule parses with `std::net::Ipv6Addr` and
//! refuses IPv4-mapped addresses. Differential vectors settle unusual
//! spellings.

use std::net::Ipv6Addr;

/// Kotlin's `Char.isWhitespace()`: Unicode `White_Space` except U+0085, plus
/// U+001C–U+001F.
pub fn is_kotlin_whitespace(character: char) -> bool {
    (character.is_whitespace() && character != '\u{85}')
        || ('\u{1C}'..='\u{1F}').contains(&character)
}

/// Kotlin `String.trim()`.
pub fn kotlin_trim(value: &str) -> &str {
    value.trim_matches(is_kotlin_whitespace)
}

/// Java `Character.isISOControl`: U+0000–U+001F and U+007F–U+009F.
pub fn is_iso_control(character: char) -> bool {
    character.is_control()
}

/// Kotlin `lineSequence()`: lines split at CRLF, LF or CR.
pub fn kotlin_lines(text: &str) -> Vec<&str> {
    let mut lines = Vec::new();
    let mut start = 0;
    let bytes = text.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'\n' => {
                lines.push(&text[start..at]);
                at += 1;
                start = at;
            }
            b'\r' => {
                lines.push(&text[start..at]);
                at += if bytes.get(at + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = at;
            }
            _ => at += 1,
        }
    }
    lines.push(&text[start..]);
    lines
}

/// Kotlin `String.toIntOrNull()` for ASCII digits: an optional sign, then
/// digits, within `i32`. (Kotlin also accepts other Unicode decimal digits;
/// the shared rule does not.)
pub fn kotlin_to_int(value: &str) -> Option<i32> {
    let digits = value
        .strip_prefix('+')
        .or_else(|| value.strip_prefix('-'))
        .unwrap_or(value);
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse::<i32>().ok()
}

/// `0|[1-9][0-9]{0,2}` four times, each at most 255.
pub fn strict_ipv4(value: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut octets = [0u8; 4];
    for (position, part) in parts.iter().enumerate() {
        let bytes = part.as_bytes();
        let shaped = (bytes == b"0")
            || ((1..=3).contains(&bytes.len())
                && (b'1'..=b'9').contains(&bytes[0])
                && bytes.iter().all(u8::is_ascii_digit));
        if !shaped {
            return None;
        }
        octets[position] = part.parse::<u16>().ok().filter(|octet| *octet <= 255)? as u8;
    }
    Some(octets)
}

/// An IPv6 literal: at most 45 characters of `[0-9A-Fa-f:.]`, not IPv4-mapped.
pub fn ipv6_literal(value: &str) -> Option<Ipv6Addr> {
    if value.len() > 45
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b':' || byte == b'.')
    {
        return None;
    }
    let address: Ipv6Addr = value.parse().ok()?;
    let segments = address.segments();
    let mapped = segments[..5].iter().all(|segment| *segment == 0) && segments[5] == 0xFFFF;
    (!mapped).then_some(address)
}

/// Android `literalIp`.
pub fn literal_ip(value: &str) -> bool {
    if value.contains(':') {
        ipv6_literal(value).is_some()
    } else {
        strict_ipv4(value).is_some()
    }
}

/// `[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?`.
pub fn dns_label(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

/// Android `endpointHost`: a literal IP, or a hostname of DNS labels that is
/// not all digits and dots.
pub fn endpoint_host(value: &str) -> bool {
    literal_ip(value)
        || (!value.contains(':')
            && (1..=253).contains(&value.len())
            && !value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b'.')
            && value.split('.').all(dns_label))
}

/// The 4 or 16 address bytes of a literal that passed [`literal_ip`].
pub fn address_bytes(value: &str) -> Option<Vec<u8>> {
    if value.contains(':') {
        ipv6_literal(value).map(|address| address.octets().to_vec())
    } else {
        strict_ipv4(value).map(|octets| octets.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kotlin_helpers() {
        assert_eq!(kotlin_lines("a\r\nb\rc\nd"), ["a", "b", "c", "d"]);
        assert_eq!(kotlin_lines("a\n"), ["a", ""]);
        assert_eq!(kotlin_to_int("+25"), Some(25));
        assert_eq!(kotlin_to_int("-0"), Some(0));
        assert_eq!(kotlin_to_int("+"), None);
        assert_eq!(kotlin_to_int("99999999999"), None);
        assert_eq!(kotlin_trim("\u{1C} a \u{3000}"), "a");
        assert_eq!(kotlin_trim("\u{85}a"), "\u{85}a");
        assert!(literal_ip("2001:DB8::1"));
        assert!(literal_ip("::1.2.3.4"));
        assert!(!literal_ip("::ffff:1.2.3.4"));
        assert!(!literal_ip("fe80::1%eth0"));
        assert!(!literal_ip("01.2.3.4"));
        assert!(endpoint_host("vpn.example.test"));
        assert!(!endpoint_host("1.2.3"));
        assert!(!endpoint_host("a..b"));
    }
}
