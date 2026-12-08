//! A finished broadcast's real length (#672), read as Android's metadata
//! runtime reads it (`metadata-runtime.js` `replayLengths` and
//! `parseManifestSeconds`): the slot's answer says whether the broadcast has
//! a replay and which playlists the provider's selector chooses from, and
//! the selected catch-up manifest states the length. A broadcast without
//! one keeps its listed span.
//!
//! Hosts make the requests (a media token, each slot, the provider's
//! selector and the manifest it selects, checked by
//! [`crate::abema_media_source_verdict`]) and pass the answers here. Only
//! whole seconds leave; no URL, ID or other manifest value.

use super::reply;
use super::source::{ANSWER, AbemaLivePlaylists, MAX_SECONDS, Owner, playlists};
use super::valid_id;
use crate::catalog::MAX_DURATION_SECONDS;
use crate::export;
use crate::provider::strict::Strict;

/// The DASH schema's namespace, the manifest root's `xmlns`.
const DASH_NAMESPACE: &str = "urn:mpeg:dash:schema:mpd:2011";

/// A finished broadcast with a replay: the playlists the provider's selector
/// chooses its catch-up manifest from, and whether the slot is marked DRM
/// (the selector's `isDrm`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReplayLengthSlot {
    pub playlists: AbemaLivePlaylists,
    pub drm: bool,
}

/// `GET /v1/media/slots/{slotId}?include=payperview` for `channel_id`'s
/// `slot_id` at wall time `now_ms`, as Android's replay-length run reads it:
/// the slot (exactly these IDs) has started and ended (`startAt` before
/// `endAt`, epoch seconds, ended at or before `now_ms`), its `flags` say
/// `timeshift: true` and it advertises `playback`. `None` for anything else,
/// including a malformed answer: that broadcast keeps its listed span.
///
/// Its playlists are read as [`crate::abema_slot_plan`] reads a slot's: a
/// DASH playlist that names the slot, on the CDN family. Android hands the
/// raw `playback` to the selector and refuses any other choice at the
/// manifest instead.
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
    Some(AbemaReplayLengthSlot {
        playlists: playlists(Some(playback), &Owner::Slot(&slot_id))?,
        drm,
    })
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
