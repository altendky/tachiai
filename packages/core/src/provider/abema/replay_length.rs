//! A finished broadcast's real length (#672), read as Android's metadata
//! runtime read it (`metadata-runtime.js` `replayLengths` and
//! `parseManifestSeconds`) before Android's page became a fetch wrapper
//! (#1340): the slot's answer says whether the broadcast has a replay and
//! which playlists the provider's selector chooses from, and the selected
//! catch-up manifest states the length. A broadcast without one keeps its
//! listed span.
//!
//! Hosts make the requests (a media token, read by
//! [`reveal_abema_media_token`], each slot, the provider's selector and the
//! manifest it selects, checked by [`abema_replay_length_manifest`]) and
//! pass the answers here. Only whole seconds leave; no URL, ID or other
//! manifest value.

use super::reply;
use super::source::{ANSWER, MAX_SECONDS};
use super::valid_id;
use crate::catalog::MAX_DURATION_SECONDS;
use crate::export;
use crate::provider::strict::Strict;

/// The DASH schema's namespace, the manifest root's `xmlns`.
const DASH_NAMESPACE: &str = "urn:mpeg:dash:schema:mpd:2011";

/// A finished broadcast with a replay: its advertised `playback` object as
/// JSON text, which the provider's selector chooses its catch-up manifest
/// from unchanged, and whether the slot is marked DRM (the selector's
/// `isDrm`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReplayLengthSlot {
    pub playback: String,
    pub drm: bool,
}

/// `GET /v1/media/slots/{slotId}?include=payperview` for `channel_id`'s
/// `slot_id` at wall time `now_ms`, as Android's replay-length run reads it:
/// the slot (exactly these IDs) has started and ended (`startAt` before
/// `endAt`, epoch seconds, ended at or before `now_ms`), its `flags` say
/// `timeshift: true` and it advertises `playback`. `None` for anything else,
/// including a malformed answer: that broadcast keeps its listed span.
///
/// `playback` may be any object, as Android hands it to the selector; the
/// selected manifest is checked instead ([`abema_replay_length_manifest`]).
#[export]
pub fn abema_replay_length_slot(
    body_text: String,
    channel_id: String,
    slot_id: String,
    now_ms: i64,
) -> Option<AbemaReplayLengthSlot> {
    if !valid_id(&channel_id, 64) || !valid_id(&slot_id, 64) {
        return None;
    }
    let root = reply::parse(&body_text, ANSWER).ok()?;
    let slot = reply::record(reply::record(Some(&root))?.get("slot"))?;
    if reply::string(slot.get("id")) != Some(slot_id.as_str())
        || reply::string(slot.get("channelId")) != Some(channel_id.as_str())
    {
        return None;
    }
    let seconds = |value: Option<&Strict>| {
        reply::safe_integer(value).filter(|seconds| (1..MAX_SECONDS).contains(seconds))
    };
    let start = seconds(slot.get("startAt"))?;
    let end = seconds(slot.get("endAt"))?;
    let flags = reply::record(slot.get("flags"))?;
    let playback = reply::record(slot.get("playback"))?;
    if start >= end || end * 1000 > now_ms || !reply::is_true(flags.get("timeshift")) {
        return None;
    }
    // `slot.mark?.drm === true`.
    let drm = reply::is_true(reply::record(slot.get("mark")).and_then(|mark| mark.get("drm")));
    let mut text = String::new();
    json(playback, &mut text);
    Some(AbemaReplayLengthSlot {
        playback: text,
        drm,
    })
}

/// The longest media token answer, in bytes.
const MEDIA_TOKEN_BYTES: usize = 64 * 1024;
/// The longest media token.
const MAX_MEDIA_TOKEN: usize = 8192;

/// `GET /v1/media/token` (secret): the answer's `token`, 1 to 8,192
/// printable ASCII characters, as the replay-length run reads it. The answer
/// is an object of at most 64 KiB; its other fields are not read. `None` for
/// anything else.
#[export]
pub fn reveal_abema_media_token(body_text: String) -> Option<String> {
    let root = reply::parse(&body_text, reply::reach(MEDIA_TOKEN_BYTES)).ok()?;
    let token = reply::string(reply::record(Some(&root))?.get("token"))?;
    ((1..=MAX_MEDIA_TOKEN).contains(&token.len())
        && token.bytes().all(|byte| (0x21..=0x7e).contains(&byte)))
    .then(|| token.to_owned())
}

/// A parsed value as JSON text that parses back to the same value: numbers
/// keep their text and fields their order.
pub(super) fn json(value: &Strict, out: &mut String) {
    match value {
        Strict::Null => out.push_str("null"),
        Strict::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Strict::Number(text) => out.push_str(text),
        Strict::String(text) => json_string(text, out),
        Strict::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                json(item, out);
            }
            out.push(']');
        }
        Strict::Object(fields) => {
            out.push('{');
            for (index, (name, item)) in fields.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                json_string(name, out);
                out.push(':');
                json(item, out);
            }
            out.push('}');
        }
    }
}

fn json_string(text: &str, out: &mut String) {
    out.push('"');
    for character in text.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            character if u32::from(character) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", u32::from(character)));
            }
            character => out.push(character),
        }
    }
    out.push('"');
}

/// A URL query value as JavaScript's `URLSearchParams` reads it, in bytes:
/// `+` is a space and each `%` with two hex digits one byte.
pub(super) fn form_bytes(value: &str) -> Vec<u8> {
    let bytes = value.as_bytes();
    let hex = |byte: u8| char::from(byte).to_digit(16);
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let escaped = (bytes[at] == b'%')
            .then(|| Some(hex(*bytes.get(at + 1)?)? * 16 + hex(*bytes.get(at + 2)?)?))
            .flatten();
        match (bytes[at], escaped) {
            (_, Some(byte)) => {
                out.push(byte as u8);
                at += 3;
            }
            (b'+', None) => {
                out.push(b' ');
                at += 1;
            }
            (byte, None) => {
                out.push(byte);
                at += 1;
            }
        }
    }
    out
}

/// Whether `value` is the provider selector's catch-up manifest for
/// `slot_id`, exactly as Android's metadata runtime `replayManifest`
/// accepts it: 1 to 2,048 UTF-16 units without control characters, spaces,
/// `\` or `#`; `https://` on one `-abematv` label of `akamaized.net`,
/// without port or user information; a path of `[A-Za-z0-9_./~$-]`
/// without `%` or dot segments that names the slot and ends `.mpd`; and a
/// query of distinct, non-empty `t` (the media token), `enc=clear`, `dt`
/// (`pc_chrome` or `pc_unknown`), `ut=1`, `ccf=0` and optionally `sw=0`,
/// each value read as `URLSearchParams` reads it. A host without the token
/// (desktop main) accepts a `t` of 1 to 8,192 printable ASCII characters,
/// as every media token is.
#[export]
pub fn abema_replay_length_manifest(
    value: String,
    slot_id: String,
    media_token: Option<String>,
) -> bool {
    replay_manifest(&value, &slot_id, media_token.as_deref())
}

/// Whether `value` is a catch-up manifest the provider selector may choose
/// for some listed broadcast, as a host that does not know which (desktop
/// main, admitting the request) checks it: one of its path segments is a
/// slot ID (`[A-Za-z0-9][A-Za-z0-9_-]*`, at most 64 characters) for which
/// [`abema_replay_length_manifest`] accepts it without the media token. The
/// app binds the request to its slot and token before making it.
#[export]
pub fn abema_replay_length_manifest_any(value: String) -> bool {
    let raw = value.split_once('?').map_or(value.as_str(), |(raw, _)| raw);
    let path = raw
        .strip_prefix("https://")
        .and_then(|rest| rest.find('/').map(|at| &rest[at..]))
        .unwrap_or("");
    path.split('/')
        .any(|segment| valid_id(segment, 64) && replay_manifest(&value, segment, None))
}

pub(super) fn replay_manifest(value: &str, slot_id: &str, token: Option<&str>) -> bool {
    if !(1..=2048).contains(&value.encode_utf16().count())
        || value.chars().any(|c| c <= ' ' || c == '\\' || c == '#')
    {
        return false;
    }
    let (raw, query) = value.split_once('?').unwrap_or((value, ""));
    let Some(rest) = raw.strip_prefix("https://") else {
        return false;
    };
    let Some((host, path)) = rest.find('/').map(|at| rest.split_at(at)) else {
        return false;
    };
    let label = host.strip_suffix("-abematv.akamaized.net").unwrap_or("");
    let label_fine = (1..=55).contains(&label.len())
        && label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && label.as_bytes()[0] != b'-';
    if !label_fine
        || raw.contains('%')
        || raw.split('/').any(|part| part == "." || part == "..")
        || !path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_./~$-".contains(&byte))
        || !path.split('/').any(|segment| segment == slot_id)
        || !path.ends_with(".mpd")
    {
        return false;
    }
    // Every pair names an allowed key, once, with a value.
    let allowed = ["t", "enc", "dt", "ut", "ccf", "sw"];
    let mut values: Vec<(&str, Vec<u8>)> = Vec::new();
    for pair in query.split('&') {
        let Some((name, text)) = pair.split_once('=') else {
            return false;
        };
        if !allowed.contains(&name)
            || text.is_empty()
            || values.iter().any(|(seen, _)| *seen == name)
        {
            return false;
        }
        values.push((name, form_bytes(text)));
    }
    let get = |name: &str| {
        values
            .iter()
            .find(|(seen, _)| *seen == name)
            .map(|(_, value)| value.as_slice())
    };
    let token_fine = match token {
        Some(token) => get("t") == Some(token.as_bytes()),
        None => get("t").is_some_and(|t| {
            (1..=8192).contains(&t.len()) && t.iter().all(|byte| (0x21..=0x7e).contains(byte))
        }),
    };
    token_fine
        && get("enc") == Some(b"clear")
        && get("ut") == Some(b"1")
        && get("ccf") == Some(b"0")
        && matches!(get("dt"), Some(b"pc_chrome" | b"pc_unknown"))
        && get("sw").is_none_or(|sw| sw == b"0")
}

/// JavaScript's `\s` and `trim`: white space and line terminators.
fn js_space(character: char) -> bool {
    matches!(
        character,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// A whole replay's length in whole seconds, from the selected catch-up
/// manifest's text, as Android's `parseManifestSeconds`: only the root `MPD`
/// and `Period` attributes are read. A document type, entity or CDATA
/// declaration, an unclosed comment, other than exactly one `MPD` root
/// (after at most an XML declaration), another namespace, a dynamic (live)
/// manifest or a malformed tag refuses. The length is the root's
/// `mediaPresentationDuration`, or else the sum of every `Period`'s
/// `duration` (ISO 8601, days at most, milliseconds kept), rounded to the
/// nearest second, half up; `None` outside 1 second to 7 days.
#[export]
pub fn abema_manifest_seconds(text: String) -> Option<i64> {
    manifest_seconds(&text)
}

fn manifest_seconds(text: &str) -> Option<i64> {
    if declaration(text) {
        return None;
    }
    let body = without_comments(text)?;
    let roots = tags(&body, "MPD");
    let [(at, raw)] = roots.as_slice() else {
        return None;
    };
    if !xml_prefix(&body[..*at]) {
        return None;
    }
    let root = attributes(raw)?;
    if value(&root, "xmlns") != Some(DASH_NAMESPACE)
        || value(&root, "type").is_some_and(|kind| kind != "static")
    {
        return None;
    }
    let total = match value(&root, "mediaPresentationDuration") {
        Some(duration) => milliseconds(duration)?,
        None => {
            let periods = tags(&body, "Period");
            if periods.is_empty() || periods.len() != openings(&body, "Period").len() {
                return None;
            }
            let mut total: i64 = 0;
            for (_, raw) in &periods {
                total += milliseconds(value(&attributes(raw)?, "duration")?)?;
            }
            total
        }
    };
    let seconds = (total + 500) / 1000;
    (1..=MAX_DURATION_SECONDS)
        .contains(&seconds)
        .then_some(seconds)
}

/// `/<!(?:DOCTYPE|ENTITY|\[CDATA\[)/i`.
fn declaration(text: &str) -> bool {
    text.match_indices("<!").any(|(at, _)| {
        let rest = &text.as_bytes()[at + 2..];
        [&b"doctype"[..], b"entity", b"[cdata["].iter().any(|word| {
            rest.get(..word.len())
                .is_some_and(|start| start.eq_ignore_ascii_case(word))
        })
    })
}

/// The text without its `<!--…-->` comments; `None` when one is unclosed,
/// including one the removal itself forms.
fn without_comments(text: &str) -> Option<String> {
    let mut body = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("<!--") {
        let Some(end) = rest[at + 4..].find("-->") else {
            break;
        };
        body.push_str(&rest[..at]);
        rest = &rest[at + 4 + end + 3..];
    }
    body.push_str(rest);
    (!body.contains("<!--")).then_some(body)
}

/// Where `<name` opens a tag: followed by white space, `/` or `>`.
fn openings(body: &str, name: &str) -> Vec<usize> {
    let open = format!("<{name}");
    body.match_indices(&open)
        .map(|(at, _)| at)
        .filter(|at| {
            body[at + open.len()..]
                .chars()
                .next()
                .is_some_and(|next| js_space(next) || next == '/' || next == '>')
        })
        .collect()
}

/// Each well-formed `<name …>` tag, by where it starts, with its raw
/// attribute text: up to the first `>` outside quotes, with no `<` in it
/// and every quote closed.
fn tags<'a>(body: &'a str, name: &str) -> Vec<(usize, &'a str)> {
    let mut found = Vec::new();
    let mut from = 0;
    for at in openings(body, name) {
        if at < from {
            continue;
        }
        let start = at + 1 + name.len();
        let mut quote: Option<char> = None;
        let mut end = None;
        for (offset, character) in body[start..].char_indices() {
            match (quote, character) {
                (_, '<') => break,
                (Some(open), _) if character == open => quote = None,
                (Some(_), _) => {}
                (None, '"' | '\'') => quote = Some(character),
                (None, '>') => {
                    end = Some(start + offset);
                    break;
                }
                (None, _) => {}
            }
        }
        if let Some(end) = end {
            found.push((at, &body[start..end]));
            from = end + 1;
        }
    }
    found
}

/// `^\s*(?:<\?xml\s[^<>]*\?>\s*)?$`.
fn xml_prefix(prefix: &str) -> bool {
    let prefix = prefix.trim_start_matches(js_space);
    if prefix.is_empty() {
        return true;
    }
    let Some(rest) = prefix.strip_prefix("<?xml") else {
        return false;
    };
    let Some(space) = rest.chars().next().filter(|next| js_space(*next)) else {
        return false;
    };
    let inside = &rest[space.len_utf8()..];
    let Some(end) = inside.find(['<', '>']) else {
        return false;
    };
    inside[..end].ends_with('?')
        && inside[end..].starts_with('>')
        && inside[end + 1..].chars().all(js_space)
}

/// A tag's attributes, as the runtime reads them: after an optional final
/// `/`, only white space and `name="value"` (or single-quoted) pairs, each
/// after white space, names unique; values are kept as written.
fn attributes(raw: &str) -> Option<Vec<(&str, &str)>> {
    let mut rest = raw.strip_suffix('/').unwrap_or(raw);
    let mut found: Vec<(&str, &str)> = Vec::new();
    loop {
        let spaced = rest.trim_start_matches(js_space);
        if spaced.is_empty() {
            return Some(found);
        }
        if spaced.len() == rest.len() {
            return None;
        }
        let first = spaced.bytes().next()?;
        if !(first.is_ascii_alphabetic() || first == b'_') {
            return None;
        }
        let length = spaced
            .bytes()
            .position(|byte| !(byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte)))
            .unwrap_or(spaced.len());
        let name = &spaced[..length];
        let after = spaced[length..].trim_start_matches(js_space);
        let after = after.strip_prefix('=')?.trim_start_matches(js_space);
        let quote = after
            .chars()
            .next()
            .filter(|open| *open == '"' || *open == '\'')?;
        let inside = &after[1..];
        let end = inside.find([quote, '<'])?;
        if !inside[end..].starts_with(quote) || found.iter().any(|(seen, _)| *seen == name) {
            return None;
        }
        found.push((name, &inside[..end]));
        rest = &inside[end + 1..];
    }
}

fn value<'a>(attributes: &[(&str, &'a str)], name: &str) -> Option<&'a str> {
    attributes
        .iter()
        .find(|(seen, _)| *seen == name)
        .map(|(_, value)| *value)
}

/// An ISO 8601 duration as the DASH schema writes it, in milliseconds:
/// `P` with up to 3 digits of days, then `T` with up to 4 of hours, 6 of
/// minutes and 8 of seconds with up to 9 fraction digits (3 kept), in that
/// order, each optional but not all.
fn milliseconds(text: &str) -> Option<i64> {
    let digits = |text: &str| text.bytes().take_while(u8::is_ascii_digit).count();
    let mut rest = text.strip_prefix('P')?;
    if rest.is_empty() {
        return None;
    }
    let mut days = 0;
    let count = digits(rest);
    if count > 0 {
        if count > 3 || !rest[count..].starts_with('D') {
            return None;
        }
        days = rest[..count].parse::<i64>().ok()?;
        rest = &rest[count + 1..];
    }
    let (mut hours, mut minutes, mut seconds, mut fraction) = (0, 0, 0, 0);
    if let Some(time) = rest.strip_prefix('T') {
        rest = time;
        if digits(rest) == 0 {
            return None;
        }
        // The next unit allowed: hours, minutes, seconds, none.
        let mut stage = 0;
        while !rest.is_empty() {
            let count = digits(rest);
            if count == 0 {
                return None;
            }
            let number = rest[..count].parse::<i64>().ok()?;
            let unit = rest[count..].bytes().next()?;
            match unit {
                b'H' if stage < 1 && count <= 4 => {
                    hours = number;
                    stage = 1;
                }
                b'M' if stage < 2 && count <= 6 => {
                    minutes = number;
                    stage = 2;
                }
                b'S' if stage < 3 && count <= 8 => {
                    seconds = number;
                    stage = 3;
                }
                b'.' if stage < 3 && count <= 8 => {
                    let tail = &rest[count + 1..];
                    let places = digits(tail);
                    if !(1..=9).contains(&places) || !tail[places..].starts_with('S') {
                        return None;
                    }
                    seconds = number;
                    let kept = format!("{:0<3}", &tail[..places.min(3)]);
                    fraction = kept.parse::<i64>().ok()?;
                    rest = &tail[places + 1..];
                    stage = 3;
                    continue;
                }
                _ => return None,
            }
            rest = &rest[count + 1..];
        }
    }
    if !rest.is_empty() {
        return None;
    }
    Some(((days * 24 + hours) * 60 + minutes) * 60_000 + seconds * 1000 + fraction)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = "<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" type=\"static\"";

    #[test]
    fn durations() {
        assert_eq!(milliseconds("PT1H58M3.5S"), Some(7_083_500));
        assert_eq!(milliseconds("P1DT1S"), Some(86_401_000));
        assert_eq!(milliseconds("P2D"), Some(172_800_000));
        assert_eq!(milliseconds("PT0.0004S"), Some(0));
        assert_eq!(milliseconds("PT1.123456789S"), Some(1123));
        for refused in [
            "P",
            "PT",
            "P1DT",
            "PT5",
            "PT1M1H",
            "PT1H1H",
            "P1234D",
            "PT12345H",
            "PT1.S",
            "PT1.1234567890S",
            "pt1s",
            "PT1S ",
            "P1D1",
        ] {
            assert_eq!(milliseconds(refused), None, "{refused}");
        }
    }

    #[test]
    fn manifests() {
        let manifest = |head: &str, rest: &str| format!("{head}{ROOT}{rest}");
        assert_eq!(
            manifest_seconds(&manifest(
                "<?xml version=\"1.0\"?>\n",
                " mediaPresentationDuration=\"PT1H58M\"><Period/></MPD>"
            )),
            Some(7080)
        );
        assert_eq!(
            manifest_seconds(&manifest(
                "",
                "><Period duration=\"PT10M0.5S\"/><!-- a --><Period duration='PT20M'></Period></MPD>"
            )),
            Some(1801)
        );
        for refused in [
            manifest("<!DOCTYPE x>", " mediaPresentationDuration=\"PT1S\"/>"),
            manifest("", " mediaPresentationDuration=\"PT1S\"/><MPD/>"),
            manifest("x", " mediaPresentationDuration=\"PT1S\"/>"),
            manifest("", " mediaPresentationDuration=\"PT0.4S\"/>"),
            manifest("", " mediaPresentationDuration=\"P8D\"/>"),
            manifest("", " type=\"dynamic\"/>"),
            manifest("", "><Period duration=\"PT1S\"/><Period /></MPD>"),
            manifest(
                "",
                "><Period duration=\"PT1S\"/><Period duration=\"<\"/></MPD>",
            ),
            manifest("", " a=\"1\" a=\"2\" mediaPresentationDuration=\"PT1S\"/>"),
            manifest("", "a=\"1\" mediaPresentationDuration=\"PT1S\"/>"),
            manifest("<!-- open", " mediaPresentationDuration=\"PT1S\"/>"),
        ] {
            assert_eq!(manifest_seconds(&refused), None, "{refused}");
        }
    }
}
