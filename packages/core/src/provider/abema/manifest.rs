//! ABEMA's DASH and HLS manifests and the public channel list, as Android's
//! diagnostic access probe and News native playback read them
//! (`AbemaNativeAccessProbe.kt`, `AbemaNativeManifestInspection.kt`,
//! `AbemaNewsNativePlayback.kt`). Lexical hints only: no XML validation, DRM
//! configuration, key or license is read. Hosts resolve and allow URLs, make
//! the requests and keep the outcomes.

use serde_json::Value;

use crate::export;
use crate::provider::json;

use super::AbemaResponseError;

/// What a manifest answer shows, as Android's probe reports it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaManifestClass {
    /// A status other than 200.
    HttpRejected,
    /// Not the expected manifest.
    InvalidResponse,
    DashMarkers,
    DashProtectionMarkers,
    DashWidevineMarkers,
    DashPlayreadyMarkers,
    DashClearkeyMarkers,
    DashMarlinMarkers,
    DashMultipleDrmMarkers,
    DashCommonEncryptionMarkers,
    HlsAbemaKeyMarkers,
    HlsProtectionMarkers,
    HlsMasterMarkers,
    HlsMediaMarkers,
}

use AbemaManifestClass as Class;

/// Java regular expressions' `\s`.
fn regex_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r')
}

fn tag_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// `\w` beside a `\b`: a letter, digit or underscore.
fn word(character: Option<char>) -> bool {
    character.is_some_and(|character| character.is_alphanumeric() || character == '_')
}

/// After a `<` at `at`, the end of an optional `prefix:` and `name`
/// (compared ASCII case-insensitively when `fold`), for each way it matches:
/// with the prefix first, then without, as the regex tries them.
fn tag_name_ends(body: &str, at: usize, name: &str, fold: bool) -> Vec<usize> {
    let bytes = body.as_bytes();
    let same = |start: usize| {
        bytes.get(start..start + name.len()).is_some_and(|found| {
            if fold {
                found.eq_ignore_ascii_case(name.as_bytes())
            } else {
                found == name.as_bytes()
            }
        })
    };
    let mut ends = Vec::new();
    let mut prefix = at + 1;
    while prefix < bytes.len() && tag_char(bytes[prefix]) {
        prefix += 1;
    }
    if prefix > at + 1 && bytes.get(prefix) == Some(&b':') && same(prefix + 1) {
        ends.push(prefix + 1 + name.len());
    }
    if same(at + 1) {
        ends.push(at + 1 + name.len());
    }
    ends
}

/// `<(?:[A-Za-z0-9_]+:)?NAME(?:\s|>)` anywhere in the body.
fn has_tag(body: &str, name: &str) -> bool {
    let bytes = body.as_bytes();
    (0..bytes.len()).filter(|&at| bytes[at] == b'<').any(|at| {
        tag_name_ends(body, at, name, false).into_iter().any(|end| {
            bytes
                .get(end)
                .is_some_and(|&next| regex_space(next) || next == b'>')
        })
    })
}

/// Android's `abemaDashClassification`: an `MPD` element, and whether it has
/// a `ContentProtection` element.
#[export]
pub fn abema_dash_classification(status: i32, body: String) -> AbemaManifestClass {
    if status != 200 {
        Class::HttpRejected
    } else if !has_tag(&body, "MPD") {
        Class::InvalidResponse
    } else if has_tag(&body, "ContentProtection") {
        Class::DashProtectionMarkers
    } else {
        Class::DashMarkers
    }
}

/// From `from`, `\bschemeIdUri\s*=\s*['"]([^'"]*)['"]`, case-insensitively:
/// the value and the end of the match.
fn scheme_at(body: &str, from: usize) -> Option<(&str, usize)> {
    const NAME: &str = "schemeIdUri";
    let bytes = body.as_bytes();
    if word(body[..from].chars().next_back()) {
        return None;
    }
    let found = bytes.get(from..from + NAME.len())?;
    if !found.eq_ignore_ascii_case(NAME.as_bytes()) {
        return None;
    }
    let mut at = from + NAME.len();
    while at < bytes.len() && regex_space(bytes[at]) {
        at += 1;
    }
    if bytes.get(at) != Some(&b'=') {
        return None;
    }
    at += 1;
    while at < bytes.len() && regex_space(bytes[at]) {
        at += 1;
    }
    if !matches!(bytes.get(at), Some(b'\'' | b'"')) {
        return None;
    }
    let start = at + 1;
    let length = bytes[start..]
        .iter()
        .position(|byte| matches!(byte, b'\'' | b'"'))?;
    Some((&body[start..start + length], start + length + 1))
}

/// Every `<(?:[A-Za-z0-9_]+:)?ContentProtection\b[^>]*\bschemeIdUri…`
/// value, as Java's `findAll` finds them (the last attribute of a tag that
/// matches; the search resumes after it), in lower case.
fn schemes(body: &str) -> Vec<String> {
    let bytes = body.as_bytes();
    let mut found = Vec::new();
    let mut at = 0;
    'search: while at < bytes.len() {
        if bytes[at] != b'<' {
            at += 1;
            continue;
        }
        for name_end in tag_name_ends(body, at, "ContentProtection", true) {
            if !body.is_char_boundary(name_end) || word(body[name_end..].chars().next()) {
                continue;
            }
            // `[^>]*` reaches at most the next `>`; the regex backtracks
            // from the furthest start of `schemeIdUri`.
            let limit = bytes[name_end..]
                .iter()
                .position(|&byte| byte == b'>')
                .map_or(bytes.len(), |offset| name_end + offset);
            let matched = (name_end..=limit)
                .rev()
                .filter(|&start| body.is_char_boundary(start))
                .find_map(|start| scheme_at(body, start));
            if let Some((value, end)) = matched {
                found.push(value.to_lowercase());
                at = end;
                continue 'search;
            }
        }
        at += 1;
    }
    found
}

/// Android's `abemaDashFormatClassification`: which DRM systems' public
/// scheme identifiers a protected MPD names. Unknown values never leave.
#[export]
pub fn abema_dash_format_classification(status: i32, body: String) -> AbemaManifestClass {
    let original = abema_dash_classification(status, body.clone());
    if original != Class::DashProtectionMarkers {
        return original;
    }
    let schemes = schemes(&body);
    let mut recognized: Vec<Class> = Vec::new();
    for scheme in &schemes {
        let class = match scheme.as_str() {
            "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" => Class::DashWidevineMarkers,
            "urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95" => Class::DashPlayreadyMarkers,
            "urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e" => Class::DashClearkeyMarkers,
            "urn:uuid:5e629af5-38da-4063-8977-97ffbd9902d4" => Class::DashMarlinMarkers,
            _ => continue,
        };
        if !recognized.contains(&class) {
            recognized.push(class);
        }
    }
    match recognized.as_slice() {
        [_, _, ..] => Class::DashMultipleDrmMarkers,
        [one] => *one,
        [] if schemes
            .iter()
            .any(|scheme| scheme == "urn:mpeg:dash:mp4protection:2011") =>
        {
            Class::DashCommonEncryptionMarkers
        }
        [] => original,
    }
}

/// Kotlin's `Char.isWhitespace`: Unicode white space without U+0085, and the
/// four separators U+001C to U+001F.
fn kotlin_space(character: char) -> bool {
    (character.is_whitespace() && character != '\u{85}')
        || ('\u{1c}'..='\u{1f}').contains(&character)
}

/// The playlist's non-blank lines, trimmed, after a byte-order mark; lines
/// end at CR LF, LF or CR.
fn hls_lines(body: &str) -> Vec<&str> {
    let body = body.strip_prefix('\u{feff}').unwrap_or(body);
    body.split('\n')
        .flat_map(|line| line.split('\r'))
        .map(|line| line.trim_matches(kotlin_space))
        .filter(|line| !line.is_empty())
        .collect()
}

/// Android's `abemaHlsClassification`: a playlist starting `#EXTM3U`, its key
/// markers (ABEMA's own license scheme, or any key but `METHOD=NONE`), and
/// whether it is a master or media playlist.
#[export]
pub fn abema_hls_classification(status: i32, body: String) -> AbemaManifestClass {
    if status != 200 {
        return Class::HttpRejected;
    }
    let lines = hls_lines(&body);
    if lines.first() != Some(&"#EXTM3U") {
        return Class::InvalidResponse;
    }
    let keys: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|line| line.starts_with("#EXT-X-KEY:") || line.starts_with("#EXT-X-SESSION-KEY:"))
        .collect();
    if keys.iter().any(|key| key.contains("abematv-license://")) {
        Class::HlsAbemaKeyMarkers
    } else if keys.iter().any(|key| *key != "#EXT-X-KEY:METHOD=NONE") {
        Class::HlsProtectionMarkers
    } else if lines
        .iter()
        .any(|line| line.starts_with("#EXT-X-STREAM-INF:"))
    {
        Class::HlsMasterMarkers
    } else if lines.iter().any(|line| line.starts_with("#EXTINF:")) {
        Class::HlsMediaMarkers
    } else {
        Class::InvalidResponse
    }
}

/// The line after a master playlist's first `#EXT-X-STREAM-INF`, unless it
/// is a tag (Android's `abemaFirstHlsVariant`). The host resolves it against
/// the master's URL and checks it is allowed.
#[export]
pub fn abema_first_hls_variant(body: String) -> Option<String> {
    if abema_hls_classification(200, body.clone()) != Class::HlsMasterMarkers {
        return None;
    }
    let lines = hls_lines(&body);
    let index = lines
        .iter()
        .position(|line| line.starts_with("#EXT-X-STREAM-INF:"))?;
    let next = lines.get(index + 1)?;
    (!next.starts_with('#')).then(|| (*next).to_owned())
}

/// Which of a channel's advertised playback URLs to read.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaPlaybackFormat {
    Dash,
    Hls,
}

/// The longest channel list the probe reads (Android's `AccessProbeHttp`).
const NEWS_CHANNELS_BYTES: usize = 1024 * 1024;

/// The `abema-news` channels' advertised `playback` URLs in `format`, in the
/// list's order: `None` for a listed channel without that URL as a string.
/// Refused when the body is not a JSON object with a `channels` array.
/// Entries that are not objects are skipped. The host checks the URLs.
#[export]
pub fn abema_news_playback_urls(
    body_text: String,
    format: AbemaPlaybackFormat,
) -> Result<Vec<Option<String>>, AbemaResponseError> {
    let invalid = AbemaResponseError::InvalidResponse;
    let root = json::object(&body_text, NEWS_CHANNELS_BYTES).ok_or(invalid)?;
    let channels = root
        .get("channels")
        .and_then(Value::as_array)
        .ok_or(invalid)?;
    let key = match format {
        AbemaPlaybackFormat::Dash => "dash",
        AbemaPlaybackFormat::Hls => "hls",
    };
    Ok(channels
        .iter()
        .filter_map(Value::as_object)
        .filter(|channel| json::string(channel, "id") == Some("abema-news"))
        .map(|channel| {
            channel
                .get("playback")
                .and_then(Value::as_object)
                .and_then(|playback| json::string(playback, key))
                .map(str::to_owned)
        })
        .collect())
}
