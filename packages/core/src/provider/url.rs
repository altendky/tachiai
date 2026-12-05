//! Provider URLs as Android reads them with `java.net.URI`: the strict,
//! already-canonical `https` form its allowlists accept. Hosts' own parsers
//! (WHATWG URLs on the web and desktop) differ, so each rule reads the text
//! itself here and every platform gets Android's answer.

use crate::provider::text;

/// `-_.!~*'()`, Java's URI marks.
pub(crate) fn mark(byte: u8) -> bool {
    matches!(
        byte,
        b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
    )
}

/// Every byte allowed or a `%` with two hex digits.
pub(crate) fn escaped_within(part: &str, allowed: impl Fn(u8) -> bool) -> bool {
    let bytes = part.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let digits = bytes.get(at + 1..at + 3);
            if !digits.is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit)) {
                return false;
            }
            at += 3;
        } else if allowed(bytes[at]) {
            at += 1;
        } else {
            return false;
        }
    }
    true
}

/// `%XX` decoded as bytes; other bytes kept.
pub(crate) fn percent_decoded(part: &str) -> Option<String> {
    let bytes = part.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let digits = part.get(at + 1..at + 3)?;
            out.push(u8::from_str_radix(digits, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Java's path characters: unreserved, escaped and `:@&=+$,;/`.
fn path_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || mark(byte) || b":@&=+$,;/".contains(&byte)
}

/// Java's query and fragment characters: unreserved, escaped and
/// `;/?:@&=+$,[]`.
fn query_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || mark(byte) || b";/?:@&=+$,[]".contains(&byte)
}

/// An accepted `https` URL's parts, as written.
pub(crate) struct Https<'a> {
    /// Lowercase only when written so; callers compare it exactly.
    pub host: &'a str,
}

/// Android's common URL rule (`AbemaApprovalBrowserPolicy.allowed` and its
/// playback siblings) without the host check: 1 to `max` printable ASCII
/// characters without `\`; `https://`, then a host with no user info and at
/// most an explicit `:443`; a path, query and fragment in Java's URI
/// characters with valid escapes. The text is already normal: no repeated
/// `/` in the path and no `.` or `..` segment, also once decoded. Decoded
/// (a `+` stays a `+`), the whole text is UTF-8 without control or format
/// characters, `\` or U+FFFD.
pub(crate) fn https(text: &str, max: usize) -> Option<Https<'_>> {
    let printable = text
        .bytes()
        .all(|byte| (33..=126).contains(&byte) && byte != b'\\');
    if !(1..=max).contains(&text.len()) || !printable {
        return None;
    }
    let rest = text.strip_prefix("https://")?;
    let (rest, fragment) = match rest.split_once('#') {
        Some((rest, fragment)) => (rest, Some(fragment)),
        None => (rest, None),
    };
    let (rest, query) = match rest.split_once('?') {
        Some((rest, query)) => (rest, Some(query)),
        None => (rest, None),
    };
    let (authority, path) = match rest.find('/') {
        Some(at) => rest.split_at(at),
        None => (rest, ""),
    };
    let host = authority.strip_suffix(":443").unwrap_or(authority);
    if host.is_empty()
        || host
            .bytes()
            .any(|byte| byte == b'@' || byte == b':' || byte == b'%')
    {
        return None;
    }
    if !escaped_within(path, path_byte)
        || !query.is_none_or(|query| escaped_within(query, query_byte))
        || !fragment.is_none_or(|fragment| escaped_within(fragment, query_byte))
    {
        return None;
    }
    let dots = |segment: &str| segment == "." || segment == "..";
    if path.contains("//") || path.split('/').any(dots) {
        return None;
    }
    if percent_decoded(path)?.split('/').any(dots) {
        return None;
    }
    let decoded = percent_decoded(text)?;
    let hidden = |character: char| {
        character.is_control()
            || text::is_format(character)
            || character == '\\'
            || character == '\u{fffd}'
    };
    if decoded.chars().any(hidden) {
        return None;
    }
    Some(Https { host })
}

/// One DNS label: lowercase letters, digits and inner hyphens, at most 63.
pub(crate) fn dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
        && bytes[0] != b'-'
        && bytes[bytes.len() - 1] != b'-'
}

/// A host of at most 253 characters made of one or more DNS labels
/// followed by `suffix` (which starts with `.`).
pub(crate) fn subdomain_of(host: &str, suffix: &str) -> bool {
    host.len() <= 253
        && host
            .strip_suffix(suffix)
            .is_some_and(|labels| labels.split('.').all(dns_label))
}
