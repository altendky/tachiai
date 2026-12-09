//! Shared route transports (R5) and route engine sharing, ported from
//! Android's `ProviderInstanceRoutePlan.kt` and `RouteEngineOwner.kt`. The
//! host keeps the engines, their locks, leases and timers; these are the
//! decisions it carries out.

use crate::export;

use super::pool::{MISSING_CONFIGURATION, SYSTEM_CONFIGURATION};

/// R5: whether the provider instances of a service whose transport is
/// process-wide (Android's ABEMA WebView proxy) can play together: at most
/// one instance, or every instance's route known and the same.
/// `configurations` holds each distinct instance's route configuration
/// ([`RouteCandidate::configuration`](super::RouteCandidate)), `None` when
/// that instance has no route.
#[export]
pub fn shared_route_compatible(configurations: Vec<Option<String>>) -> bool {
    configurations.len() <= 1
        || configurations
            .iter()
            .all(|configuration| configuration.is_some() && *configuration == configurations[0])
}

/// The configuration names a route's proofs and transport sharing use for
/// the System network and for a saved route whose profile is missing.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteConfigurationNames {
    pub system: String,
    pub missing: String,
}

/// The configuration names of the System network and of a missing saved
/// route ([`RouteCandidate::configuration`](super::RouteCandidate)).
#[export]
pub fn route_configuration_names() -> RouteConfigurationNames {
    RouteConfigurationNames {
        system: SYSTEM_CONFIGURATION.to_owned(),
        missing: MISSING_CONFIGURATION.to_owned(),
    }
}

/// How long a route's host waits around its route engines.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteEngineTimings {
    /// How long an engine stays up after its last lease closes, for quick
    /// reuse such as a feed change or a quick viewer reopen. It must retire
    /// before Android's cached-app freezer stops the process (about 10 s
    /// after its last binding goes, #733).
    pub idle_ms: i64,
    /// How often a playing viewer reads its provider setup again (R12).
    pub settings_check_ms: i64,
}

/// How long a route's host waits around its route engines: 5 s of idle
/// before an engine retires, and a 3 s settings check while playing.
#[export]
pub fn route_engine_timings() -> RouteEngineTimings {
    RouteEngineTimings {
        idle_ms: 5_000,
        settings_check_ms: 3_000,
    }
}

/// The engine a host holds for a conflict identity (for WireGuard, its key
/// pair: two engines with one key displace each other's session at the
/// peer).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HeldRouteEngine {
    /// The opaque configuration the engine runs.
    pub configuration: String,
    /// Its open leases.
    pub leases: i32,
    /// Started for a renewal job, bound to the job's network (#275).
    pub job: bool,
    /// Its cleanup was never confirmed: the identity is blocked.
    pub cleanup_unconfirmed: bool,
}

/// Why a lease was refused.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteEngineRefusal {
    /// An engine of this identity failed to close; no second one starts.
    CleanupUnconfirmed,
    /// An engine of this identity with another configuration has leases.
    Conflict,
}

/// What a host does for a new lease.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteEngineLease {
    Refused {
        reason: RouteEngineRefusal,
    },
    /// Lease from the held engine.
    Join,
    /// Start an engine (bound to the job's network for a job's lease).
    Start,
    /// Retire the held engine, idle and of another configuration, then
    /// start one.
    Replace,
    /// Retire the held renewal job's engine, revoking its leases, then start
    /// one: an ordinary lease never adopts an engine whose network ends with
    /// the job.
    RevokeJob,
}

/// How a host leases a route for `configuration` given the engine it holds
/// for the same conflict identity: at most one engine per identity, shared
/// by leases of the same configuration. A renewal job's lease (`job`) joins
/// whichever engine is held, and starts its own only when none is.
#[export]
pub fn route_engine_lease(
    held: Option<HeldRouteEngine>,
    configuration: String,
    job: bool,
) -> RouteEngineLease {
    let Some(held) = held else {
        return RouteEngineLease::Start;
    };
    if held.cleanup_unconfirmed {
        return RouteEngineLease::Refused {
            reason: RouteEngineRefusal::CleanupUnconfirmed,
        };
    }
    if !job && held.job {
        return RouteEngineLease::RevokeJob;
    }
    if held.configuration == configuration {
        RouteEngineLease::Join
    } else if held.leases > 0 {
        RouteEngineLease::Refused {
            reason: RouteEngineRefusal::Conflict,
        }
    } else {
        RouteEngineLease::Replace
    }
}
