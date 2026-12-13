//! The addresses of an HLS playlist that a host serves to its player itself
//! (#1624). AVPlayer gives the host no say in the requests it makes, so the
//! iPhone spike puts an in-app server between it and Twitch. That only works
//! while every address the player would request is the server's: one left as
//! it was would be requested directly, unchecked and off the feed's route. A
//! playlist with an address anywhere but on a line of its own is refused
//! rather than half replaced.
//!
//! References are the provider's: never log them.

use super::hls_admission::{HlsPlaylistAdmission, hls_lines, hls_playlist_admission};
use crate::export;

/// Tags whose addresses, variables or encryption the replacement does not
/// handle, besides any tag with a `URI` attribute.
const UNSUPPORTED: [&str; 7] = [
    "#EXT-X-KEY:",
    "#EXT-X-SESSION-KEY:",
    "#EXT-X-MAP:",
    "#EXT-X-DEFINE:",
    "#EXT-X-CONTENT-STEERING:",
    "#EXT-X-PART:",
    "#EXT-X-PRELOAD-HINT:",
];
/// Attributes of `#EXT-X-DATERANGE` that AVPlayer loads an interstitial from.
const INTERSTITIAL: [&str; 2] = ["X-ASSET-URI=", "X-ASSET-LIST="];

/// What a playlist's own-line addresses lead to.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HlsReferenceKind {
    /// Media playlists: the playlist is a multivariant one.
    Playlists,
    /// Media segments.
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

fn unsupported(line: &str) -> bool {
    line.starts_with("#EXT")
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
        .filter(|line| !line.starts_with('#'))
        .map(|line| (*line).to_owned())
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
/// one address, a single line that is neither blank nor a tag, for each.
#[export]
pub fn hls_replace_references(text: String, addresses: Vec<String>) -> Option<String> {
    let found = hls_playlist_references(text.clone())?;
    let usable =
        |address: &String| !address.starts_with('#') && hls_lines(address) == [address.as_str()];
    if found.references.len() != addresses.len() || !addresses.iter().all(usable) {
        return None;
    }
    let mut next = addresses.iter();
    let mut out = String::with_capacity(text.len());
    for line in hls_lines(&text) {
        let line = if line.starts_with('#') {
            line
        } else {
            next.next()?
        };
        out.push_str(line);
        out.push('\n');
    }
    Some(out)
}
