//! Preparing a Twitch feed's source in a page (#1372): which requests a page
//! may send to Twitch's authorization and GraphQL endpoints, which step each
//! source request is, the live identity's confirmation and a live answer's
//! permission as diagnostics name it.

use crate::export;
use crate::{
    CatalogPageFailure, FeedFailureReason, StreamAvailability, TwitchLivePermission,
    TwitchLivePermissionStatus, TwitchLiveReason,
};

use super::{TwitchOauthEndpoint, twitch_oauth_url};

/// Twitch's GraphQL endpoint, as the playback access request names it.
const GQL_URL: &str = "https://gql.twitch.tv/gql";

/// Twitch's GraphQL endpoint, where playback access, seek previews and
/// Continue watching post.
#[export]
pub fn twitch_gql_url() -> String {
    GQL_URL.to_owned()
}

/// Whether a page may send `method` to `url` among Twitch's authorization and
/// GraphQL requests: `POST` to the device, token and revoke endpoints, `GET`
/// to the validate endpoint and `POST` to GraphQL, each at exactly its URL
/// (no query, port, user information or fragment). Helix requests are
/// [`twitch_helix_url_valid`](super::twitch_helix_url_valid)'s.
#[export]
pub fn twitch_api_request_admitted(method: String, url: String) -> bool {
    let oauth = |endpoint| twitch_oauth_url(endpoint) == url;
    match method.as_str() {
        "POST" => {
            oauth(TwitchOauthEndpoint::Device)
                || oauth(TwitchOauthEndpoint::Token)
                || oauth(TwitchOauthEndpoint::Revoke)
                || url == GQL_URL
        }
        "GET" => oauth(TwitchOauthEndpoint::Validate),
        _ => false,
    }
}

/// Whether a Twitch feed's preparation failure may become a retryable route
/// failure (#271; Android's `twitchPreparationNetworkFailure`): only when no
/// failure was recorded (`recorded_reason` is `None`), or when the recorded
/// one is the catalog's own bare network failure, with no HTTP status and no
/// player code. A recorded refusal keeps its own reason.
#[export]
pub fn twitch_preparation_retryable(
    recorded_reason: Option<FeedFailureReason>,
    http_status: Option<i32>,
    player_code: Option<i32>,
) -> bool {
    match recorded_reason {
        None => true,
        Some(reason) => {
            reason == FeedFailureReason::NetworkFailed
                && http_status.is_none()
                && player_code.is_none()
        }
    }
}

/// A Twitch source request's step, in order: the broadcaster's identity, its
/// live stream, playback access (GraphQL), then the identity's confirmation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchSourcePhase {
    Identity,
    Stream,
    Gql,
    Confirm,
}

/// The step of a source request to `path` after the `previous` one: GraphQL
/// is playback access, Helix streams the live stream, and any other request
/// (a user lookup) the identity, or its confirmation once playback access
/// was requested.
#[export]
pub fn twitch_source_phase(previous: Option<TwitchSourcePhase>, path: String) -> TwitchSourcePhase {
    match path.as_str() {
        "/gql" => TwitchSourcePhase::Gql,
        "/helix/streams" => TwitchSourcePhase::Stream,
        _ if previous == Some(TwitchSourcePhase::Gql) => TwitchSourcePhase::Confirm,
        _ => TwitchSourcePhase::Identity,
    }
}

/// Whether a live broadcaster still is the one its source was prepared for:
/// the user the confirmation found by login must have the ID the identity
/// request found (Android's `TwitchProviderCatalog.confirm`). Another user is
/// a missing broadcaster; `None` when confirmed.
#[export]
pub fn twitch_live_identity_confirmation(
    prepared_id: String,
    confirmed_id: String,
) -> Option<CatalogPageFailure> {
    (prepared_id != confirmed_id).then_some(CatalogPageFailure::NotFound)
}

/// Why a live channel with no stream to play fails, by its broadcaster's
/// listed availability (Android's `twitchNotLiveFailure`): a broadcaster
/// that is unavailable or expired no longer exists, a missing stream;
/// otherwise, or when the availability is unknown, the show hasn't started.
#[export]
pub fn twitch_not_live_reason(availability: Option<StreamAvailability>) -> FeedFailureReason {
    match availability {
        Some(StreamAvailability::Unavailable | StreamAvailability::Expired) => {
            FeedFailureReason::MediaNotFound
        }
        _ => FeedFailureReason::NotLiveYet,
    }
}

/// A live answer's permission as diagnostics name it: the status
/// (`not-forbidden`, `forbidden`, `unavailable`) and Twitch's own reason code
/// (`NONE`, `UNAUTHORIZED`, …), or `absent` or `other`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchLivePermissionCodes {
    pub status: String,
    pub reason: String,
}

/// A live answer's permission as diagnostics name it.
#[export]
pub fn twitch_live_permission_codes(permission: TwitchLivePermission) -> TwitchLivePermissionCodes {
    use TwitchLivePermissionStatus as S;
    use TwitchLiveReason as R;
    let status = match permission.status {
        S::NotForbidden => "not-forbidden",
        S::Forbidden => "forbidden",
        S::Unavailable => "unavailable",
    };
    let reason = match permission.reason {
        R::NoRestriction => "NONE",
        R::Unauthorized => "UNAUTHORIZED",
        R::UnauthorizedEntitlements => "UNAUTHORIZED_ENTITLEMENTS",
        R::Geoblocked => "GEOBLOCKED",
        R::ChannelRestrictedBannedUser => "CHANNEL_RESTRICTED_BANNED_USER",
        R::Absent => "absent",
        R::Other => "other",
    };
    TwitchLivePermissionCodes {
        status: status.into(),
        reason: reason.into(),
    }
}
