//! Route startup, Status and pane notices. Route names are the user's own
//! display names.

use super::Text;
use super::feed::route_name;
use crate::{FailureRoute, RouteNotice, RouteStartupStatus, RouteStatusLine, export};

fn named(route: &Option<FailureRoute>) -> &str {
    route.as_ref().map_or("", route_name)
}

/// A provider page's startup status line.
#[export]
pub fn route_startup_status_text(status: RouteStartupStatus) -> Text {
    Text::from(match &status {
        RouteStartupStatus::WaitingForRoute => "Waiting for route".to_owned(),
        RouteStartupStatus::Trying {
            ordinal,
            count,
            route,
        } => format!("Trying {ordinal} of {count} · {}", named(route)),
        RouteStartupStatus::Closing { ordinal } => format!("Closing route {ordinal}"),
        RouteStartupStatus::Using { route } => format!("Using {}", named(route)),
        RouteStartupStatus::UsingSignIn { route } => format!("Using {} · sign-in", named(route)),
        RouteStartupStatus::Cancelled => "Connection cancelled".to_owned(),
        RouteStartupStatus::TimedOut => "Connection timed out".to_owned(),
        RouteStartupStatus::RoutesChanged => "Routes changed · retry".to_owned(),
        RouteStartupStatus::CleanupUnconfirmed => "Connection cleanup unconfirmed".to_owned(),
        RouteStartupStatus::AllFailed => "All configured routes failed".to_owned(),
        RouteStartupStatus::Stopped => "Connection stopped".to_owned(),
    })
}

/// A feed's route line in Status.
#[export]
pub fn route_status_line_text(line: RouteStatusLine) -> Text {
    Text::from(match &line {
        RouteStatusLine::Trying { route } => format!("trying {}…", route_name(route)),
        RouteStatusLine::Switching => "switching…".to_owned(),
        RouteStatusLine::Route { route } => route_name(route).to_owned(),
        RouteStatusLine::NoneWorking => "none working".to_owned(),
    })
}

/// The pane during a route switch, and the brief notice once a moved feed
/// plays again. The configuration-change wordings are the user's (2026-12-03).
#[export]
pub fn route_notice_text(notice: RouteNotice) -> Text {
    Text::from(match &notice {
        RouteNotice::Trying { from, trying } => {
            let next = match (trying, from) {
                (Some(trying), _) => format!("Trying {}…", route_name(trying)),
                (None, None) => "Trying configured routes…".to_owned(),
                (None, Some(_)) => "Trying another configured route…".to_owned(),
            };
            match from {
                Some(from) => format!("{} isn't responding. {next}", route_name(from)),
                None => next,
            }
        }
        RouteNotice::RouteChanged { route } => {
            format!("The route {} changed. Reconnecting…", route_name(route))
        }
        RouteNotice::RouteRemoved { route, trying } => format!(
            "The route {} was removed. Trying {}…",
            route_name(route),
            route_name(trying)
        ),
        RouteNotice::NowUsing { route } => format!("Now using {}", route_name(route)),
    })
}
