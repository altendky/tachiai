//! A provider's outcome as a feed failure reason (#991), ported from
//! Android's `TwitchNativeEventDispatcher`, `CachedPrototypeAbemaSession`
//! and `PrototypeTwitchSession`: a refused media request or player event,
//! and a step of Twitch's playback preparation.
//!
//! Hosts normalize their own events (Media3's or the web's media requests,
//! their account outcomes) onto these neutral values. A Twitch catalog
//! failure uses [`crate::twitch_catalog_feed_failure_reason`].

use crate::export;

use super::FeedFailureReason;

/// A media event a host observed while a provider's media prepared or
/// played.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderMediaEvent {
    /// The provider answered a media request with an HTTP refusal.
    HttpRejected,
    /// A media source outside the approved hosts was refused.
    SourceNotAllowed,
    /// A media request failed or timed out without a usable answer.
    RequestFailed,
    /// The media's encryption is not supported.
    EncryptionUnsupported,
    /// The playlist is not supported.
    PlaylistUnsupported,
    /// The media size or time limit was reached.
    LimitReached,
    /// The player failed.
    PlayerFailed,
    /// The license request was refused or failed.
    LicenseFailed,
    /// Playback stopped.
    Stopped,
}

/// The event for a media response's HTTP status (`None` when the status
/// was unreadable or outside 100 to 599): a full (200) or partial (206)
/// answer is no event; any other answer, a redirect included, is an HTTP
/// refusal (#1234).
#[export]
pub fn provider_media_response_event(http_status: Option<i32>) -> Option<ProviderMediaEvent> {
    match http_status {
        Some(200 | 206) => None,
        _ => Some(ProviderMediaEvent::HttpRejected),
    }
}

/// The feed's reason for a media event; `http_status` is the refusal's
/// status (404 is a missing stream).
#[export]
pub fn provider_media_failure_reason(
    event: ProviderMediaEvent,
    http_status: Option<i32>,
) -> FeedFailureReason {
    use FeedFailureReason as R;
    use ProviderMediaEvent as E;
    match event {
        E::HttpRejected if http_status == Some(404) => R::MediaNotFound,
        E::HttpRejected => R::HttpRejected,
        E::SourceNotAllowed => R::MediaBlocked,
        E::RequestFailed => R::NetworkFailed,
        E::EncryptionUnsupported | E::PlaylistUnsupported => R::UnsupportedMedia,
        E::LimitReached => R::PlaybackLimit,
        E::PlayerFailed => R::PlayerFailed,
        E::LicenseFailed => R::LicenseFailed,
        E::Stopped => R::Stopped,
    }
}

/// A step of a Twitch feed's playback preparation and how it ended.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchPreparationStep {
    /// No saved login.
    LoginMissing,
    /// The login expired or was replaced.
    LoginExpired,
    /// The saved login could not be read or written.
    LoginUnavailable,
    /// Twitch rejected the login.
    LoginRejected,
    /// The login's validation answered with `http_status`.
    Validate,
    /// The playback access request answered with `http_status`.
    PlaybackAccess,
    /// A request failed before Twitch answered.
    NetworkFailed,
    /// The preparation was cancelled.
    Cancelled,
    /// Cleanup of an earlier request is unconfirmed.
    CleanupUnconfirmed,
}

/// The feed's reason for a preparation step, or `None` when the step
/// succeeded (`http_status` 200) or gives no reason (no status). A
/// validation's 401 or 403 rejects the login and another status is an HTTP
/// refusal; playback access's 404 is a missing stream and another status an
/// HTTP refusal. A network failure after playback access was reached
/// (`access_reached`) is a preparation failure.
#[export]
pub fn twitch_preparation_failure_reason(
    step: TwitchPreparationStep,
    http_status: Option<i32>,
    access_reached: bool,
) -> Option<FeedFailureReason> {
    use FeedFailureReason as R;
    use TwitchPreparationStep as S;
    Some(match step {
        S::LoginMissing => R::LoginMissing,
        S::LoginExpired => R::LoginExpired,
        S::LoginUnavailable => R::LoginUnavailable,
        S::LoginRejected => R::LoginRejected,
        S::Validate => match http_status? {
            200 => return None,
            401 | 403 => R::LoginRejected,
            _ => R::HttpRejected,
        },
        S::PlaybackAccess => match http_status? {
            200 => return None,
            404 => R::MediaNotFound,
            _ => R::HttpRejected,
        },
        S::NetworkFailed if access_reached => R::PreparationFailed,
        S::NetworkFailed => R::NetworkFailed,
        S::Cancelled => R::Stopped,
        S::CleanupUnconfirmed => R::CleanupFailed,
    })
}
