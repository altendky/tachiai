//! Structured route status and notices (R11), ported from Android's
//! `FeedRouteRecovery.kt` and `providerStartupStatus`. The engine returns
//! these values; each platform renders their fixed English until the shared
//! text catalog replaces those tables. Route names are the user's own
//! display names, or the System network.

use crate::export;
use crate::feed::{FailureRoute, ProviderStartupFailure};

/// A startup scope's phase.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteStartupPhase {
    Idle,
    Trying,
    /// Native: closing an attempt's resources.
    Cleaning,
    Selected,
    HeldForMutation,
    Failed,
    Cancelled,
    Expired,
    Revoked,
    CleanupUnconfirmed,
}

/// A startup scope's progress. `ordinal` is the 1-based position of the route
/// last tried in the full configured order, `count` the configured count.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteStartupProgress {
    pub phase: RouteStartupPhase,
    pub ordinal: i32,
    pub count: i32,
    pub route: Option<FailureRoute>,
    pub failure: Option<ProviderStartupFailure>,
    /// No configured route was working (every remaining route was
    /// unavailable, or a switch already tried each one).
    pub exhausted: bool,
}

/// A provider page's startup status line.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteStartupStatus {
    WaitingForRoute,
    Trying {
        ordinal: i32,
        count: i32,
        route: Option<FailureRoute>,
    },
    Closing {
        ordinal: i32,
    },
    Using {
        route: Option<FailureRoute>,
    },
    UsingSignIn {
        route: Option<FailureRoute>,
    },
    Cancelled,
    TimedOut,
    RoutesChanged,
    CleanupUnconfirmed,
    AllFailed,
    Stopped,
}

/// The status line for a startup's progress.
#[export]
pub fn route_startup_status(progress: RouteStartupProgress) -> RouteStartupStatus {
    match progress.phase {
        RouteStartupPhase::Idle => RouteStartupStatus::WaitingForRoute,
        RouteStartupPhase::Trying => RouteStartupStatus::Trying {
            ordinal: progress.ordinal,
            count: progress.count,
            route: progress.route,
        },
        RouteStartupPhase::Cleaning => RouteStartupStatus::Closing {
            ordinal: progress.ordinal,
        },
        RouteStartupPhase::Selected => RouteStartupStatus::Using {
            route: progress.route,
        },
        RouteStartupPhase::HeldForMutation => RouteStartupStatus::UsingSignIn {
            route: progress.route,
        },
        RouteStartupPhase::Cancelled => RouteStartupStatus::Cancelled,
        RouteStartupPhase::Expired => RouteStartupStatus::TimedOut,
        RouteStartupPhase::Revoked => RouteStartupStatus::RoutesChanged,
        RouteStartupPhase::CleanupUnconfirmed => RouteStartupStatus::CleanupUnconfirmed,
        RouteStartupPhase::Failed if progress.exhausted => RouteStartupStatus::AllFailed,
        RouteStartupPhase::Failed => RouteStartupStatus::Stopped,
    }
}

/// A feed's route line in Status.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteStatusLine {
    /// Matches the pane until a moved feed is ready again.
    Trying {
        route: FailureRoute,
    },
    /// Before a route is named.
    Switching,
    Route {
        route: FailureRoute,
    },
    /// After one pass found no working route.
    NoneWorking,
}

/// A feed's route line: the route being tried, switching, its route, or none
/// working after exhaustion; nothing for a feed without a route.
#[export]
pub fn route_status_line(
    route: Option<FailureRoute>,
    switching: bool,
    exhausted: bool,
    trying: Option<FailureRoute>,
) -> Option<RouteStatusLine> {
    if let Some(route) = trying {
        Some(RouteStatusLine::Trying { route })
    } else if switching {
        Some(RouteStatusLine::Switching)
    } else if let Some(route) = route {
        Some(RouteStatusLine::Route { route })
    } else if exhausted {
        Some(RouteStatusLine::NoneWorking)
    } else {
        None
    }
}

/// A route recovery notice: the pane text during a switch, or the brief
/// notice once a moved feed plays again.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteNotice {
    /// "{from} isn't responding. Trying {trying}…", with the existing
    /// wordings when either is unknown.
    Trying {
        from: Option<FailureRoute>,
        trying: Option<FailureRoute>,
    },
    /// R12: "The route {name} changed. Reconnecting…"
    RouteChanged { route: FailureRoute },
    /// R12: "The route {name} was removed. Trying {next}…"
    RouteRemoved {
        route: FailureRoute,
        trying: FailureRoute,
    },
    /// "Now using {route}"
    NowUsing { route: FailureRoute },
}

/// A configuration change a switch is recovering from (R12).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteChangeNotice {
    /// The playing route's configuration changed, and the edited route is
    /// still the one being tried.
    Edited { route: FailureRoute },
    /// The playing route was removed from the list or its profile deleted.
    Removed { route: FailureRoute },
}

/// The pane notice during a switch. An edited route shows that it changed
/// while it is tried; once it fails, the walk shows the ordinary notice from
/// it. A removed route names the route being tried, and the ordinary notice
/// until one is.
#[export]
pub fn route_pane_notice(
    from: Option<FailureRoute>,
    trying: Option<FailureRoute>,
    change: Option<RouteChangeNotice>,
) -> RouteNotice {
    match (change, trying) {
        (Some(RouteChangeNotice::Edited { route }), _) => RouteNotice::RouteChanged { route },
        (Some(RouteChangeNotice::Removed { route }), Some(trying)) => {
            RouteNotice::RouteRemoved { route, trying }
        }
        (Some(RouteChangeNotice::Removed { .. }), None) => RouteNotice::Trying {
            from: None,
            trying: None,
        },
        (None, trying) => RouteNotice::Trying { from, trying },
    }
}
