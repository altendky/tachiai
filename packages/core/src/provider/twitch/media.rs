//! Twitch media playback rules: which media URLs a feed may request, the
//! live low-latency playlist rewrite and how far behind live it plays, and
//! what a refused manifest says. One rule for Android's native player, the
//! web app's player and the desktop app's request layer, read as Android
//! read them (`TwitchNativePlayback.kt`, `TwitchLowLatencyPlaylist.kt`).

use crate::export;
use crate::feed::resolve_reference;
use crate::playback::hls_lines;
use crate::provider::route_hosts::storage_host;
use crate::provider::strict::{self, Bounds, Strict};
use crate::provider::text;

use super::TwitchPlaybackKind;

/// Provider-owned media host families: the name itself or any subdomain.
const MEDIA_FAMILIES: [&str; 2] = ["ttvnw.net", "twitchcdn.net"];
/// The most places a replay's playlists may name; its master names one for
/// each quality.
const MAX_PLACES: usize = 64;

/// The low-latency hint tag Twitch adds with `fast_bread=true`.
const PREFETCH: &str = "#EXT-X-TWITCH-PREFETCH:";
/// The longest hinted segment URI, in UTF-16 code units.
const MAX_HINT_UNITS: usize = 2048;
/// How far behind the live edge a Twitch live feed plays, instead of
/// Media3's default of three target durations (18 s for Twitch's 6 s
/// target). User approval, 2026-11-22.
const LIVE_TARGET_OFFSET_MS: i64 = 6_000;

/// The longest refused-manifest body read, in UTF-16 code units.
const MAX_REJECTION_UNITS: usize = 4096;

/// One host label as `java.net.URI` reads a host name: letters or digits,
/// then letters, digits or inner hyphens.
fn java_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1] != b'-'
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

/// `host` is `family` or one of its subdomains, compared exactly as written
/// (Android compares the host `java.net.URI` gives, without folding case).
fn in_family(host: &str, family: &str) -> bool {
    if host == family {
        return true;
    }
    host.strip_suffix(family)
        .and_then(|labels| labels.strip_suffix('.'))
        .is_some_and(|labels| labels.split('.').all(java_label))
}

/// Whether `java.net.URI` reads `part` as a path (`extra` = `;/`) or a query
/// (`extra` also `?[]`): RFC 2396 characters, valid `%XX` escapes and other
/// characters beyond U+0080 that are neither controls nor space separators.
fn java_part(part: &str, extra: &[u8]) -> bool {
    let bytes = part.as_bytes();
    let mut skip_to = 0;
    for (offset, character) in part.char_indices() {
        if offset < skip_to {
            continue;
        }
        let allowed = match character {
            'A'..='Z' | 'a'..='z' | '0'..='9' => true,
            '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')' => true,
            ':' | '@' | '&' | '=' | '+' | '$' | ',' => true,
            '%' => {
                let escape = bytes.get(offset + 1..offset + 3);
                skip_to = offset + 3;
                escape.is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
            }
            _ if character.is_ascii() => extra.contains(&(character as u8)),
            // A non-ASCII control or white space character is a control
            // (Cc) or a Unicode space separator (Zs, Zl or Zp).
            _ => {
                u32::from(character) > 0x80 && !character.is_control() && !character.is_whitespace()
            }
        };
        if !allowed {
            return false;
        }
    }
    true
}

/// An explicit port Android accepts: none, empty, or 443 (leading zeros
/// allowed, as `java.net.URI` reads the number).
fn default_port(port: Option<&str>) -> bool {
    port.is_none_or(|digits| {
        digits.is_empty()
            || (digits.bytes().all(|byte| byte.is_ascii_digit())
                && digits.trim_start_matches('0') == "443")
    })
}

/// A media URL's host and path, when its shape is one a feed may request:
/// `https` without user information or fragment, and no port but 443.
fn media_parts(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("https://")?;
    // Any fragment, even an empty one, is refused.
    if rest.contains('#') {
        return None;
    }
    let (rest, query) = match rest.split_once('?') {
        Some((rest, query)) => (rest, Some(query)),
        None => (rest, None),
    };
    let (authority, path) = match rest.find('/') {
        Some(at) => rest.split_at(at),
        None => (rest, ""),
    };
    // No user information.
    if authority.contains('@') {
        return None;
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    (default_port(port)
        && java_part(path, b";/")
        && query.is_none_or(|query| java_part(query, b";/?[]")))
    .then_some((host, path))
}

fn in_families(host: &str) -> bool {
    MEDIA_FAMILIES.iter().any(|family| in_family(host, family))
}

/// Whether a path means the same to everyone who reads it: no `.` or `..`
/// segment, also not with its dots escaped, and no escaped `/` or `\`.
fn plain_path(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    !path.contains("%2f")
        && !path.contains("%5c")
        && !path
            .replace("%2e", ".")
            .split('/')
            .any(|segment| matches!(segment, "." | ".."))
}

/// The directory of a URL's path on a replay storage host, as
/// `https://{host}{path through its last /}`; none for any other host, or a
/// path that is not plain.
fn place(host: &str, path: &str) -> Option<String> {
    (storage_host(host) && plain_path(path)).then(|| {
        let directory = path.rfind('/').map_or("/", |last| &path[..=last]);
        format!("https://{host}{directory}")
    })
}

/// Whether a Twitch feed of `kind` may request the media `url` whatever its
/// playlists say: `https` without user information or fragment, no port but
/// 443, on Twitch's `ttvnw.net` or `twitchcdn.net` families. The host is
/// compared as written. A replay's video is also elsewhere, but only where
/// its own playlists say: [`twitch_replay_media_admitted`].
#[export]
pub fn twitch_media_admitted(kind: TwitchPlaybackKind, url: String) -> bool {
    match kind {
        TwitchPlaybackKind::Live | TwitchPlaybackKind::Replay => {
            media_parts(&url).is_some_and(|(host, _)| in_families(host))
        }
    }
}

/// Whether a Twitch replay may request the media `url`: one
/// [`twitch_media_admitted`] admits, or a file directly in one of `places`,
/// the directories on Twitch's replay storage its own playlists named
/// ([`twitch_replay_places`]). Other CloudFront customers' hosts look the
/// same (user approval, 2026-12-13, #1658), so a replay's host must never be
/// admitted by its form alone.
#[export]
pub fn twitch_replay_media_admitted(url: String, places: Vec<String>) -> bool {
    replay_admitted(&url, &places)
}

fn replay_admitted(url: &str, places: &[String]) -> bool {
    media_parts(url).is_some_and(|(host, path)| {
        in_families(host) || place(host, path).is_some_and(|place| places.contains(&place))
    })
}

/// Whether `url` may be a Twitch feed's media at all: one
/// [`twitch_media_admitted`] admits, or any address with a plain path on a
/// host of replay storage's form. Only for a layer that sees addresses without the
/// playlists they came from (the desktop app's request relief), beneath a
/// player that asks [`twitch_replay_media_admitted`].
#[export]
pub fn twitch_media_possible(url: String) -> bool {
    media_parts(&url).is_some_and(|(host, path)| in_families(host) || place(host, path).is_some())
}

/// The addresses a playlist names: its own-line references and its tags'
/// `URI` attributes, as written.
fn references(playlist: &str) -> Vec<&str> {
    hls_lines(playlist)
        .into_iter()
        .filter_map(|line| {
            if !line.starts_with('#') {
                return Some(line);
            }
            let mut quoted = false;
            line.split_once(':')?
                .1
                .split(|c| {
                    quoted ^= c == '"';
                    c == ',' && !quoted
                })
                .find_map(|attribute| {
                    let (name, value) = attribute.split_once('=')?;
                    (name.trim_matches(text::kotlin_space) == "URI").then_some(value)
                })
                .and_then(|value| {
                    let value = value.trim_matches(text::kotlin_space);
                    value.strip_prefix('"')?.strip_suffix('"')
                })
        })
        .collect()
}

/// The directories on Twitch's replay storage that a replay's playlists have
/// named, once the playlist at `playlist_url` was read too: `places` so far,
/// then those of this playlist's addresses. Storage hosts are `d` and 8 to 32
/// lowercase letters or digits, then `.cloudfront.net`. The playlist must
/// itself be one the replay may request, so every place leads back to the
/// replay's first address. An address is resolved against the playlist's as RFC
/// 3986 says, then left out if its path still has a `.` or `..` segment or an
/// escaped separator; so are places past the 64th. A host starts with none for each replay, gives every playlist's text
/// before its player parses it, and keeps the answer.
#[export]
pub fn twitch_replay_places(
    places: Vec<String>,
    playlist_url: String,
    text: String,
) -> Vec<String> {
    if !text.starts_with("#EXTM3U") || !replay_admitted(&playlist_url, &places) {
        return places;
    }
    let mut places = places;
    for reference in references(&text) {
        let Some(absolute) = resolve_reference(&playlist_url, reference) else {
            continue;
        };
        // A scheme means the same in any case; the rules above want it in this.
        let absolute = match absolute.split_once(':') {
            Some((scheme, rest)) => format!("{}:{rest}", scheme.to_ascii_lowercase()),
            None => continue,
        };
        let Some(named) = media_parts(&absolute).and_then(|(host, path)| place(host, path)) else {
            continue;
        };
        if places.len() < MAX_PLACES && !places.contains(&named) {
            places.push(named);
        }
    }
    places
}

/// How far behind the live edge a Twitch live feed plays, in milliseconds
/// (Android's live target offset, user approval 2026-11-22).
#[export]
pub fn twitch_live_target_offset_ms() -> i64 {
    LIVE_TARGET_OFFSET_MS
}

/// Kotlin's `String.lines()`: split at `\r\n`, `\n` or `\r`.
fn lines(text: &str) -> Vec<&str> {
    let mut lines = Vec::new();
    let mut start = 0;
    let bytes = text.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'\r' => {
                lines.push(&text[start..at]);
                at += if bytes.get(at + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = at;
            }
            b'\n' => {
                lines.push(&text[start..at]);
                at += 1;
                start = at;
            }
            _ => at += 1,
        }
    }
    lines.push(&text[start..]);
    lines
}

fn blank(line: &str) -> bool {
    line.chars().all(text::kotlin_space)
}

/// `[0-9]{1,3}(\.[0-9]{1,6})?`
fn segment_duration(value: &str) -> bool {
    let digits = |part: &str, max: usize| {
        (1..=max).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    match value.split_once('.') {
        Some((whole, fraction)) => digits(whole, 3) && digits(fraction, 6),
        None => digits(value, 3),
    }
}

/// A live media playlist with Twitch's low-latency hints made playable.
///
/// With `fast_bread=true`, Twitch's media playlists end with up to a few
/// `#EXT-X-TWITCH-PREFETCH:<uri>` hints: segments still being produced, which
/// stream as they are encoded. A player that does not know the tag gets each
/// trailing hint as an ordinary segment with the last segment's duration, as
/// streamlink's low-latency mode does. Players track segments by media
/// sequence, so a hint that later appears as a real segment is not fetched
/// again. Unexpected shapes (an ended playlist, a hint before a real segment,
/// no readable last duration, an empty, over-long, spaced, control-bearing
/// or tag-like hint) leave the playlist unchanged rather than guessing.
#[export]
pub fn twitch_low_latency_playlist(text: String) -> String {
    rewritten(&text).unwrap_or(text)
}

fn rewritten(text: &str) -> Option<String> {
    if !text.contains(PREFETCH) || text.contains("#EXT-X-ENDLIST") {
        return None;
    }
    let lines = lines(text);
    let first = lines.iter().position(|line| line.starts_with(PREFETCH))?;
    let (segments, hints) = lines.split_at(first);
    // Hints must trail every real segment.
    if hints
        .iter()
        .any(|line| !blank(line) && !line.starts_with(PREFETCH))
    {
        return None;
    }
    let duration = segments
        .iter()
        .rev()
        .find_map(|line| line.strip_prefix("#EXTINF:"))?;
    let duration = duration
        .split_once(',')
        .map_or(duration, |(value, _)| value);
    if !segment_duration(duration) {
        return None;
    }
    let mut out: Vec<String> = segments.iter().map(|line| (*line).to_owned()).collect();
    for line in hints {
        if blank(line) {
            continue;
        }
        let uri = line[PREFETCH.len()..].trim_matches(text::kotlin_space);
        let units = text::utf16_len(uri);
        if units == 0
            || units > MAX_HINT_UNITS
            || uri
                .chars()
                .any(|character| text::kotlin_space(character) || u32::from(character) < 32)
            || uri.starts_with('#')
        {
            return None;
        }
        out.push(format!("#EXTINF:{duration},"));
        out.push(uri.to_owned());
    }
    let mut joined = out.join("\n");
    joined.push('\n');
    Some(joined)
}

/// What a refused Twitch manifest says.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchManifestRejection {
    /// A 404 whose one error entry's `error_code` is
    /// `transcode_does_not_exist`: Twitch reports no transcode.
    TranscodeMissingReported,
    /// Anything else.
    Unclassified,
}

/// How a refused manifest answer reads, for diagnostics: a 404 whose body
/// (1 to 4,096 UTF-16 units) is one JSON object, or an array of exactly one,
/// with `error_code` `transcode_does_not_exist`.
#[export]
pub fn twitch_manifest_rejection(status: i32, body: String) -> TwitchManifestRejection {
    if status != 404 || !(1..=MAX_REJECTION_UNITS).contains(&text::utf16_len(&body)) {
        return TwitchManifestRejection::Unclassified;
    }
    let parsed = strict::parse_within(
        &body,
        Bounds {
            depth: 64,
            values: usize::MAX,
            items: usize::MAX,
            finite: false,
            string_units: usize::MAX,
            number_chars: usize::MAX,
        },
    )
    .ok();
    let entry = match parsed {
        Some(Strict::Array(entries)) if entries.len() == 1 => entries.into_iter().next(),
        Some(object) if object.is_object() => Some(object),
        _ => None,
    };
    match entry
        .as_ref()
        .and_then(|entry| entry.get("error_code"))
        .and_then(Strict::as_str)
    {
        Some("transcode_does_not_exist") => TwitchManifestRejection::TranscodeMissingReported,
        _ => TwitchManifestRejection::Unclassified,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MASTER: &str = "https://usher.ttvnw.net/vod/v2/1.m3u8?token=x";

    #[test]
    fn a_replay_follows_its_own_playlists() {
        let video = "https://d2vi6trrdongqn.cloudfront.net/abc/chunked/";
        let segment = || format!("{video}0.ts");
        assert!(!twitch_replay_media_admitted(segment(), Vec::new()));
        let master = format!("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n{video}index-dvr.m3u8\n");
        let places = twitch_replay_places(Vec::new(), MASTER.to_owned(), master.clone());
        assert_eq!(places, [video]);
        assert!(twitch_replay_media_admitted(segment(), places.clone()));
        assert!(twitch_media_possible(segment()));
        assert!(!twitch_media_admitted(
            TwitchPlaybackKind::Replay,
            segment()
        ));
        // A playlist nothing of the replay's led to names nothing.
        let other = "https://d8aaaaaaaa.cloudfront.net/a/b.m3u8".to_owned();
        assert_eq!(twitch_replay_places(places.clone(), other, master), places);
    }

    #[test]
    fn places_are_bounded() {
        let mut text = "#EXTM3U\n".to_owned();
        for at in 0..MAX_PLACES + 5 {
            text += &format!("https://d2vi6trrdongqn.cloudfront.net/{at}/a.m3u8\n");
        }
        let places = twitch_replay_places(Vec::new(), MASTER.to_owned(), text);
        assert_eq!(places.len(), MAX_PLACES);
    }

    #[test]
    fn lines_follow_kotlin() {
        assert_eq!(lines("a\r\nb\rc\n"), ["a", "b", "c", ""]);
        assert_eq!(lines(""), [""]);
    }
}
