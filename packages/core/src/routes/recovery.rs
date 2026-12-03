//! Automatic route recovery's pure rules (R7–R9), ported from Android's
//! `FeedRouteRecovery.kt`: the trigger, the group, the walk order and the
//! recovery pass.

use crate::catalog::CatalogPageFailure;
use crate::export;
use crate::feed::{
    FeedAutoRecoveryDecision, FeedFailure, FeedFailureReason, PlayerFailureCategory,
};

use super::ROUTE_TRANSPORT_RECENT_MS;
use super::pool::RouteService;
use super::transport::{RouteTransportEvidence, route_transport_retryable};

/// A feed's latest transport failure and how long ago it was observed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteFeedTransport {
    pub evidence: RouteTransportEvidence,
    pub age_ms: i64,
}

/// Whether a feed failure shows its route was unavailable: no HTTP status
/// (the provider never answered through the route), a network or preparation
/// failure without a player failure, or a player I/O failure, with recent
/// transport evidence of route unavailability (the startup walk's own
/// classification). Authentication, entitlement, provider denials, TLS, DRM,
/// policy and cleanup failures never qualify.
#[export]
pub fn route_transport_feed_failure(
    failure: FeedFailure,
    transport: Option<RouteFeedTransport>,
) -> bool {
    if failure.http_status.is_some() {
        return false;
    }
    let category = failure.player.map(|player| player.category);
    let eligible = match failure.reason {
        FeedFailureReason::NetworkFailed
        | FeedFailureReason::PreparationFailed
        | FeedFailureReason::PreparationTimeout => failure.player.is_none(),
        FeedFailureReason::PlayerFailed => matches!(
            category,
            Some(
                PlayerFailureCategory::IoUnspecified
                    | PlayerFailureCategory::IoConnectionFailed
                    | PlayerFailureCategory::IoConnectionTimeout
            )
        ),
        _ => false,
    };
    eligible
        && transport.is_some_and(|transport| {
            (0..=ROUTE_TRANSPORT_RECENT_MS).contains(&transport.age_ms)
                && route_transport_retryable(transport.evidence)
        })
}

/// Whether a feed failure starts a route switch: its retry burst on the
/// current route is exhausted, its instance configures another route
/// (counting aliases and unavailable routes), and it is a route transport
/// failure.
#[export]
pub fn route_switch_wanted(
    decision: FeedAutoRecoveryDecision,
    failure: FeedFailure,
    transport: Option<RouteFeedTransport>,
    configured_routes: i32,
) -> bool {
    decision == FeedAutoRecoveryDecision::Exhausted
        && configured_routes > 1
        && route_transport_feed_failure(failure, transport)
}

/// A Twitch catalog failure while preparing a feed (the configured
/// broadcaster's Helix identity and stream requests) as the feed's reason.
/// A temporary failure whose request never reached Twitch, with the startup
/// walk's route availability evidence (R3), is a retryable network failure
/// (#271): it spends the retry burst and then walks the configured routes.
/// Every other failure keeps its catalog reason.
#[export]
pub fn twitch_catalog_feed_failure_reason(
    failure: CatalogPageFailure,
    transport: Option<RouteTransportEvidence>,
) -> FeedFailureReason {
    use CatalogPageFailure as C;
    use FeedFailureReason as R;
    match failure {
        C::AccessRequired | C::NotVerified => R::CatalogConnectionRequired,
        C::RateLimited => R::CatalogRateLimited,
        C::Temporary if transport.is_some_and(route_transport_retryable) => R::NetworkFailed,
        C::Temporary => R::CatalogUnavailable,
        C::NotFound => R::MediaNotFound,
        C::Unsupported => R::UnsupportedMedia,
        C::InvalidInput => R::PreparationFailed,
    }
}

/// A feed's current route for grouping: its service and the route it groups
/// by. The engine groups by configuration across instances (user decision
/// 2026-12-03); Android grouped by its per-instance route identity.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteGroupSlot {
    pub service: RouteService,
    pub instance_id: String,
    pub route: String,
}

/// The feeds, by index, that move with the failed one: every feed of the
/// same service on the same route.
#[export]
pub fn route_switch_group(slots: Vec<Option<RouteGroupSlot>>, failed: i32) -> Vec<i32> {
    let Some(Some(target)) = usize::try_from(failed)
        .ok()
        .and_then(|index| slots.get(index))
    else {
        return Vec::new();
    };
    slots
        .iter()
        .enumerate()
        .filter(|(_, slot)| {
            slot.as_ref()
                .is_some_and(|slot| slot.service == target.service && slot.route == target.route)
        })
        .map(|(index, _)| index as i32)
        .collect()
}

/// The configured walk order after skipping routes: physical duplicates are
/// tried once, in configured order.
#[export]
pub fn route_walk_order(configured: Vec<String>, skip: Vec<String>) -> Vec<String> {
    let mut order: Vec<String> = Vec::new();
    for route in configured {
        if !order.contains(&route) && !skip.contains(&route) {
            order.push(route);
        }
    }
    order
}

/// One recovery pass: the routes that failed since playback was last
/// sustained, in the order they failed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteRecoveryPass {
    pub key: String,
    pub failed: Vec<String>,
}

/// Every recovery pass of a viewer, by key (Android's `FeedRouteWalk`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub struct RouteRecoveryPasses {
    pub passes: Vec<RouteRecoveryPass>,
}

/// One input to the recovery passes.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteRecoveryPassEvent {
    /// An automatic switch from `failed_route`: the pass's routes to skip.
    Automatic {
        key: String,
        failed_route: String,
    },
    /// Retry after exhaustion: the pass ends and nothing is skipped.
    Manual {
        key: String,
    },
    /// A minute of sustained playback ends the pass.
    Sustained {
        key: String,
    },
    /// Whether the pass has failed routes.
    Active {
        key: String,
    },
    Clear,
}

/// The result of one [`RouteRecoveryPassEvent`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteRecoveryPassOutcome {
    Done,
    Skip { routes: Vec<String> },
    Answer { value: bool },
}

/// Recovery passes after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteRecoveryPassesApplied {
    pub state: RouteRecoveryPasses,
    pub outcomes: Vec<RouteRecoveryPassOutcome>,
}

impl RouteRecoveryPasses {
    pub(crate) fn automatic(&mut self, key: &str, failed_route: &str) -> Vec<String> {
        let index = match self.passes.iter().position(|pass| pass.key == key) {
            Some(index) => index,
            None => {
                self.passes.push(RouteRecoveryPass {
                    key: key.to_owned(),
                    failed: Vec::new(),
                });
                self.passes.len() - 1
            }
        };
        let pass = &mut self.passes[index];
        if !pass.failed.iter().any(|route| route == failed_route) {
            pass.failed.push(failed_route.to_owned());
        }
        pass.failed.clone()
    }

    pub(crate) fn end(&mut self, key: &str) {
        self.passes.retain(|pass| pass.key != key);
    }

    pub(crate) fn failed(&self, key: &str) -> Vec<String> {
        self.passes
            .iter()
            .find(|pass| pass.key == key)
            .map(|pass| pass.failed.clone())
            .unwrap_or_default()
    }

    pub(crate) fn add(&mut self, key: &str, failed_route: &str) {
        self.automatic(key, failed_route);
    }
}

/// Apply events to a viewer's recovery passes (`None` for a new viewer). One
/// pass per key (Android keys by provider service); an automatic switch walks
/// from the top skipping every route that failed in its pass, so a route that
/// keeps working is kept and there is no endless cycling.
#[export]
pub fn route_recovery_pass_apply(
    state: Option<RouteRecoveryPasses>,
    events: Vec<RouteRecoveryPassEvent>,
) -> RouteRecoveryPassesApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            RouteRecoveryPassEvent::Automatic { key, failed_route } => {
                RouteRecoveryPassOutcome::Skip {
                    routes: state.automatic(&key, &failed_route),
                }
            }
            RouteRecoveryPassEvent::Manual { key } => {
                state.end(&key);
                RouteRecoveryPassOutcome::Skip { routes: Vec::new() }
            }
            RouteRecoveryPassEvent::Sustained { key } => {
                state.end(&key);
                RouteRecoveryPassOutcome::Done
            }
            RouteRecoveryPassEvent::Active { key } => RouteRecoveryPassOutcome::Answer {
                value: !state.failed(&key).is_empty(),
            },
            RouteRecoveryPassEvent::Clear => {
                state.passes.clear();
                RouteRecoveryPassOutcome::Done
            }
        })
        .collect();
    RouteRecoveryPassesApplied { state, outcomes }
}
