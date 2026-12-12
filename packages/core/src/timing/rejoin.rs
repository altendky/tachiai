//! A retried feed rejoining a partner that played on (#737).

use super::TimingSample;
use crate::export;

/// Whether a retried feed waits to rejoin (Android's `playReadyFeeds`): its
/// partner is requested playing but not playing, ready or buffering
/// (`peer_buffering`), outside an advertisement. The host shows
/// `ViewerStatus::WaitingToRejoin` and looks again when the partner changes.
#[export]
pub fn rejoin_waits(peer: Option<TimingSample>, peer_buffering: bool) -> bool {
    peer.is_some_and(|peer| {
        peer.play_requested && !peer.playing && (peer.ready || peer_buffering) && !peer.playing_ad
    })
}

/// Whether a prepared replacement rejoins its partner now (Android's
/// `rejoin`): both ready outside an advertisement, the partner requested
/// and plainly playing, and a live replacement's position within its
/// window.
#[export]
pub fn rejoin_ready(replacement: Option<TimingSample>, peer: Option<TimingSample>) -> bool {
    let (Some(replacement), Some(peer)) = (replacement, peer) else {
        return false;
    };
    if !replacement.ready
        || replacement.playing_ad
        || !peer.ready
        || peer.playing_ad
        || !peer.playing
        || !peer.play_requested
    {
        return false;
    }
    if !replacement.sliding() {
        return true;
    }
    matches!(
        (replacement.position_ms, replacement.duration_ms),
        (Some(position), Some(duration)) if duration > 0 && (0..=duration).contains(&position)
    )
}
