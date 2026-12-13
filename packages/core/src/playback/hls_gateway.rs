//! The addresses of an HLS playlist that a host serves to its player itself
//! (#1624): the app's own gateway ([`super::live_gateway_playlist`]). It only
//! works while every address the player would request is the server's: one left
//! as it was would be requested directly, unchecked and off the feed's route. A
//! playlist with an address anywhere but on a line of its own or in an
//! `#EXT-X-MAP` of a whole file is refused rather than half replaced.
//!
//! References are the provider's: never log them.

use super::hls_admission::{HlsPlaylistAdmission, hls_lines, hls_playlist_admission};
use crate::export;

/// Tags whose addresses, ranges, variables or encryption the replacement does
/// not handle, besides any tag with a `URI` attribute.
const UNSUPPORTED: [&str; 7] = [
    "#EXT-X-KEY:",
    "#EXT-X-SESSION-KEY:",
    "#EXT-X-BYTERANGE:",
    "#EXT-X-DEFINE:",
    "#EXT-X-CONTENT-STEERING:",
    "#EXT-X-PART:",
    "#EXT-X-PRELOAD-HINT:",
];
/// The initialization of the segments after it.
const MAP: &str = "#EXT-X-MAP:";
/// Attributes of `#EXT-X-DATERANGE` that AVPlayer loads an interstitial from.
const INTERSTITIAL: [&str; 2] = ["X-ASSET-URI=", "X-ASSET-LIST="];

/// What a playlist's addresses lead to.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HlsReferenceKind {
    /// Media playlists: the playlist is a multivariant one.
    Playlists,
    /// Media segments and their initialization.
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

/// The address of an `#EXT-X-MAP` that names a whole file.
pub(super) fn map_reference(line: &str) -> Option<&str> {
    line.strip_prefix(MAP)?
        .strip_prefix("URI=\"")?
        .strip_suffix('"')
        .filter(|address| !address.is_empty() && !address.contains('"'))
}

/// The address a line has the player request.
pub(super) fn reference(line: &str) -> Option<&str> {
    if line.starts_with('#') {
        map_reference(line)
    } else {
        Some(line)
    }
}

fn unsupported(line: &str) -> bool {
    line.starts_with("#EXT")
        && map_reference(line).is_none()
        && (UNSUPPORTED.iter().any(|tag| line.starts_with(tag))
            || line.contains(":URI=")
            || line.contains(",URI=")
            || (line.starts_with("#EXT-X-DATERANGE:")
                && INTERSTITIAL.iter().any(|name| line.contains(name))))
}

/// The addresses a player would request from a playlist, for the host to
/// replace with its own ([`hls_replace_references`]); none for a playlist the
/// host must not serve: not one, encrypted or with any key tag, without an
/// address, or with an address the replacement would miss.
#[export]
pub fn hls_playlist_references(text: String) -> Option<HlsReferences> {
    let lines = hls_lines(&text);
    if lines.iter().any(|line| unsupported(line)) {
        return None;
    }
    let references: Vec<String> = lines
        .iter()
        .filter_map(|line| reference(line))
        .map(str::to_owned)
        .collect();
    let kind = if lines
        .iter()
        .any(|line| line.starts_with("#EXT-X-STREAM-INF:"))
    {
        HlsReferenceKind::Playlists
    } else {
        HlsReferenceKind::Segments
    };
    (hls_playlist_admission(text) == HlsPlaylistAdmission::Accepted && !references.is_empty())
        .then_some(HlsReferences { kind, references })
}

/// The playlist with its addresses replaced in order, and nothing else
/// changed but its blank lines and line ends; none unless there is exactly
/// one address, a single line that is neither blank nor a tag and has no
/// quotes, for each.
#[export]
pub fn hls_replace_references(text: String, addresses: Vec<String>) -> Option<String> {
    let found = hls_playlist_references(text.clone())?;
    let usable = |address: &String| {
        !address.starts_with('#')
            && !address.contains('"')
            && hls_lines(address) == [address.as_str()]
    };
    if found.references.len() != addresses.len() || !addresses.iter().all(usable) {
        return None;
    }
    let mut next = addresses.iter();
    let mut out = String::with_capacity(text.len());
    for line in hls_lines(&text) {
        if map_reference(line).is_some() {
            out.push_str(MAP);
            out.push_str("URI=\"");
            out.push_str(next.next()?);
            out.push('"');
        } else {
            out.push_str(if line.starts_with('#') {
                line
            } else {
                next.next()?
            });
        }
        out.push('\n');
    }
    Some(out)
}
