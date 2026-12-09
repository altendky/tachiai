//! Configured routes, their pool proofs and physical route identities (R1),
//! ported byte for byte from Android's `ProviderRoutePool.kt` so that proofs
//! agree with Kotlin code that is not yet migrated.

use sha2::{Digest, Sha256};

use crate::export;
use crate::feed::FailureRoute;

/// A provider service whose operations are routed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteService {
    Abema,
    Twitch,
}

impl RouteService {
    pub(crate) fn name(self) -> &'static str {
        match self {
            RouteService::Abema => "ABEMA",
            RouteService::Twitch => "TWITCH",
        }
    }
}

/// A configured route: the System network, or a saved route by its id.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteChoice {
    SystemNetwork,
    Saved { route_id: String },
}

/// What the host knows about one configured route's transport: an opaque,
/// ephemeral digest of a saved route's configuration (Android's
/// `routeConfigurationKey`), never the configuration itself, or `Missing`
/// when its saved profile is absent. A System network choice ignores it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteConfig {
    SystemNetwork,
    Key { key: String },
    Missing,
}

/// One configured route of a provider instance.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ConfiguredRoute {
    pub choice: RouteChoice,
    pub config: RouteConfig,
    /// False when this build cannot run the route's kind (desktop UX-016,
    /// every saved route on the plain web): skipped like a missing profile.
    pub runnable: bool,
    /// The user's display name; never part of a proof.
    pub name: String,
}

/// A provider instance's configured routes, in order (at most
/// [`crate::MAX_PROVIDER_ROUTES`]).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InstanceRoutes {
    pub instance_id: String,
    pub service: RouteService,
    pub routes: Vec<ConfiguredRoute>,
}

/// Every provider instance's routes, in registry order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteSettings {
    pub instances: Vec<InstanceRoutes>,
}

/// One candidate of a pool.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteCandidate {
    /// 1-based position in the configured order.
    pub ordinal: i32,
    pub choice: RouteChoice,
    /// `"SYSTEM"`, the saved route's key, or `"MISSING"`; also the transport
    /// sharing key of a route the host starts.
    pub configuration: String,
    pub name: FailureRoute,
    /// System network, or a saved route whose profile exists and whose kind
    /// this build can run.
    pub available: bool,
    pub proof: String,
    /// The cleanup identity: survives reordering, other edits and aliases,
    /// but differs per instance and configuration.
    pub identity: String,
}

/// An instance's routes with their proofs.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RoutePool {
    pub instance_id: String,
    pub service: RouteService,
    pub proof: String,
    pub candidates: Vec<RouteCandidate>,
}

/// Why a pool resolves no candidate.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RoutePoolFailure {
    ChoiceRequired,
    ProfileMissing,
    SnapshotChanged,
    OwnerMismatch,
}

/// A pool's resolution of an expected proof.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteResolution {
    Resolved { candidate: RouteCandidate },
    Failed { failure: RoutePoolFailure },
}

pub(crate) const SYSTEM_CONFIGURATION: &str = "SYSTEM";
pub(crate) const MISSING_CONFIGURATION: &str = "MISSING";

pub(crate) fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn choice_identity(choice: &RouteChoice) -> String {
    match choice {
        RouteChoice::SystemNetwork => "SYSTEM|".to_owned(),
        RouteChoice::Saved { route_id } => format!("SAVED_CONNECTION|{route_id}"),
    }
}

/// A route's configuration as Android's proofs spell it.
pub(crate) fn configuration(route: &ConfiguredRoute) -> String {
    match (&route.choice, &route.config) {
        (RouteChoice::SystemNetwork, _) => SYSTEM_CONFIGURATION.to_owned(),
        (RouteChoice::Saved { .. }, RouteConfig::Key { key }) => key.clone(),
        (RouteChoice::Saved { .. }, _) => MISSING_CONFIGURATION.to_owned(),
    }
}

pub(crate) fn route_name(route: &ConfiguredRoute) -> FailureRoute {
    match route.choice {
        RouteChoice::SystemNetwork => FailureRoute::SystemNetwork,
        RouteChoice::Saved { .. } => FailureRoute::Imported {
            title: route.name.clone(),
        },
    }
}

/// An instance's pool: its proof, and each candidate's proof, physical route
/// identity and availability (Android's `providerRoutePoolSnapshot`). Display
/// names are in no proof. Pure: the host's double-read reconciliation of its
/// stores stays native.
#[export]
pub fn route_pool(instance: InstanceRoutes) -> RoutePool {
    let prefix = format!("{}|{}", instance.instance_id, instance.service.name());
    let entries: Vec<_> = instance
        .routes
        .iter()
        .map(|route| (choice_identity(&route.choice), configuration(route)))
        .collect();
    let pool_proof = digest(&format!(
        "provider-route-pool-v1|{prefix}|{}",
        entries
            .iter()
            .map(|(choice, configuration)| format!("{choice}|{configuration}"))
            .collect::<Vec<_>>()
            .join(";")
    ));
    let candidates = instance
        .routes
        .iter()
        .zip(entries)
        .enumerate()
        .map(|(index, (route, (choice, configuration)))| RouteCandidate {
            ordinal: index as i32 + 1,
            choice: route.choice.clone(),
            name: route_name(route),
            available: route.runnable
                && (route.choice == RouteChoice::SystemNetwork
                    || matches!(route.config, RouteConfig::Key { .. })),
            proof: digest(&format!(
                "provider-route-candidate-v1|{pool_proof}|{choice}|{configuration}"
            )),
            identity: digest(&format!(
                "provider-route-cleanup-v1|{prefix}|{configuration}"
            )),
            configuration,
        })
        .collect();
    RoutePool {
        instance_id: instance.instance_id,
        service: instance.service,
        proof: pool_proof,
        candidates,
    }
}

/// R12: the candidate a route owner keeps in its instance's current routes,
/// the one with the owner's choice and configuration, or `None` when the
/// owner's route was edited or removed. Adding, removing or reordering other
/// routes, renaming routes and any other provider edit change every proof but
/// keep this candidate, so a playing feed's owner-bound operations follow it.
#[export]
pub fn route_pool_repin(
    instance: InstanceRoutes,
    choice: RouteChoice,
    configuration: String,
) -> Option<RouteCandidate> {
    repin(&route_pool(instance), &choice, &configuration).cloned()
}

pub(crate) fn repin<'a>(
    pool: &'a RoutePool,
    choice: &RouteChoice,
    configuration: &str,
) -> Option<&'a RouteCandidate> {
    pool.candidates
        .iter()
        .find(|candidate| candidate.choice == *choice && candidate.configuration == configuration)
}

/// Resolve a pool's candidate. Without a proof, only the first candidate:
/// a missing first route never selects a later one implicitly. With a proof,
/// only the exact candidate it names. An unavailable candidate fails
/// `ProfileMissing`.
#[export]
pub fn route_pool_resolve(pool: RoutePool, expected_proof: Option<String>) -> RouteResolution {
    match resolve(&pool, expected_proof.as_deref()) {
        Ok(index) => RouteResolution::Resolved {
            candidate: pool.candidates[index].clone(),
        },
        Err(failure) => RouteResolution::Failed { failure },
    }
}

pub(crate) fn resolve(pool: &RoutePool, expected: Option<&str>) -> Result<usize, RoutePoolFailure> {
    let index = match expected {
        None => {
            if pool.candidates.is_empty() {
                return Err(RoutePoolFailure::ChoiceRequired);
            }
            0
        }
        Some(proof) => {
            let mut matches = pool
                .candidates
                .iter()
                .enumerate()
                .filter(|(_, candidate)| candidate.proof == proof);
            match (matches.next(), matches.next()) {
                (Some((index, _)), None) => index,
                _ => return Err(RoutePoolFailure::OwnerMismatch),
            }
        }
    };
    if pool.candidates[index].available {
        Ok(index)
    } else {
        Err(RoutePoolFailure::ProfileMissing)
    }
}

impl RouteSettings {
    pub(crate) fn instance(&self, instance_id: &str) -> Option<&InstanceRoutes> {
        let mut matches = self
            .instances
            .iter()
            .filter(|instance| instance.instance_id == instance_id);
        match (matches.next(), matches.next()) {
            (Some(instance), None) => Some(instance),
            _ => None,
        }
    }

    /// The instance's pool, or `None` when it is absent, ambiguous or of
    /// another service (Android's `OWNER_MISMATCH`).
    pub(crate) fn pool(&self, instance_id: &str, service: RouteService) -> Option<RoutePool> {
        self.instance(instance_id)
            .filter(|instance| instance.service == service)
            .map(|instance| route_pool(instance.clone()))
    }
}
