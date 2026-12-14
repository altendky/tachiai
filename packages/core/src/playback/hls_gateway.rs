//! The addresses of an HLS playlist that a host serves to its player itself
//! (#1624): the app's own gateway ([`super::live_gateway_playlist`]). It only
//! works while every address the player would request is the server's: one left
//! as it was would be requested directly, unchecked and off the feed's route.
//!
//! So no line is passed on as the provider wrote it. Each is read once
//! ([`hls_line`]) and written anew from what was read: only tags and attributes
//! known here, with at most one address, whose place is known. Of the rest,
//! what a player may ignore is left out, and what changes how the segments are
//! read ends the playlist. So does an advertisement the player would have to
//! load: leaving it out and playing on would remove it. The finished playlist is then searched for an
//! address that is not the host's, without relying on that reading.
//!
//! Whether a feed may have keys at all ([`HlsKeys`]) is decided before.
//! References are the provider's: never log them.

use std::collections::HashSet;

use super::hls_admission::hls_lines;
use crate::export;
use crate::provider::kotlin_space;

/// The bytes of an AES-128 key.
const KEY_BYTES: i32 = 16;

const START: [&str; 2] = ["TIME-OFFSET", "PRECISE"];
/// `HDCP-LEVEL` and `ALLOWED-CPC` are the provider's rules for which outputs
/// and devices may play a variant, so the player must see them.
const VARIANT: [&str; 15] = [
    "BANDWIDTH",
    "AVERAGE-BANDWIDTH",
    "SCORE",
    "CODECS",
    "SUPPLEMENTAL-CODECS",
    "RESOLUTION",
    "FRAME-RATE",
    "VIDEO-RANGE",
    "HDCP-LEVEL",
    "ALLOWED-CPC",
    "STABLE-VARIANT-ID",
    "AUDIO",
    "VIDEO",
    "SUBTITLES",
    "CLOSED-CAPTIONS",
];
const RENDITION: [&str; 15] = [
    "TYPE",
    "URI",
    "GROUP-ID",
    "LANGUAGE",
    "ASSOC-LANGUAGE",
    "NAME",
    "STABLE-RENDITION-ID",
    "DEFAULT",
    "AUTOSELECT",
    "FORCED",
    "INSTREAM-ID",
    "BIT-DEPTH",
    "SAMPLE-RATE",
    "CHARACTERISTICS",
    "CHANNELS",
];

/// The encryption a feed's own gateway serves.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HlsKeys {
    /// None: an encrypted playlist ends the feed.
    Refused,
    /// Whole segments in AES-128, with keys the provider gives for the asking.
    /// Every other scheme is refused, protected media (FairPlay) among them.
    Aes128,
}

/// The length of the key an [`HlsKeys::Aes128`] feed's provider must answer
/// with; anything else is no key. A key only passes through memory to the
/// player: never log, keep or derive one.
#[export]
pub fn hls_key_bytes() -> i32 {
    KEY_BYTES
}

/// What a playlist's addresses lead to.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HlsReferenceKind {
    /// Media playlists: the playlist is a multivariant one.
    Playlists,
    /// Media segments, their initialization and their keys.
    Segments,
}

/// A playlist's addresses, in order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HlsReferences {
    pub kind: HlsReferenceKind,
    /// As written, trimmed. Never log them.
    pub references: Vec<String>,
}

/// What an address is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum HlsAddress {
    /// On a line of its own: a segment or a variant's playlist.
    Own,
    /// The initialization of the segments after it.
    Map,
    /// The key of the segments after it.
    Key,
    /// The playlist of separate sound or another picture.
    Rendition,
    /// The playlist of subtitles.
    Subtitles,
}

/// A playlist's line, as it is written for the player.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum HlsLine<'a> {
    Plain(String),
    /// `address` stands between `before` and `after`.
    Address {
        of: HlsAddress,
        before: String,
        address: &'a str,
        after: String,
    },
    /// A comment, or a tag the player is not given, as if it did not know it.
    LeftOut,
}

impl HlsLine<'_> {
    pub(super) fn address_of(&self) -> Option<HlsAddress> {
        match self {
            Self::Address { of, .. } => Some(*of),
            Self::Plain(_) | Self::LeftOut => None,
        }
    }

    /// The line with its own address, or with `address` for it.
    pub(super) fn written(&self, address: Option<&str>) -> Option<String> {
        match self {
            Self::Plain(line) => Some(line.clone()),
            Self::Address {
                before,
                address: own,
                after,
                ..
            } => Some(format!("{before}{}{after}", address.unwrap_or(own))),
            Self::LeftOut => None,
        }
    }
}

/// A tag's attributes, their values as written; none when they cannot be told
/// apart for certain, or one is named twice.
pub(super) fn attributes(list: &str) -> Option<Vec<(&str, &str)>> {
    let mut quoted = false;
    let mut found: Vec<(&str, &str)> = Vec::new();
    for attribute in list.split(|c| {
        quoted ^= c == '"';
        c == ',' && !quoted
    }) {
        let attribute = attribute.trim_matches(kotlin_space);
        if attribute.is_empty() {
            continue;
        }
        let (name, value) = attribute.split_once('=')?;
        let name = name.trim_matches(kotlin_space);
        let value = value.trim_matches(kotlin_space);
        let plain = unquoted(value).unwrap_or(value);
        if name.is_empty()
            || value.is_empty()
            || name.contains('"')
            || plain.contains('"')
            || found.iter().any(|(known, _)| *known == name)
        {
            return None;
        }
        found.push((name, value));
    }
    Some(found)
}

pub(super) fn unquoted(value: &str) -> Option<&str> {
    value.strip_prefix('"')?.strip_suffix('"')
}

/// A tag with these attributes, and the address in its `URI` if it has one.
fn with_attributes<'a>(
    tag: &str,
    attributes: &[(&'a str, &'a str)],
    of: HlsAddress,
) -> Option<HlsLine<'a>> {
    let write = |attributes: &[(&str, &str)]| {
        attributes
            .iter()
            .map(|(name, value)| match *name {
                "NAME" => format!("NAME={}", name_without_addresses(value)),
                name => format!("{name}={value}"),
            })
            .collect::<Vec<_>>()
            .join(",")
    };
    let Some(at) = attributes.iter().position(|(name, _)| *name == "URI") else {
        return Some(HlsLine::Plain(format!("{tag}:{}", write(attributes))));
    };
    let address = unquoted(attributes[at].1).filter(|address| !address.is_empty())?;
    let separator = |needed: bool| if needed { "," } else { "" };
    Some(HlsLine::Address {
        of,
        before: format!(
            "{tag}:{}{}URI=\"",
            write(&attributes[..at]),
            separator(at > 0)
        ),
        address,
        after: format!(
            "\"{}{}",
            separator(at + 1 < attributes.len()),
            write(&attributes[at + 1..])
        ),
    })
}

/// How the segments after it are encrypted: not at all, or whole in AES-128
/// with a key to be asked for.
fn key<'a>(tag: &str, list: &'a str) -> Option<HlsLine<'a>> {
    let found = attributes(list)?;
    let value = |name| {
        found
            .iter()
            .find(|(known, _)| *known == name)
            .map(|(_, value)| *value)
    };
    let vector = |value: &str| {
        value
            .strip_prefix("0x")
            .or_else(|| value.strip_prefix("0X"))
            .is_some_and(|digits| {
                (1..=32).contains(&digits.len())
                    && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
    };
    let served = match value("METHOD")? {
        "NONE" => found.len() == 1,
        "AES-128" => {
            value("URI").is_some()
                && value("IV").is_none_or(vector)
                && value("KEYFORMAT").is_none_or(|format| format == "\"identity\"")
                && found.iter().all(|(name, _)| {
                    ["METHOD", "URI", "IV", "KEYFORMAT", "KEYFORMATVERSIONS"].contains(name)
                })
        }
        _ => false,
    };
    served
        .then(|| with_attributes(tag, &found, HlsAddress::Key))
        .flatten()
}

fn number(value: &str) -> bool {
    let digits = value.bytes().filter(u8::is_ascii_digit).count();
    let points = value.bytes().filter(|byte| *byte == b'.').count();
    digits > 0 && points <= 1 && digits + points == value.len()
}

fn date(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || b"TtZz:+-. ".contains(&byte))
}

/// A rendition's `NAME` without the words that could be an address. It is for
/// people, and the player only needs it to tell renditions apart.
fn name_without_addresses(value: &str) -> String {
    let words = unquoted(value).unwrap_or(value).split(' ');
    let kept: Vec<&str> = words.filter(|word| !word.contains("//")).collect();
    format!("\"{}\"", kept.join(" "))
}

/// Whether a date range has the player load something to play in between (an
/// interstitial), or beforehand for that, which is how an advertisement outside
/// the stream comes. One in the stream is among its segments, and its date
/// range only marks it.
fn interstitial(list: &str) -> bool {
    const CLASSES: [&str; 2] = ["com.apple.hls.interstitial", "com.apple.hls.preload"];
    attributes(list).map_or_else(
        || {
            ["X-ASSET-", "X-URI"]
                .iter()
                .chain(&CLASSES)
                .any(|sign| list.contains(sign))
        },
        |found| {
            found.iter().any(|(name, value)| {
                name.starts_with("X-ASSET-")
                    || *name == "X-URI"
                    || (*name == "CLASS"
                        && unquoted(value).is_some_and(|class| CLASSES.contains(&class)))
            })
        },
    )
}

/// Reads one of [`hls_lines`]; none when the playlist must not be served.
pub(super) fn hls_line(line: &str) -> Option<HlsLine<'_>> {
    if !line.starts_with('#') {
        return Some(HlsLine::Address {
            of: HlsAddress::Own,
            before: String::new(),
            address: line,
            after: String::new(),
        });
    }
    let (tag, value) = line.split_once(':').map_or((line, ""), |(tag, value)| {
        (tag, value.trim_matches(kotlin_space))
    });
    let plain = |valid: bool| valid.then(|| HlsLine::Plain(format!("{tag}:{value}")));
    let only = |known: &[&str]| {
        let mut found = attributes(value)?;
        found.retain(|(name, _)| known.contains(name));
        Some(found)
    };
    match tag {
        "#EXT-X-ENDLIST"
        | "#EXT-X-DISCONTINUITY"
        | "#EXT-X-INDEPENDENT-SEGMENTS"
        | "#EXT-X-GAP" => Some(HlsLine::Plain(tag.to_owned())),
        "#EXT-X-VERSION"
        | "#EXT-X-TARGETDURATION"
        | "#EXT-X-MEDIA-SEQUENCE"
        | "#EXT-X-DISCONTINUITY-SEQUENCE" => plain(number(value)),
        "#EXT-X-PROGRAM-DATE-TIME" => plain(date(value)),
        "#EXT-X-PLAYLIST-TYPE" => plain(["VOD", "EVENT"].contains(&value)),
        "#EXTINF" => {
            // Its title is for people, and no player shows it.
            let duration = value.split(',').next()?.trim_matches(kotlin_space);
            number(duration).then(|| HlsLine::Plain(format!("{tag}:{duration},")))
        }
        "#EXT-X-START" => with_attributes(tag, &only(&START)?, HlsAddress::Own),
        "#EXT-X-STREAM-INF" => with_attributes(tag, &only(&VARIANT)?, HlsAddress::Own),
        "#EXT-X-MEDIA" => {
            let found = only(&RENDITION)?;
            let addressed = found.iter().any(|(name, _)| *name == "URI");
            let kind = found.iter().find(|(name, _)| *name == "TYPE")?.1;
            let of = match kind {
                "SUBTITLES" => HlsAddress::Subtitles,
                "AUDIO" | "VIDEO" => HlsAddress::Rendition,
                _ if addressed => return None,
                _ => HlsAddress::Rendition,
            };
            with_attributes(tag, &found, of)
        }
        "#EXT-X-KEY" => key(tag, value),
        "#EXT-X-MAP" => {
            // A part of a file cannot be asked for.
            let found = attributes(value)?;
            (found.len() == 1 && found[0].0 == "URI")
                .then(|| with_attributes(tag, &found, HlsAddress::Map))
                .flatten()
        }
        "#EXT-X-DATERANGE" => (!interstitial(value)).then_some(HlsLine::LeftOut),
        // Without these the segments would be read wrongly.
        "#EXT-X-BYTERANGE"
        | "#EXT-X-DEFINE"
        | "#EXT-X-I-FRAMES-ONLY"
        | "#EXT-X-PART"
        | "#EXT-X-PRELOAD-HINT"
        | "#EXT-X-SKIP" => None,
        _ if line.starts_with("#EXTM3U") => Some(HlsLine::Plain("#EXTM3U".to_owned())),
        _ => Some(HlsLine::LeftOut),
    }
}

fn read(text: &str) -> Option<Vec<HlsLine<'_>>> {
    if !text.starts_with("#EXTM3U") {
        return None;
    }
    hls_lines(text).into_iter().map(hls_line).collect()
}

/// The addresses a player would request from a playlist, for the host to
/// replace with its own ([`hls_replace_references`]); none for a playlist the
/// host must not serve: not one, encrypted in another way than
/// [`HlsKeys::Aes128`], without an address, with an advertisement the player
/// would have to load, or with a tag it needs and the host cannot serve.
#[export]
pub fn hls_playlist_references(text: String) -> Option<HlsReferences> {
    let lines = read(&text)?;
    let references: Vec<String> = lines
        .iter()
        .filter_map(|line| match line {
            HlsLine::Address { address, .. } => Some((*address).to_owned()),
            HlsLine::Plain(_) | HlsLine::LeftOut => None,
        })
        .collect();
    let playlists = lines.iter().any(|line| match line {
        HlsLine::Plain(line) => line.starts_with("#EXT-X-STREAM-INF:"),
        line => line.address_of() == Some(HlsAddress::Rendition),
    });
    (!references.is_empty()).then_some(HlsReferences {
        kind: if playlists {
            HlsReferenceKind::Playlists
        } else {
            HlsReferenceKind::Segments
        },
        references,
    })
}

/// The playlist with its addresses replaced in order, for the player: with
/// nothing but the tags and attributes it needs. None unless there is exactly
/// one address, a single line that is neither blank nor a tag and has no
/// quotes, for each; and none if any address but those is left in it.
#[export]
pub fn hls_replace_references(text: String, addresses: Vec<String>) -> Option<String> {
    let lines = read(&text)?;
    let usable = |address: &String| {
        !address.starts_with('#')
            && !address.contains('"')
            && hls_lines(address) == [address.as_str()]
    };
    let wanted = lines
        .iter()
        .filter(|line| line.address_of().is_some())
        .count();
    if wanted == 0 || wanted != addresses.len() || !addresses.iter().all(usable) {
        return None;
    }
    let mut next = addresses.iter();
    let mut out = String::with_capacity(text.len());
    for line in &lines {
        let address = match line.address_of() {
            Some(_) => Some(next.next()?.as_str()),
            None => None,
        };
        if let Some(line) = line.written(address) {
            out.push_str(&line);
            out.push('\n');
        }
    }
    only_addresses(&out, &addresses).then_some(out)
}

/// Whether a finished playlist names no address but `addresses`. It is the
/// last barrier, so it looks at the text alone: at every line that is no tag,
/// every `URI` and everything with a scheme.
fn only_addresses(served: &str, addresses: &[String]) -> bool {
    let own: HashSet<&str> = addresses.iter().map(String::as_str).collect();
    served.split(['\n', '\r']).all(|line| {
        if !line.starts_with('#') {
            return line.is_empty() || own.contains(line);
        }
        let mut before = "";
        line.split('"').enumerate().all(|(at, part)| {
            let quoted = at % 2 == 1;
            let named = quoted && before.to_ascii_uppercase().contains("URI");
            before = part;
            if quoted {
                own.contains(part) || !(named || part.contains("//"))
            } else {
                !part.contains("//")
            }
        })
    })
}

#[cfg(test)]
mod tests {
    use super::super::live_gateway::{LiveGatewayPlaylist, live_gateway_playlist};
    use super::*;

    #[test]
    fn the_last_barrier_needs_no_reading() {
        let own = ["http://127.0.0.1/a".to_owned()];
        for (line, passes) in [
            ("http://127.0.0.1/a", true),
            ("http://127.0.0.1/b", false),
            ("seg.ts", false),
            ("#EXT-X-KEY:METHOD=AES-128,URI=\"http://127.0.0.1/a\"", true),
            ("#EXT-X-KEY:METHOD=AES-128,URI=\"key\"", false),
            ("#EXT-X-KEY:METHOD=AES-128,uri = \"key\"", false),
            ("#EXT-X-FUTURE:https://provider.example/a", false),
            ("#EXT-X-FUTURE:X=\"https://provider.example/a\"", false),
            ("#EXT-X-FUTURE:X=\"//provider.example/a\"", false),
            ("#EXT-X-MEDIA:NAME=\"a/b\",URI=\"http://127.0.0.1/a\"", true),
        ] {
            assert_eq!(
                only_addresses(&format!("#EXTM3U\n{line}\n"), &own),
                passes,
                "{line}"
            );
        }
    }

    /// Whatever tag an address is in and however it is written, the player is
    /// either given nothing or only the host's.
    #[test]
    fn no_spelling_passes_the_providers_address() {
        const PROVIDER: &str = "https://provider.example/a";
        let own = "http://127.0.0.1/own";
        let forms = [
            "{}",
            " {}",
            "\"{}\"",
            "URI=\"{}\"",
            "URI = \"{}\"",
            "URI= \"{}\"",
            "URI =\"{}\"",
            "\tURI\t=\t\"{}\"\t",
            "URI={}",
            "URI='{}'",
            "uri=\"{}\"",
            "X-URI=\"{}\"",
            "SERVER-URI=\"{}\"",
            "X-ASSET-URI =\"{}\"",
            "NAME=\"{}\"",
            "NAME=\"a {} b\"",
            "LANGUAGE=\"{}\"",
            "KEYFORMATVERSIONS=URI=\"X\",URI=\"{}\"",
            "URI=\"X\",URI=\"{}\"",
            "URI=\"{}\",URI=\"X\"",
            "BYTERANGE=\"8@0\", URI=\"{}\"",
            "X=\"a,URI=\"{}\"",
            "X=\"a\"URI=\"{}\"",
            "X=\"URI=\",URI=\"{}\"",
            "URI=\"\"{}\"\"",
            "URI=\"{}",
            "URI=\"\",X={}",
            ",,URI=\"{}\",,",
        ];
        let tags = [
            "#",
            "#EXTM3U",
            "#EXTINF:1.0,",
            "#EXTINF:",
            "#EXT-X-KEY:METHOD=AES-128,",
            "#EXT-X-KEY:",
            "#EXT-X-KEY :METHOD=AES-128,",
            "#EXT-X-SESSION-KEY:METHOD=AES-128,",
            "#EXT-X-MAP:",
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",",
            "#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,",
            "#EXT-X-MEDIA:",
            "#EXT-X-STREAM-INF:BANDWIDTH=1,",
            "#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,",
            "#EXT-X-DATERANGE:ID=\"a\",",
            "#EXT-X-START:TIME-OFFSET=0,",
            "#EXT-X-VERSION:",
            "#EXT-X-TARGETDURATION:",
            "#EXT-X-MEDIA-SEQUENCE:",
            "#EXT-X-DISCONTINUITY-SEQUENCE:",
            "#EXT-X-PLAYLIST-TYPE:",
            "#EXT-X-PROGRAM-DATE-TIME:",
            "#EXT-X-DISCONTINUITY:",
            "#EXT-X-ENDLIST:",
            "#EXT-X-GAP:",
            "#EXT-X-PART:DURATION=1,",
            "#EXT-X-PRELOAD-HINT:TYPE=PART,",
            "#EXT-X-RENDITION-REPORT:",
            "#EXT-X-SESSION-DATA:DATA-ID=\"a\",",
            "#EXT-X-CONTENT-STEERING:",
            "#EXT-X-TWITCH-PREFETCH:",
            "#EXT-X-FUTURE:",
            "#EXT-X-FUTURE",
        ];
        let mut served = 0;
        for tag in tags {
            for form in forms {
                let line = format!("{tag}{}", form.replace("{}", PROVIDER));
                for text in [
                    format!("#EXTM3U\n{line}\n#EXTINF:1,\na.ts\n"),
                    format!("#EXTM3U\n#EXTINF:1,\na.ts\n{line}\n"),
                    format!("#EXTM3U\n{line}\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8\n"),
                ] {
                    for keys in [HlsKeys::Refused, HlsKeys::Aes128] {
                        let (LiveGatewayPlaylist::Segments {
                            text, references, ..
                        }
                        | LiveGatewayPlaylist::Renditions {
                            text, references, ..
                        }) = live_gateway_playlist(text.clone(), keys)
                        else {
                            continue;
                        };
                        let own = vec![own.to_owned(); references.len()];
                        let Some(text) = hls_replace_references(text, own) else {
                            continue;
                        };
                        assert!(!text.contains("provider.example"), "{line}: {text}");
                        served += 1;
                    }
                }
            }
        }
        assert!(served > 1_000, "{served}");
    }
}
