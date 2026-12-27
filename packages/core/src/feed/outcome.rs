//! A provider's outcome as a feed failure reason (#991), ported from
//! Android's `TwitchNativeEventDispatcher`, `CachedPrototypeAbemaSession`
//! and `PrototypeTwitchSession`: a refused media request or player event,
//! and a step of Twitch's playback preparation.
//!
//! Hosts normalize their own events (Media3's or the web's media requests,
//! their account outcomes) onto these neutral values. A Twitch catalog
//! failure uses [`crate::twitch_catalog_feed_failure_reason`].

use crate::export;

use super::{
    FeedFailure, FeedFailureReason, PlayerFailureCategory, PlayerFailureEvidence,
    feed_failure_http_status,
};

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

/// Android's player sets these on each media request (manifest or segment):
/// at most 5 s to connect, then at most 10 s for each wait for bytes, the
/// response's headers and every later read of its body. A request has no
/// overall limit (#1263).
const MEDIA_CONNECT_MS: i32 = 5_000;
const MEDIA_READ_MS: i32 = 10_000;
/// Android's player keeps a segment's whole response in memory up to this
/// size, 32 MiB.
const MEDIA_RESPONSE_BYTES: i32 = 32 * 1024 * 1024;

/// The time and size limits for one media request, ABEMA's or Twitch's. A
/// request that runs out of time failed without a usable answer:
/// [`ProviderMediaEvent::RequestFailed`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct MediaRequestLimits {
    /// Connecting, for a host that can time it apart (Android).
    pub connect_ms: i32,
    /// Each wait for bytes once connected, for a host that can time it
    /// apart (Android).
    pub read_ms: i32,
    /// From sending the request to its response headers, for a host that
    /// cannot see connecting (a browser): the longest Android waits for
    /// them, connecting and then one read.
    pub headers_ms: i32,
    /// The longest the body may go without new bytes once its headers have
    /// arrived: one read.
    pub stall_ms: i32,
    /// The most bytes one response may carry: a media segment or
    /// initialization file. A response is refused once its requested byte
    /// range, its declared length or the bytes received are more than its
    /// kind's limit: this one, or `manifest_bytes` (#1357).
    pub response_bytes: i32,
    /// The most bytes a manifest response may carry: a DASH manifest or an
    /// HLS playlist alike, as Android's players load both
    /// ([`crate::dash_manifest_limits`]' bytes, #1357).
    pub manifest_bytes: i32,
}

/// The time and size limits for one media request.
#[export]
pub fn media_request_limits() -> MediaRequestLimits {
    MediaRequestLimits {
        connect_ms: MEDIA_CONNECT_MS,
        read_ms: MEDIA_READ_MS,
        headers_ms: MEDIA_CONNECT_MS + MEDIA_READ_MS,
        stall_ms: MEDIA_READ_MS,
        response_bytes: MEDIA_RESPONSE_BYTES,
        manifest_bytes: crate::dash_manifest_limits().bytes,
    }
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

/// How one of ABEMA's setup requests ended for a feed's preparation (the
/// guest, profile, media-token, program, playback-resource, region, channel
/// or slot read): Android's cached helper and the web/desktop guest (#1185).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSetupRequest {
    /// The request failed before any HTTP answer.
    NoAnswer,
    /// ABEMA answered with this HTTP status.
    Answered { http_status: i32 },
}

/// The media event for an ABEMA setup request, or `None` when it gives no
/// reason: a request without an answer failed; any HTTP status (100 to 599)
/// but 200 is a refusal, for [`provider_media_failure_reason`] with that
/// status. A 200 and a status outside 100 to 599 give none.
#[export]
pub fn abema_setup_request_event(request: AbemaSetupRequest) -> Option<ProviderMediaEvent> {
    match request {
        AbemaSetupRequest::NoAnswer => Some(ProviderMediaEvent::RequestFailed),
        AbemaSetupRequest::Answered { http_status }
            if http_status != 200 && (100..=599).contains(&http_status) =>
        {
            Some(ProviderMediaEvent::HttpRejected)
        }
        AbemaSetupRequest::Answered { .. } => None,
    }
}

/// How an ABEMA feed's provider refused its preparation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaPreparationRefusal {
    /// The bootstrap phase Android's cached helper reports
    /// (`SLOT_NOT_STARTED`, `CHANNEL_UNAVAILABLE`, `REPLAY_FREE`, ...).
    Phase {
        phase: String,
    },
    /// The core's refusals of a provider answer (the browser's guest):
    /// ABEMA is not opening the channel for viewing
    /// ([`crate::AbemaSourceRefusal::ChannelClosed`]), the channel is
    /// DRM-protected (`ChannelDrm`), or the content is otherwise restricted
    /// (`Ineligible`).
    ChannelClosed,
    ChannelDrm,
    Ineligible,
    /// The broadcast slot has not started (the core's slot plan).
    NotStarted,
    /// The content is not free to this viewer
    /// ([`crate::AbemaSourceRefusal::NotFree`], #1753).
    NotFree,
    /// The content's viewing window has closed
    /// ([`crate::AbemaSourceRefusal::WindowClosed`]).
    WindowClosed,
    /// The core refused ABEMA's region page ([`crate::abema_region`]).
    RegionRefused,
}

/// What ended an ABEMA feed's provider preparation: Android's cached helper
/// and the browser's guest report the same evidence (#1498).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaBootstrapFailureInput {
    /// The preparation's own time ran out (the helper's `TIMER_EXPIRED`,
    /// the guest's deadline).
    pub timed_out: bool,
    /// Its owner cancelled it (`OWNED_CANCELLED`, a stopped guest).
    pub cancelled: bool,
    /// How its last setup request ended, when one did.
    pub request: Option<AbemaSetupRequest>,
    /// The provider's refusal, when it refused.
    pub refusal: Option<AbemaPreparationRefusal>,
    /// A slot's scheduled start, kept only with a slot that has not started.
    pub scheduled_start_epoch_ms: Option<i64>,
}

/// An ABEMA feed's failure from its preparation's evidence, in order: its
/// time ran out, it was cancelled, its last setup request failed or was
/// refused (with that status), then the provider's refusal (a slot not
/// started waits for its start; a channel ABEMA isn't opening waits too; a
/// licence phase failed its licence; a source the viewer can't use is
/// unsupported media). ABEMA's refusals of a broadcast or replay say why
/// (#1753): content not free to this viewer (`SLOT_FREE`, `REPLAY_FREE`),
/// its viewing window closed (`SLOT_WINDOW`, `REPLAY_WINDOW`), a refused
/// region page (`SLOT_REGION_PAGE`, `CHANNEL_REGION_PAGE`), and ABEMA's
/// other restrictions (`SLOT_RESTRICTIONS` and the other `REPLAY_*`
/// phases). `None` when the evidence names no reason: the host keeps its own
/// fallback (Android's `CachedPrototypeAbemaSession`, the browser's guest).
/// A refused DRM channel is the preparation failure Android's fallback gives
/// it.
#[export]
pub fn abema_bootstrap_feed_failure(input: AbemaBootstrapFailureInput) -> Option<FeedFailure> {
    use FeedFailureReason as R;
    if input.timed_out {
        return Some(FeedFailure::new(R::PreparationTimeout));
    }
    if input.cancelled {
        return Some(FeedFailure::new(R::Stopped));
    }
    if let Some(request) = input.request
        && let Some(event) = abema_setup_request_event(request)
    {
        let http = match request {
            AbemaSetupRequest::Answered { http_status } => Some(http_status),
            AbemaSetupRequest::NoAnswer => None,
        };
        let reason = provider_media_failure_reason(event, http);
        return Some(FeedFailure {
            http_status: feed_failure_http_status(reason, http),
            ..FeedFailure::new(reason)
        });
    }
    let not_started = || FeedFailure {
        scheduled_start_epoch_ms: input.scheduled_start_epoch_ms,
        ..FeedFailure::new(R::NotLiveYet)
    };
    let reason = match input.refusal.as_ref()? {
        AbemaPreparationRefusal::NotStarted => return Some(not_started()),
        AbemaPreparationRefusal::Phase { phase } => match phase.as_str() {
            "SLOT_NOT_STARTED" => return Some(not_started()),
            "CHANNEL_UNAVAILABLE" => R::ChannelNotOpen,
            "SOURCE_SESSION_REQUIRED" | "SOURCE_MODE_UNSUPPORTED" => R::UnsupportedMedia,
            "SLOT_FREE" | "REPLAY_FREE" => R::AbemaNotFree,
            "SLOT_WINDOW" | "REPLAY_WINDOW" => R::AbemaWindowEnded,
            "SLOT_REGION_PAGE" | "CHANNEL_REGION_PAGE" => R::AbemaRegionRefused,
            "SLOT_RESTRICTIONS"
            | "REPLAY_RENTAL"
            | "REPLAY_PRECEDENCE"
            | "REPLAY_DEVICE"
            | "REPLAY_TRIAL"
            | "REPLAY_PARTNER"
            | "REPLAY_EXTERNAL_CONTENT"
            | "REPLAY_EXTERNAL_PROVIDER"
            | "REPLAY_AUTHORITIES"
            | "REPLAY_TERMS" => R::AbemaRestricted,
            phase if phase.starts_with("REPLAY_") || phase.starts_with("SLOT_") => {
                R::UnsupportedMedia
            }
            "LICENSE" => R::LicenseFailed,
            _ => return None,
        },
        AbemaPreparationRefusal::ChannelClosed => R::ChannelNotOpen,
        AbemaPreparationRefusal::Ineligible => R::AbemaRestricted,
        AbemaPreparationRefusal::NotFree => R::AbemaNotFree,
        AbemaPreparationRefusal::WindowClosed => R::AbemaWindowEnded,
        AbemaPreparationRefusal::RegionRefused => R::AbemaRegionRefused,
        AbemaPreparationRefusal::ChannelDrm => R::PreparationFailed,
    };
    Some(FeedFailure::new(reason))
}

/// The evidence an ABEMA page's own report of its preparation gives
/// [`abema_bootstrap_feed_failure`] (`native-bootstrap.js`'s `metadata`):
/// its `phase`, its last request's `http_status` (0 when none was answered),
/// its `failure` word and, for a slot not started, its start in epoch
/// seconds. `TIMER_EXPIRED` ran out of time, `OWNED_CANCELLED` was cancelled
/// and `FETCH_REJECTED_BEFORE_HTTP` got no answer; every other word leaves
/// it to the status and the phase.
#[export]
pub fn abema_helper_failure_input(
    phase: String,
    http_status: i32,
    failure: String,
    start_at_epoch_seconds: Option<i64>,
) -> AbemaBootstrapFailureInput {
    let request = if failure == "FETCH_REJECTED_BEFORE_HTTP" {
        Some(AbemaSetupRequest::NoAnswer)
    } else if http_status != 0 {
        Some(AbemaSetupRequest::Answered { http_status })
    } else {
        None
    };
    AbemaBootstrapFailureInput {
        timed_out: failure == "TIMER_EXPIRED",
        cancelled: failure == "OWNED_CANCELLED",
        request,
        refusal: Some(AbemaPreparationRefusal::Phase { phase }),
        scheduled_start_epoch_ms: start_at_epoch_seconds
            .and_then(|seconds| seconds.checked_mul(1000)),
    }
}

/// The state Android's cached ABEMA helper reports for its preparation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaHelperState {
    WaitingSession,
    WaitingAccount,
    WaitingSource,
    Ready,
    Working,
    Response,
    Failed,
    Stopped,
    Unavailable,
}

/// The helper's reported state; anything else, or nothing, is `Failed`.
#[export]
pub fn abema_helper_state(status: Option<String>) -> AbemaHelperState {
    use AbemaHelperState as S;
    match status.as_deref() {
        Some("WAITING_SESSION") => S::WaitingSession,
        Some("WAITING_ACCOUNT") => S::WaitingAccount,
        Some("WAITING_SOURCE") => S::WaitingSource,
        Some("READY") => S::Ready,
        Some("WORKING") => S::Working,
        Some("RESPONSE") => S::Response,
        Some("STOPPED") => S::Stopped,
        Some("UNAVAILABLE") => S::Unavailable,
        _ => S::Failed,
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
    /// A request failed before Twitch answered: a connection, timeout or
    /// TLS failure, or a refused redirect. Whatever transport evidence the
    /// host has, this is the step (#1238); the evidence decides only route
    /// recovery.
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

/// A Shaka player failure as the core's neutral event and player category,
/// as Android maps Media3's (#1372). A DRM error (Shaka category 6) is a
/// license failure; anything else is the player's. Only network errors (Shaka
/// category 1: 1002 an HTTP error, 1003 a timeout) name an I/O category;
/// Shaka's numbers mean something different from Media3's and are not passed
/// on. A live feed whose playhead fell behind the seek range fell behind the
/// live window. A license failure has no player category.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ShakaPlayerFailure {
    pub event: ProviderMediaEvent,
    pub category: Option<PlayerFailureCategory>,
}

/// A Shaka player failure (`sdk_category`, `sdk_code`) as the core's event
/// and player category.
#[export]
pub fn shaka_player_failure(
    sdk_category: Option<i32>,
    sdk_code: Option<i32>,
    behind_live_window: bool,
) -> ShakaPlayerFailure {
    use PlayerFailureCategory as P;
    if sdk_category == Some(6) {
        return ShakaPlayerFailure {
            event: ProviderMediaEvent::LicenseFailed,
            category: None,
        };
    }
    let category = if behind_live_window {
        Some(P::BehindLiveWindow)
    } else {
        sdk_category.map(|category| match (category, sdk_code) {
            (1, Some(1002)) => P::IoConnectionFailed,
            (1, Some(1003)) => P::IoConnectionTimeout,
            (1, _) => P::IoUnspecified,
            _ => P::Unspecified,
        })
    };
    ShakaPlayerFailure {
        event: ProviderMediaEvent::PlayerFailed,
        category,
    }
}

/// Shaka's category for its network errors: loading the media failed.
const SHAKA_NETWORK: i32 = 1;

/// A Shaka player failure as the player's own failure record for automatic
/// recovery (#722), as Android reads Media3's: the category the failure's
/// error names (as [`shaka_player_failure`] gives it, never behind the live
/// window, which is the playhead's and not the error's), and whether loading
/// the media failed (Shaka's network category), as Media3's source errors.
/// Shaka has no stale-manifest failure of Media3's kind, so `manifest_stale`
/// is never set. `None` for a license failure or a failure with no category.
#[export]
pub fn shaka_player_failure_evidence(
    sdk_category: Option<i32>,
    sdk_code: Option<i32>,
) -> Option<PlayerFailureEvidence> {
    let failure = shaka_player_failure(sdk_category, sdk_code, false);
    if failure.event != ProviderMediaEvent::PlayerFailed {
        return None;
    }
    Some(PlayerFailureEvidence {
        category: failure.category?,
        source_error: sdk_category == Some(SHAKA_NETWORK),
        manifest_stale: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AbemaBootstrapReadError as E, abema_bootstrap_phase_refusal};
    use FeedFailureReason as R;

    /// The reason a host shows after the page reports a bootstrap read's
    /// refusal in its own phase, as Android and the iPhone read it.
    fn reported(error: E) -> Option<FeedFailureReason> {
        let refused = abema_bootstrap_phase_refusal(error, false);
        let input = abema_helper_failure_input(refused.phase?, 0, refused.failure, None);
        abema_bootstrap_feed_failure(input).map(|failure| failure.reason)
    }

    #[test]
    fn abema_refusals_of_a_broadcast_or_replay_say_why() {
        for (error, reason) in [
            (E::SlotFree, R::AbemaNotFree),
            (E::ReplayFree, R::AbemaNotFree),
            (E::SlotWindow, R::AbemaWindowEnded),
            (E::ReplayWindow, R::AbemaWindowEnded),
            (E::SlotRestrictions, R::AbemaRestricted),
            (E::ReplayRental, R::AbemaRestricted),
            (E::ReplayPrecedence, R::AbemaRestricted),
            (E::ReplayDevice, R::AbemaRestricted),
            (E::ReplayTrial, R::AbemaRestricted),
            (E::ReplayPartner, R::AbemaRestricted),
            (E::ReplayExternalContent, R::AbemaRestricted),
            (E::ReplayExternalProvider, R::AbemaRestricted),
            (E::ReplayAuthorities, R::AbemaRestricted),
            (E::ReplayTerms, R::AbemaRestricted),
        ] {
            assert_eq!(reported(error), Some(reason), "{error:?}");
        }
    }

    #[test]
    fn a_refused_region_page_is_a_region_refusal_unless_a_request_failed() {
        for phase in ["SLOT_REGION_PAGE", "CHANNEL_REGION_PAGE"] {
            for failure in ["UNKNOWN", "RESPONSE_VALIDATION_REFUSED"] {
                let input = abema_helper_failure_input(phase.into(), 0, failure.into(), None);
                let reason = abema_bootstrap_feed_failure(input).map(|failure| failure.reason);
                assert_eq!(reason, Some(R::AbemaRegionRefused), "{phase} {failure}");
            }
            let input = abema_helper_failure_input(phase.into(), 403, "UNKNOWN".into(), None);
            let failure = abema_bootstrap_feed_failure(input).expect("a refused request");
            assert_eq!(
                (failure.reason, failure.http_status),
                (R::HttpRejected, Some(403))
            );
        }
    }
}
