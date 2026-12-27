//! An HLS playlist's admission before a player parses it (#1497), from
//! Android's `BoundedNativePlayer.kt` playlist parser and
//! `NativePlaybackBudget.kt` (`unencryptedHls`). Every player that loads an
//! HLS playlist (Android's native player, the web Twitch transport) asks
//! this for each playlist it receives, master and media alike.

use crate::export;
use crate::provider::kotlin_space;

/// Whether a player may parse a playlist.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HlsPlaylistAdmission {
    /// A playlist without encryption: parse it.
    Accepted,
    /// The text does not start with `#EXTM3U` (a byte-order mark included):
    /// the playlist is unsupported.
    NotPlaylist,
    /// It names a session key, or a key whose attributes are other than
    /// exactly `METHOD=NONE`: its encryption is unsupported.
    Encrypted,
}

/// A playlist's non-blank lines, trimmed as Kotlin's `trim`, after a
/// byte-order mark; lines end at CR LF, LF or CR.
pub(crate) fn hls_lines(body: &str) -> Vec<&str> {
    let body = body.strip_prefix('\u{feff}').unwrap_or(body);
    body.split('\n')
        .flat_map(|line| line.split('\r'))
        .map(|line| line.trim_matches(kotlin_space))
        .filter(|line| !line.is_empty())
        .collect()
}

/// Whether a trimmed playlist line asks for decryption: any
/// `#EXT-X-SESSION-KEY`, or an `#EXT-X-KEY` whose attributes, trimmed, are
/// other than `METHOD=NONE`.
pub(super) fn encrypting_line(line: &str) -> bool {
    line.starts_with("#EXT-X-SESSION-KEY:")
        || line
            .strip_prefix("#EXT-X-KEY:")
            .is_some_and(|attributes| attributes.trim_matches(kotlin_space) != "METHOD=NONE")
}

/// Whether a player may parse a playlist (the playlist's text, decoded as
/// UTF-8 with malformed bytes replaced): it must start with `#EXTM3U`, and no
/// line may ask for a key other than `METHOD=NONE`.
#[export]
pub fn hls_playlist_admission(text: String) -> HlsPlaylistAdmission {
    if !text.starts_with("#EXTM3U") {
        HlsPlaylistAdmission::NotPlaylist
    } else if hls_lines(&text).into_iter().any(encrypting_line) {
        HlsPlaylistAdmission::Encrypted
    } else {
        HlsPlaylistAdmission::Accepted
    }
}
