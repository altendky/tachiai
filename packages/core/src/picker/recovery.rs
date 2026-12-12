//! Cleanup recovery (Android's `PrototypeRecovery.kt`): the categories that
//! block Watch until the app restarts after playback or its routes could not
//! be confirmed stopped, which one a host raises, and how long it waits for
//! that cleanup first.

use crate::export;

/// How long a viewer's cleanup, including stopping its routes, may take
/// before it is unconfirmed (Android's cached viewer cleanup deadline).
const CLEANUP_TIMEOUT_MS: i64 = 20_000;
/// How long clearing a viewer's process-wide proxy may take before its
/// cleanup is unconfirmed (Android's cached viewer, #1498).
const PROXY_CLEAR_MS: i64 = 3_000;

/// Why playback stays blocked until the app restarts: its playback or its
/// routes could not be confirmed stopped. "Playback recovery required"
/// names it by its code ([`cleanup_recovery_code`]).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CleanupRecovery {
    PlaybackCleanupUnconfirmed,
    RouteCleanupUnconfirmed,
}

/// Cleanup recovery's timing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CleanupRecoveryPolicy {
    /// A cleanup still running this long after it began is unconfirmed; a
    /// late finish is not a receipt.
    pub timeout_ms: i64,
    /// Clearing a viewer's process-wide proxy still running this long after
    /// it began leaves the cleanup unconfirmed.
    pub proxy_clear_ms: i64,
}

/// Cleanup recovery's timing.
#[export]
pub fn cleanup_recovery_policy() -> CleanupRecoveryPolicy {
    CleanupRecoveryPolicy {
        timeout_ms: CLEANUP_TIMEOUT_MS,
        proxy_clear_ms: PROXY_CLEAR_MS,
    }
}

/// The category a host raises from its unconfirmed cleanups: a route's
/// before playback's (Android's `updateRecoveryState`). The first category
/// raised stays until the app restarts; the host keeps it.
#[export]
pub fn cleanup_recovery(
    route_cleanup_unconfirmed: bool,
    playback_cleanup_unconfirmed: bool,
) -> Option<CleanupRecovery> {
    if route_cleanup_unconfirmed {
        Some(CleanupRecovery::RouteCleanupUnconfirmed)
    } else if playback_cleanup_unconfirmed {
        Some(CleanupRecovery::PlaybackCleanupUnconfirmed)
    } else {
        None
    }
}

/// A category's code, as the picker's line and "Playback recovery required"
/// name it.
#[export]
pub fn cleanup_recovery_code(recovery: CleanupRecovery) -> String {
    match recovery {
        CleanupRecovery::PlaybackCleanupUnconfirmed => "PLAYBACK_CLEANUP_UNCONFIRMED",
        CleanupRecovery::RouteCleanupUnconfirmed => "ROUTE_CLEANUP_UNCONFIRMED",
    }
    .to_owned()
}
