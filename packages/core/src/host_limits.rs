//! Bounds a native host keeps on its own mechanisms (#1500): Android today,
//! Apple later. They size threads, queues, sockets, timeouts and diagnostic
//! budgets that only a native host has; the web and desktop have none of
//! these mechanisms, so nothing there reads them. Moving them here keeps
//! every number in the core, as the rest of the application's.

use crate::export;

/// A native host's mechanism bounds.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct NativeHostLimits {
    /// A route's DNS lookup through its own network.
    pub route_dns_ms: i64,
    /// A route backend's close.
    pub route_backend_close_ms: i64,
    /// One route lease IPC exchange (open, close, ready).
    pub route_lease_ipc_ms: i64,
    /// The route owner's own close: inside the lease IPC wait, so a slow but
    /// completed close is still reported as confirmed.
    pub route_lease_close_ms: i64,
    /// Progressing media responses waiting for their setup at a time.
    pub progressing_media_setups: i32,
    /// One egress scope's DNS lookups.
    pub egress_lookups: i32,
    /// One egress scope's socket bindings.
    pub egress_bindings: i32,
    /// Sockets one egress scope may create.
    pub egress_socket_creations: i32,
    /// Sockets one egress scope may own at a time.
    pub egress_owned_sockets: i32,
    /// The wait for an egress scope's sockets to close.
    pub egress_socket_close_ms: i64,
    /// An egress scope's whole life.
    pub egress_lifetime_ms: i64,
    /// One slice of an egress scope's waits.
    pub egress_wait_slice_ms: i64,
    /// Addresses one lookup may return.
    pub egress_addresses: i32,
    /// The bytes of those addresses' text.
    pub egress_address_bytes: i32,
    /// How long the route owner's verdict on a stored route stands without
    /// decrypting it again.
    pub route_owner_verdict_ms: i64,
    /// One slice of a provider startup cleanup's wait.
    pub startup_cleanup_slice_ms: i64,
    /// Provider startup cleanups at a time.
    pub startup_cleanup_threads: i32,
    /// Provider startup cleanups waiting.
    pub startup_cleanup_queue: i32,
    /// Failure journal observations waiting to be written.
    pub failure_journal_queue: i32,
    /// Failure journal observations written at once.
    pub failure_journal_batch: i32,
    /// How long the failure journal's writer waits idle before it stops.
    pub failure_journal_idle_ms: i64,
    /// The largest body one bounded HTTPS GET may read.
    pub https_get_bytes: i32,
    /// One bounded HTTPS GET's connect and read timeouts.
    pub https_get_timeout_ms: i64,
    /// Reading an imported route file.
    pub connection_import_ms: i64,
    /// A provider page's resource events reported.
    pub browser_resource_events: i32,
    /// A provider page's (or popup's) subresource failures reported.
    pub browser_subresource_failures: i32,
    /// A provider page's (or popup's) console levels reported.
    pub browser_console_levels: i32,
    /// A provider page's geometry changes reported.
    pub browser_geometry_changes: i32,
    /// A developer access probe's whole run.
    pub access_probe_ms: i64,
    /// A developer access probe's connect and read timeouts.
    pub access_probe_timeout_ms: i64,
    /// A developer probe's ABEMA channel list body.
    pub access_probe_channels_bytes: i32,
    /// A developer probe's ABEMA manifest body.
    pub access_probe_manifest_bytes: i32,
    /// A developer probe's Twitch body.
    pub access_probe_twitch_bytes: i32,
    /// A developer probe's Twitch body when its errors are inspected.
    pub access_probe_twitch_error_bytes: i32,
}

/// A native host's mechanism bounds: 10 s route DNS, 1 s backend close, 5 s
/// lease IPC with a 4 s owner close, 64 media setups; egress scopes of 4
/// lookups, 4 bindings, 32 sockets created and 64 owned, a 1 s socket close,
/// 90 s of life, 25 ms wait slices and 32 addresses in 4096 bytes; a 30 s
/// owner verdict; startup cleanup in 50 ms slices on 2 threads with 32
/// waiting; a failure journal writer of 256 queued, 32 a batch and 5 s idle;
/// 8 MiB and 5 s HTTPS GETs; 10 s route file reads; browser diagnostic
/// budgets of 16, 8, 2 and 32; and the developer probes' 30 s runs, 10 s
/// timeouts and 1 MiB, 256 KiB, 64 KiB and 16 KiB bodies.
#[export]
pub fn native_host_limits() -> NativeHostLimits {
    NativeHostLimits {
        route_dns_ms: 10_000,
        route_backend_close_ms: 1_000,
        route_lease_ipc_ms: 5_000,
        route_lease_close_ms: 4_000,
        progressing_media_setups: 64,
        egress_lookups: 4,
        egress_bindings: 4,
        egress_socket_creations: 32,
        egress_owned_sockets: 64,
        egress_socket_close_ms: 1_000,
        egress_lifetime_ms: 90_000,
        egress_wait_slice_ms: 25,
        egress_addresses: 32,
        egress_address_bytes: 4096,
        route_owner_verdict_ms: 30_000,
        startup_cleanup_slice_ms: 50,
        startup_cleanup_threads: 2,
        startup_cleanup_queue: 32,
        failure_journal_queue: 256,
        failure_journal_batch: 32,
        failure_journal_idle_ms: 5_000,
        https_get_bytes: 8 * 1024 * 1024,
        https_get_timeout_ms: 5_000,
        connection_import_ms: 10_000,
        browser_resource_events: 16,
        browser_subresource_failures: 8,
        browser_console_levels: 2,
        browser_geometry_changes: 32,
        access_probe_ms: 30_000,
        access_probe_timeout_ms: 10_000,
        access_probe_channels_bytes: 1024 * 1024,
        access_probe_manifest_bytes: 256 * 1024,
        access_probe_twitch_bytes: 64 * 1024,
        access_probe_twitch_error_bytes: 16 * 1024,
    }
}
