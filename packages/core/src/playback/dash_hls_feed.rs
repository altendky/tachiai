//! What the app's gateway does with a live DASH feed it serves as HLS
//! (#1733): the failure for a manifest refresh, an initialization or a media
//! segment it cannot serve, and the key that decrypts an initialization's
//! segments. One key decrypts a feed's representation for as long as it
//! plays; a key that changes is not renewed. Nothing here carries a value of
//! the media, its addresses or its key.

use super::cenc::{CencError, CencTrack};
use super::dash_hls::DashHlsRefusal;
use super::live_gateway::LiveGatewayFailure;
use crate::export;

/// The failure that ends the feed when a refresh of its manifest is refused
/// ([`super::dash_hls_plan`]); none for a stale one, after which the last
/// plan is served on. A manifest over its byte limit is too large and a file
/// the provider does not admit is not admitted, as the gateway's own requests
/// fail; anything else is a manifest the gateway cannot serve, as Android's
/// player refuses one.
#[export]
pub fn dash_hls_refusal_failure(refusal: DashHlsRefusal) -> Option<LiveGatewayFailure> {
    use DashHlsRefusal as R;
    match refusal {
        R::Stale => None,
        R::TooLarge => Some(LiveGatewayFailure::TooLarge),
        R::NotAdmitted => Some(LiveGatewayFailure::NotAdmitted),
        R::Limit
        | R::Malformed
        | R::UnknownType
        | R::Periods
        | R::Unsupported
        | R::Template
        | R::Timeline => Some(LiveGatewayFailure::Unsupported),
    }
}

/// The failure that ends the feed when an initialization or a media segment
/// cannot be served clear ([`super::cenc_init_segment_clear`],
/// [`super::cenc_media_segment_decrypt`]): over the limits it is too large, an
/// unreadable one is not served, and any other protection than the one key
/// the feed holds is encryption the player cannot play.
#[export]
pub fn dash_hls_cenc_failure(error: CencError) -> LiveGatewayFailure {
    match error {
        CencError::Oversized => LiveGatewayFailure::TooLarge,
        CencError::Malformed => LiveGatewayFailure::Unsupported,
        CencError::Unsupported
        | CencError::InvalidKey
        | CencError::InvalidTracks
        | CencError::UnknownTrack => LiveGatewayFailure::Encrypted,
    }
}

/// How the segments of one initialization are served.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DashHlsInitKey {
    /// It has no protected track: its segments pass as they are.
    Clear,
    /// Its segments are decrypted with the licensed key of this key ID, a
    /// lowercase UUID. Never log it.
    Licensed { key_id: String },
    /// The feed fails.
    Refused { failure: LiveGatewayFailure },
}

/// Which key decrypts the segments of an initialization whose protected
/// tracks are `tracks` ([`super::cenc_init_segment_tracks`]), for a feed whose
/// one licence holds the keys of `licensed` (UUIDs, either case). Every
/// protected track must have the same key ID, and the licence its key. A key
/// ID the licence does not hold, as after the provider rotates its key, is
/// encryption the feed cannot play: the licence is not asked again.
#[export]
pub fn dash_hls_init_key(tracks: Vec<CencTrack>, licensed: Vec<String>) -> DashHlsInitKey {
    let refused = DashHlsInitKey::Refused {
        failure: LiveGatewayFailure::Encrypted,
    };
    let Some(first) = tracks.first() else {
        return DashHlsInitKey::Clear;
    };
    let key_id = first.key_id.to_ascii_lowercase();
    if tracks
        .iter()
        .any(|track| !track.key_id.eq_ignore_ascii_case(&key_id))
        || !licensed
            .iter()
            .any(|licensed| licensed.eq_ignore_ascii_case(&key_id))
    {
        return refused;
    }
    DashHlsInitKey::Licensed { key_id }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KID: &str = "01234567-89ab-cdef-0123-456789abcdef";
    const OTHER: &str = "fedcba98-7654-3210-fedc-ba9876543210";

    fn track(id: u32, key_id: &str) -> CencTrack {
        CencTrack {
            track_id: id,
            key_id: key_id.to_owned(),
            iv_size: 8,
            default_sample_size: 0,
        }
    }

    #[test]
    fn a_stale_manifest_leaves_the_last_plan() {
        assert_eq!(dash_hls_refusal_failure(DashHlsRefusal::Stale), None);
        assert_eq!(
            dash_hls_refusal_failure(DashHlsRefusal::Periods),
            Some(LiveGatewayFailure::Unsupported)
        );
        assert_eq!(
            dash_hls_refusal_failure(DashHlsRefusal::TooLarge),
            Some(LiveGatewayFailure::TooLarge)
        );
    }

    #[test]
    fn other_protection_is_encryption_the_feed_cannot_play() {
        assert_eq!(
            dash_hls_cenc_failure(CencError::UnknownTrack),
            LiveGatewayFailure::Encrypted
        );
        assert_eq!(
            dash_hls_cenc_failure(CencError::Malformed),
            LiveGatewayFailure::Unsupported
        );
    }

    #[test]
    fn one_licensed_key_decrypts_an_initialization() {
        assert_eq!(
            dash_hls_init_key(Vec::new(), vec![KID.to_owned()]),
            DashHlsInitKey::Clear
        );
        assert_eq!(
            dash_hls_init_key(
                vec![track(1, &KID.to_uppercase())],
                vec![OTHER.to_owned(), KID.to_owned()]
            ),
            DashHlsInitKey::Licensed {
                key_id: KID.to_owned()
            }
        );
        let refused = DashHlsInitKey::Refused {
            failure: LiveGatewayFailure::Encrypted,
        };
        // A rotated key, and tracks of two keys.
        assert_eq!(
            dash_hls_init_key(vec![track(1, OTHER)], vec![KID.to_owned()]),
            refused
        );
        assert_eq!(
            dash_hls_init_key(
                vec![track(1, KID), track(2, OTHER)],
                vec![KID.to_owned(), OTHER.to_owned()]
            ),
            refused
        );
    }
}
