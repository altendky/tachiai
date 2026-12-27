//! Feed failure reasons, their recovery actions and structured messages.

use crate::export;

/// Why a feed stopped. Each reason has one fixed English text in every
/// platform's table, pinned by the conformance vectors until the shared text
/// catalog replaces those tables.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedFailureReason {
    LoginMissing,
    LoginExpired,
    LoginUnavailable,
    LoginRejected,
    /// Before an account check gives its state; the viewer then shows the
    /// shared ABEMA account message for that state.
    AbemaAccountUnavailable,
    CatalogConnectionRequired,
    CatalogUnavailable,
    CatalogRateLimited,
    MediaNotFound,
    HttpRejected,
    NetworkFailed,
    NetworkSecurityFailed,
    /// The feed names its route; the reason's own text is the fallback when
    /// no route is known.
    RouteFailed,
    /// A playback route switch retired this feed; its pane shows progress.
    RouteSwitching,
    /// One pass through the configured routes found none working.
    RoutesExhausted,
    MediaBlocked,
    MediaApprovalRequired,
    UnsupportedMedia,
    LicenseFailed,
    PreparationTimeout,
    PreparationFailed,
    ChannelNotAiring,
    /// The provider isn't opening this channel for viewing; waiting names it.
    ChannelNotOpen,
    /// The provider says this show hasn't started; the feed waits for it.
    NotLiveYet,
    PlayerFailed,
    /// The player reached the end of a replay. Not a failure: never
    /// journaled as one and never starts automatic recovery.
    ReplayEnded,
    /// The player reached the end of a live broadcast. Not a failure.
    BroadcastEnded,
    PlaybackLimit,
    LivePositionFailed,
    LiveWindowExpired,
    OriginalPlayerNotPaused,
    CleanupFailed,
    Stopped,
    /// The feed's provider was removed from the setup (user decision
    /// 2026-12-03). No recovery action.
    ProviderRemoved,
    /// The feed's stream was removed from the setup (user decision
    /// 2026-12-03). No recovery action.
    StreamRemoved,
    /// ABEMA doesn't offer this broadcast or replay free to this viewer
    /// (#1753). No recovery action.
    AbemaNotFree,
    /// The broadcast's or replay's viewing period on ABEMA has ended (#1753).
    /// No recovery action.
    AbemaWindowEnded,
    /// ABEMA's region check did not place this connection in Japan (#1753).
    /// No recovery action.
    AbemaRegionRefused,
    /// ABEMA restricts how this broadcast or replay may be watched, in a way
    /// Tachiai doesn't play (#1753). No recovery action.
    AbemaRestricted,
}

/// A player failure, normalized by the host from its player's own error.
///
/// Decisions use only `category`. `code` is the platform player's own error
/// number, shown in the feed text as a diagnostic when present; it is never
/// interpreted, because the same number means different things to different
/// players.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PlayerFailure {
    pub category: PlayerFailureCategory,
    pub code: Option<i32>,
}

/// Neutral player failure categories. Android maps Media3's codes: 1000
/// unspecified, 1001 remote, 1002 behind the live window, 1003 timeout, 2000
/// unspecified I/O, 2001 connection failed, 2002 connection timeout; every
/// other code is `Other`.
///
/// `LiveStreamMissing` is an unspecified I/O failure whose cause is known: a
/// live stream's playlist or segment answered 404
/// ([`crate::live_stream_missing`]). Only the text tells it apart; recovery
/// takes it as `IoUnspecified` (#1639).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlayerFailureCategory {
    Unspecified,
    Remote,
    BehindLiveWindow,
    Timeout,
    IoUnspecified,
    IoConnectionFailed,
    IoConnectionTimeout,
    LiveStreamMissing,
    Other,
}

/// A route a feed's route failure names: the System network, or an imported
/// route by the user's own display name. Never an endpoint, credential,
/// profile content, proof or identity.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum FailureRoute {
    SystemNetwork,
    Imported { title: String },
}

/// The closed reason a provider startup selected no route.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderStartupFailure {
    Transport,
    ConfigurationUnavailable,
    ChoiceRequired,
    Authentication,
    Entitlement,
    Drm,
    Tls,
    Region,
    Http,
    RateLimited,
    Malformed,
    Unknown,
    Cancelled,
    Deadline,
    Revoked,
    CleanupUnconfirmed,
}

/// The provider whose startup failed, which chooses between its account and
/// catalog reasons.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedProvider {
    Abema,
    Twitch,
}

/// One feed's failure. Only closed reasons and bounded numbers, plus the
/// user's own route display names; never provider messages, exceptions,
/// response bodies or URLs.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FeedFailure {
    pub reason: FeedFailureReason,
    /// An HTTP status, 100 to 599.
    pub http_status: Option<i32>,
    pub player: Option<PlayerFailure>,
    /// A temporary provider failure before playback (for example the account
    /// check), without media evidence. It may continue an active recovery.
    pub transient_preparation: bool,
    /// A provider's scheduled start for a show that isn't live yet; only with
    /// `NotLiveYet`, 1 to [`MAX_SCHEDULED_START_EPOCH_MS`].
    pub scheduled_start_epoch_ms: Option<i64>,
    /// `RouteFailed`'s one route, or `RoutesExhausted`'s configured routes in
    /// order, distinct, at most [`MAX_FAILURE_ROUTES`]. Empty when unknown.
    pub routes: Vec<FailureRoute>,
    /// A provider startup that selected no route. Such a feed has no route
    /// session, so it offers no recovery action.
    pub startup: Option<ProviderStartupFailure>,
}

impl FeedFailure {
    /// A failure with only its reason.
    pub fn new(reason: FeedFailureReason) -> Self {
        Self {
            reason,
            http_status: None,
            player: None,
            transient_preparation: false,
            scheduled_start_epoch_ms: None,
            routes: Vec::new(),
            startup: None,
        }
    }

    /// The player failure's category, as recovery takes it.
    pub(crate) fn player_category(&self) -> Option<PlayerFailureCategory> {
        self.player.map(|player| match player.category {
            PlayerFailureCategory::LiveStreamMissing => PlayerFailureCategory::IoUnspecified,
            category => category,
        })
    }

    fn live_stream_missing(&self) -> bool {
        self.reason == FeedFailureReason::PlayerFailed
            && self
                .player
                .is_some_and(|player| player.category == PlayerFailureCategory::LiveStreamMissing)
    }
}

/// The HTTP status a failure carries, from the status of the request that
/// failed: only an HTTP refusal or a missing stream names it, and only a
/// refusal's status (100 to 599, not 200). The text shows it and the
/// recovery action reads it, so every platform keeps the same one (#1185).
#[export]
pub fn feed_failure_http_status(
    reason: FeedFailureReason,
    http_status: Option<i32>,
) -> Option<i32> {
    let named = matches!(
        reason,
        FeedFailureReason::HttpRejected | FeedFailureReason::MediaNotFound
    );
    http_status.filter(|status| named && *status != 200 && (100..=599).contains(status))
}

/// Year 5138; matches the ABEMA bootstrap's own seconds bound (< 1e11 s).
pub const MAX_SCHEDULED_START_EPOCH_MS: i64 = 99_999_999_999_000;

/// The most routes a provider configures, and so a failure names.
pub const MAX_FAILURE_ROUTES: usize = 8;

/// What a failure may name: its routes, each imported route's title in
/// UTF-16 code units, and a `NotLiveYet` scheduled start (1 to this, epoch
/// milliseconds), for a host reading a failure it did not make (#1357).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedFailureLimits {
    pub routes: i32,
    pub route_title: i32,
    pub scheduled_start_epoch_ms: i64,
}

/// What a failure may name.
#[export]
pub fn feed_failure_limits() -> FeedFailureLimits {
    FeedFailureLimits {
        routes: MAX_FAILURE_ROUTES as i32,
        route_title: crate::MAX_ROUTE_NAME as i32,
        scheduled_start_epoch_ms: MAX_SCHEDULED_START_EPOCH_MS,
    }
}

/// Every reason, in declaration order.
const FEED_FAILURE_REASONS: [FeedFailureReason; 39] = {
    use FeedFailureReason as R;
    [
        R::LoginMissing,
        R::LoginExpired,
        R::LoginUnavailable,
        R::LoginRejected,
        R::AbemaAccountUnavailable,
        R::CatalogConnectionRequired,
        R::CatalogUnavailable,
        R::CatalogRateLimited,
        R::MediaNotFound,
        R::HttpRejected,
        R::NetworkFailed,
        R::NetworkSecurityFailed,
        R::RouteFailed,
        R::RouteSwitching,
        R::RoutesExhausted,
        R::MediaBlocked,
        R::MediaApprovalRequired,
        R::UnsupportedMedia,
        R::LicenseFailed,
        R::PreparationTimeout,
        R::PreparationFailed,
        R::ChannelNotAiring,
        R::ChannelNotOpen,
        R::NotLiveYet,
        R::PlayerFailed,
        R::ReplayEnded,
        R::BroadcastEnded,
        R::PlaybackLimit,
        R::LivePositionFailed,
        R::LiveWindowExpired,
        R::OriginalPlayerNotPaused,
        R::CleanupFailed,
        R::Stopped,
        R::ProviderRemoved,
        R::StreamRemoved,
        R::AbemaNotFree,
        R::AbemaWindowEnded,
        R::AbemaRegionRefused,
        R::AbemaRestricted,
    ]
};

/// Every feed failure reason, in declaration order (#1380). Android's
/// failure journal writes a reason by this enum's name, and its collector
/// (`scripts/failure-diagnostics.py`) reads the reasons from this function's
/// conformance vector rather than from a platform's copy of the enum.
#[export]
pub fn feed_failure_reasons() -> Vec<FeedFailureReason> {
    FEED_FAILURE_REASONS.to_vec()
}

pub(crate) fn authorization_denied(status: Option<i32>) -> bool {
    matches!(status, Some(401 | 403))
}

pub(crate) fn transient_http(status: Option<i32>) -> bool {
    matches!(status, Some(408 | 429 | 500..=599))
}

/// Whether a failure satisfies the record's rules: an HTTP status in 100 to
/// 599, a scheduled start only on `NotLiveYet` and within range, and routes
/// only as `RouteFailed`'s one route or `RoutesExhausted`'s distinct list.
#[export]
pub fn feed_failure_is_valid(failure: FeedFailure) -> bool {
    let status = failure
        .http_status
        .is_none_or(|status| (100..=599).contains(&status));
    let start = failure.scheduled_start_epoch_ms.is_none_or(|start| {
        failure.reason == FeedFailureReason::NotLiveYet
            && (1..=MAX_SCHEDULED_START_EPOCH_MS).contains(&start)
    });
    let routes = &failure.routes;
    let distinct = routes
        .iter()
        .enumerate()
        .all(|(index, route)| !routes[..index].contains(route));
    let routes_valid = routes.is_empty()
        || failure.reason == FeedFailureReason::RouteFailed && routes.len() == 1
        || failure.reason == FeedFailureReason::RoutesExhausted
            && routes.len() <= MAX_FAILURE_ROUTES
            && distinct;
    status && start && routes_valid
}

/// A user's recovery action for a failed or waiting feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedRecoveryAction {
    GoLive,
    Retry,
    CheckConnection,
    PlayAgain,
    /// A waiting feed checks whether its show is live now.
    CheckNow,
}

/// The action a failed feed offers, if any.
///
/// A user-requested fresh attempt still passes normal account, route and
/// media admission. An authorization denial, a provider startup that selected
/// no route, refusal, policy, licensing and unsafe cleanup offer none.
#[export]
pub fn feed_recovery_action(failure: FeedFailure) -> Option<FeedRecoveryAction> {
    use FeedFailureReason as R;
    use PlayerFailureCategory as P;
    if authorization_denied(failure.http_status) || failure.startup.is_some() {
        return None;
    }
    match failure.reason {
        R::AbemaAccountUnavailable => Some(FeedRecoveryAction::CheckConnection),
        // Reopening the stream; an ended replay starts again from its beginning.
        R::ReplayEnded => Some(FeedRecoveryAction::PlayAgain),
        R::BroadcastEnded => Some(FeedRecoveryAction::Retry),
        R::NotLiveYet => Some(FeedRecoveryAction::CheckNow),
        R::LiveWindowExpired => Some(FeedRecoveryAction::GoLive),
        R::PlayerFailed => match failure.player_category() {
            Some(P::BehindLiveWindow) => Some(FeedRecoveryAction::GoLive),
            None
            | Some(
                P::Unspecified
                | P::Remote
                | P::Timeout
                | P::IoUnspecified
                | P::IoConnectionFailed
                | P::IoConnectionTimeout
                | P::LiveStreamMissing,
            ) => Some(FeedRecoveryAction::Retry),
            Some(P::Other) => None,
        },
        R::NetworkFailed
        | R::NetworkSecurityFailed
        | R::PreparationTimeout
        | R::LivePositionFailed
        | R::MediaNotFound
        | R::CatalogRateLimited
        | R::ChannelNotAiring
        | R::ChannelNotOpen
        | R::RouteSwitching
        | R::RoutesExhausted => Some(FeedRecoveryAction::Retry),
        R::HttpRejected => transient_http(failure.http_status).then_some(FeedRecoveryAction::Retry),
        _ => None,
    }
}

/// The first line of a feed's failure text, as structured data. Each
/// variant has one fixed English template on every platform.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum FeedFailureLine {
    /// The reason's own text.
    Reason { reason: FeedFailureReason },
    /// A route that could not be prepared, named.
    RouteFailed { route: FailureRoute },
    /// Every configured route failed, named in order. `no_system_fallback`:
    /// System network is not among them, so the text adds that Tachiai doesn't
    /// fall back to it.
    RoutesExhausted {
        routes: Vec<FailureRoute>,
        no_system_fallback: bool,
    },
    /// The viewer's text for a player that fell behind the live window.
    FellBehindLive,
    /// The viewer's text for a playback network failure.
    ConnectionInterrupted,
}

/// A feed's failure text as structured data: its first line, then the HTTP
/// status and player error number when shown, then, for an off-air channel
/// refusal, when it was last checked (formatted natively with seconds).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FeedFailureMessage {
    pub line: FeedFailureLine,
    pub http_status: Option<i32>,
    pub player_code: Option<i32>,
    pub checked_at_epoch_ms: Option<i64>,
}

/// The structured text for a failure. `viewer` selects the viewer pane's
/// shorter wording for a player behind the live window and for network
/// failures. A player that failed because its live stream is missing has the
/// text of a missing stream with its status, not the player's (#1639).
/// `checked_at_epoch_ms` is given for an off-air channel refusal (#557) that
/// names when it was last checked.
#[export]
pub fn feed_failure_message(
    failure: FeedFailure,
    viewer: bool,
    checked_at_epoch_ms: Option<i64>,
) -> FeedFailureMessage {
    let plain = |line| FeedFailureMessage {
        line,
        http_status: None,
        player_code: None,
        checked_at_epoch_ms,
    };
    if failure.live_stream_missing() {
        return FeedFailureMessage {
            http_status: Some(404),
            ..plain(FeedFailureLine::Reason {
                reason: FeedFailureReason::MediaNotFound,
            })
        };
    }
    if viewer {
        if failure.reason == FeedFailureReason::PlayerFailed
            && failure.player_category() == Some(PlayerFailureCategory::BehindLiveWindow)
        {
            return plain(FeedFailureLine::FellBehindLive);
        }
        if failure.reason == FeedFailureReason::NetworkFailed {
            return plain(FeedFailureLine::ConnectionInterrupted);
        }
    }
    let line = match (failure.reason, failure.routes.as_slice()) {
        (FeedFailureReason::RouteFailed, [route]) => FeedFailureLine::RouteFailed {
            route: route.clone(),
        },
        (FeedFailureReason::RoutesExhausted, routes) if !routes.is_empty() => {
            FeedFailureLine::RoutesExhausted {
                no_system_fallback: !routes.contains(&FailureRoute::SystemNetwork),
                routes: routes.to_vec(),
            }
        }
        (reason, _) => FeedFailureLine::Reason { reason },
    };
    FeedFailureMessage {
        line,
        http_status: failure.http_status,
        player_code: failure.player.and_then(|player| player.code),
        checked_at_epoch_ms,
    }
}

/// The existing feed reason for a provider startup that selected no route, or
/// `None` when the route itself failed: no route reached the provider, its
/// configuration is unavailable or missing, or the startup was revoked or
/// cancelled. An account, login or provider refusal keeps its own message
/// rather than naming a route.
#[export]
pub fn provider_startup_failure_reason(
    provider: FeedProvider,
    startup: ProviderStartupFailure,
) -> Option<FeedFailureReason> {
    use FeedFailureReason as R;
    use ProviderStartupFailure as S;
    let twitch = provider == FeedProvider::Twitch;
    match startup {
        S::Tls => Some(R::NetworkSecurityFailed),
        // A Twitch startup validates the saved Twitch connection; an ABEMA
        // startup checks the saved ABEMA account.
        S::Authentication if twitch => Some(R::CatalogConnectionRequired),
        S::Authentication => Some(R::AbemaAccountUnavailable),
        S::Http | S::Unknown if twitch => Some(R::CatalogUnavailable),
        S::Http | S::Unknown => Some(R::AbemaAccountUnavailable),
        S::Malformed if twitch => Some(R::CatalogUnavailable),
        S::Malformed => Some(R::PreparationFailed),
        S::RateLimited => twitch.then_some(R::CatalogRateLimited),
        S::Drm => Some(R::LicenseFailed),
        S::Deadline => Some(R::PreparationTimeout),
        S::CleanupUnconfirmed => Some(R::CleanupFailed),
        S::Transport
        | S::ConfigurationUnavailable
        | S::ChoiceRequired
        | S::Revoked
        | S::Cancelled
        | S::Entitlement
        | S::Region => None,
    }
}

/// A feed whose provider startup selected no route: its refusal's own reason,
/// or its named route when the route failed. Either keeps the closed startup
/// reason, so it offers no recovery action.
#[export]
pub fn provider_startup_feed_failure(
    provider: FeedProvider,
    startup: Option<ProviderStartupFailure>,
    route: Option<FailureRoute>,
) -> FeedFailure {
    let reason = startup.and_then(|startup| provider_startup_failure_reason(provider, startup));
    let mut failure = match reason {
        Some(reason) => FeedFailure::new(reason),
        None => FeedFailure {
            routes: route.into_iter().collect(),
            ..FeedFailure::new(FeedFailureReason::RouteFailed)
        },
    };
    failure.startup = startup;
    failure
}

/// A playing feed's reason when its provider's authorization is found lost
/// and its session names no failure of its own: a Twitch login expired;
/// any other provider's preparation failed (Android's viewer, #1498).
#[export]
pub fn authorization_lost_reason(provider: FeedProvider) -> FeedFailureReason {
    match provider {
        FeedProvider::Twitch => FeedFailureReason::LoginExpired,
        FeedProvider::Abema => FeedFailureReason::PreparationFailed,
    }
}

/// What a prepared feed is playing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedPlaybackKind {
    Live,
    Replay,
}

/// The ended reason for a feed whose own player reports the end of its media
/// (#553): a replay's last segment, or a live stream the provider closed. It
/// is a player fact, never elapsed time. Advertisements are never a feed's
/// end, and an unknown kind is never ended.
#[export]
pub fn feed_ended_reason(
    player_ended: bool,
    playing_ad: bool,
    kind: Option<FeedPlaybackKind>,
) -> Option<FeedFailureReason> {
    if !player_ended || playing_ad {
        return None;
    }
    kind.map(|kind| match kind {
        FeedPlaybackKind::Live => FeedFailureReason::BroadcastEnded,
        FeedPlaybackKind::Replay => FeedFailureReason::ReplayEnded,
    })
}

/// A saved-setup change that affects a playing feed (#993, user decisions of
/// 2026-12-03).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedConfigurationChange {
    /// The feed's route's configuration changed.
    RouteEdited,
    /// The feed's route was removed from its provider's list, or deleted.
    RouteRemoved,
    /// The feed's provider was removed.
    ProviderRemoved,
    /// The feed's stream was removed.
    StreamRemoved,
}

/// Where automatic route recovery starts its walk after a route change.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteRecoveryWalk {
    /// Try the edited route first, then walk from the top of the list.
    EditedRouteFirst,
    /// Walk from the new list's first route.
    FirstRoute,
}

/// What a configuration change does to a playing feed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedChangeOutcome {
    /// The feed's group enters automatic route recovery, which the route
    /// engine runs; it reuses the existing route notices.
    RecoverRoute { walk: RouteRecoveryWalk },
    /// The feed stops with this reason.
    Fail { reason: FeedFailureReason },
}

/// The feed outcome of a configuration change during playback. A changed
/// route enters automatic route recovery; a removed provider or stream stops
/// the feed with its own reason, which offers no recovery action.
#[export]
pub fn feed_configuration_change(change: FeedConfigurationChange) -> FeedChangeOutcome {
    match change {
        FeedConfigurationChange::RouteEdited => FeedChangeOutcome::RecoverRoute {
            walk: RouteRecoveryWalk::EditedRouteFirst,
        },
        FeedConfigurationChange::RouteRemoved => FeedChangeOutcome::RecoverRoute {
            walk: RouteRecoveryWalk::FirstRoute,
        },
        FeedConfigurationChange::ProviderRemoved => FeedChangeOutcome::Fail {
            reason: FeedFailureReason::ProviderRemoved,
        },
        FeedConfigurationChange::StreamRemoved => FeedChangeOutcome::Fail {
            reason: FeedFailureReason::StreamRemoved,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each reason's place in [`feed_failure_reasons`]. The match has no
    /// wildcard, so a new reason does not compile until it is listed.
    fn position(reason: FeedFailureReason) -> usize {
        use FeedFailureReason as R;
        match reason {
            R::LoginMissing => 0,
            R::LoginExpired => 1,
            R::LoginUnavailable => 2,
            R::LoginRejected => 3,
            R::AbemaAccountUnavailable => 4,
            R::CatalogConnectionRequired => 5,
            R::CatalogUnavailable => 6,
            R::CatalogRateLimited => 7,
            R::MediaNotFound => 8,
            R::HttpRejected => 9,
            R::NetworkFailed => 10,
            R::NetworkSecurityFailed => 11,
            R::RouteFailed => 12,
            R::RouteSwitching => 13,
            R::RoutesExhausted => 14,
            R::MediaBlocked => 15,
            R::MediaApprovalRequired => 16,
            R::UnsupportedMedia => 17,
            R::LicenseFailed => 18,
            R::PreparationTimeout => 19,
            R::PreparationFailed => 20,
            R::ChannelNotAiring => 21,
            R::ChannelNotOpen => 22,
            R::NotLiveYet => 23,
            R::PlayerFailed => 24,
            R::ReplayEnded => 25,
            R::BroadcastEnded => 26,
            R::PlaybackLimit => 27,
            R::LivePositionFailed => 28,
            R::LiveWindowExpired => 29,
            R::OriginalPlayerNotPaused => 30,
            R::CleanupFailed => 31,
            R::Stopped => 32,
            R::ProviderRemoved => 33,
            R::StreamRemoved => 34,
            R::AbemaNotFree => 35,
            R::AbemaWindowEnded => 36,
            R::AbemaRegionRefused => 37,
            R::AbemaRestricted => 38,
        }
    }

    #[test]
    fn every_reason_is_listed_once_in_order() {
        let reasons = feed_failure_reasons();
        for (index, reason) in reasons.iter().enumerate() {
            assert_eq!(position(*reason), index, "{reason:?}");
        }
    }
}
