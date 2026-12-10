//! Route ownership (#991 phase 3, design in `docs/src/project/core-route-ownership.md`):
//! which configured route each provider operation uses, the startup walk,
//! fail-closed bindings, playback holds, automatic route recovery (#271) and
//! configuration changes during playback.
//!
//! Decisions only. Route processes, sessions, leases, store reads, provider
//! attempts, players, proxies, timers and text stay with the host, which sends
//! events in and carries out the returned effects. The engine never sees a
//! profile's private configuration, a credential, a provider response or a
//! URL: a saved route crosses as an opaque configuration digest and the
//! user's own display name.

use crate::export;

mod engine;
mod hosting;
mod page_event;
mod pool;
mod presentation;
mod recovery;
mod request;
mod sharing;
mod transport;

pub use engine::*;
pub use hosting::*;
pub use page_event::*;
pub use pool::*;
pub use presentation::*;
pub use recovery::*;
pub use request::*;
pub use sharing::*;
pub use transport::*;

/// The most routes a provider instance configures (Android's
/// `MAX_PROVIDER_ROUTES`).
pub const MAX_PROVIDER_ROUTES: usize = 8;
/// The most UTF-16 code units in a saved route's name, and so in a failed
/// route's title (Android's validConnectionName, #1357).
pub const MAX_ROUTE_NAME: u32 = 48;
/// A startup walk's deadline after its scope opens.
pub const STARTUP_DEADLINE_MS: i64 = 45_000;
/// The wait for a previous startup scope's cleanup before a switch walks.
pub const SCOPE_CLEANUP_WAIT_MS: i64 = 45_000;
/// How recent a feed's transport evidence must be to move its route.
pub const ROUTE_TRANSPORT_RECENT_MS: i64 = 5_000;
/// The deadline for confirming a switch's retired feeds.
pub const SWITCH_FEED_CLEANUP_MS: i64 = 20_000;
/// The deadline for applying a shared route (Android's ABEMA proxy).
pub const SHARED_ROUTE_APPLY_MS: i64 = 3_000;

/// How long a host waits for a provider's route to start, for a host that
/// waits outside the engine's own effects.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteStartupLimits {
    /// A startup walk's deadline after its scope opens: also how long a
    /// provider request waits for its route to be ready.
    pub startup_deadline_ms: i64,
    /// The wait for a previous startup scope's cleanup before a new walk.
    pub scope_cleanup_wait_ms: i64,
}

/// How long a host waits for a provider's route to start: 45 s for the
/// walk, and 45 s for a previous walk's cleanup.
#[export]
pub fn route_startup_limits() -> RouteStartupLimits {
    RouteStartupLimits {
        startup_deadline_ms: STARTUP_DEADLINE_MS,
        scope_cleanup_wait_ms: SCOPE_CLEANUP_WAIT_MS,
    }
}
