//! What a route's host shows and keeps outside the engine (#1379): the
//! startup statuses that end a walk's display, the VPN services' setup
//! pages, and the desktop route dispatcher's limits and sidecar records.

use serde_json::Value;

use crate::export;

use super::presentation::RouteStartupStatus;

/// Whether a startup status is the walk's last: a route in use (with or
/// without sign-in), or a stop. Waiting, trying and closing are not.
#[export]
pub fn route_startup_status_final(status: RouteStartupStatus) -> bool {
    !matches!(
        status,
        RouteStartupStatus::WaitingForRoute
            | RouteStartupStatus::Trying { .. }
            | RouteStartupStatus::Closing { .. }
    )
}

/// A VPN service whose setup page the Routes screen opens.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteSetupService {
    Proton,
    Windscribe,
}

/// The page where a VPN service's route is set up (#877): Proton's
/// downloads and Windscribe's WireGuard configuration generator.
#[export]
pub fn route_setup_url(service: RouteSetupService) -> String {
    match service {
        RouteSetupService::Proton => "https://account.protonvpn.com/downloads",
        RouteSetupService::Windscribe => {
            "https://windscribe.com/myaccount#configgenerator-wireguard"
        }
    }
    .to_owned()
}

/// How a desktop route process's sidecar closed its cleanup.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteSidecarCleanup {
    Confirmed,
    Unconfirmed,
}

/// One stdout record of a desktop route process (route-sidecar and
/// route-dispatcher).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteSidecarRecord {
    Starting,
    Ready {
        port: i32,
    },
    Applied {
        revision: i64,
    },
    Closed {
        reason: String,
        cleanup: RouteSidecarCleanup,
    },
}

/// The longest sidecar line, in UTF-16 code units.
const MAX_SIDECAR_LINE: usize = 256;
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A JSON number that is an integer, as JavaScript's `Number.isInteger`.
fn integer(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .filter(|number| number.is_finite() && number.fract() == 0.0)
}

/// One stdout line from a route process, accepted only in its exact shapes:
/// at most 256 UTF-16 code units of a JSON object with exactly the record's
/// keys: `starting`; `ready` with a port of 1 to 65535; `applied` with a
/// revision of at least 1 (a safe integer); or `closed` with a reason of 1
/// to 32 capital letters or underscores and its cleanup.
#[export]
pub fn route_sidecar_record(line: String) -> Option<RouteSidecarRecord> {
    if line.encode_utf16().count() > MAX_SIDECAR_LINE {
        return None;
    }
    let value: Value = serde_json::from_str(&line).ok()?;
    let record = value.as_object()?;
    let mut keys: Vec<&str> = record.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let phase = record.get("phase")?.as_str()?;
    match (phase, keys.as_slice()) {
        ("starting", ["phase"]) => Some(RouteSidecarRecord::Starting),
        ("ready", ["phase", "port"]) => integer(&record["port"])
            .filter(|port| (1.0..=65_535.0).contains(port))
            .map(|port| RouteSidecarRecord::Ready { port: port as i32 }),
        ("applied", ["phase", "revision"]) => integer(&record["revision"])
            .filter(|revision| (1.0..=MAX_SAFE_INTEGER).contains(revision))
            .map(|revision| RouteSidecarRecord::Applied {
                revision: revision as i64,
            }),
        ("closed", ["cleanup", "phase", "reason"]) => {
            let reason = record["reason"].as_str()?;
            let cleanup = match record["cleanup"].as_str()? {
                "CONFIRMED" => RouteSidecarCleanup::Confirmed,
                "UNCONFIRMED" => RouteSidecarCleanup::Unconfirmed,
                _ => return None,
            };
            ((1..=32).contains(&reason.len())
                && reason
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte == b'_'))
            .then(|| RouteSidecarRecord::Closed {
                reason: reason.to_owned(),
                cleanup,
            })
        }
        _ => None,
    }
}

/// The desktop route dispatcher's limits.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteDispatchLimits {
    /// How often the dispatcher restarts before the session goes unproxied.
    pub dispatcher_restarts: i32,
    /// One attempt's longest wait for its route's tunnel.
    pub probe_ms: i64,
    /// How long a request failure stays the provider's latest transport
    /// evidence; the engine itself uses evidence up to 5 s old.
    pub evidence_ms: i64,
    /// How long a page's read waits for its failed request's network error,
    /// which main may hear just after the page.
    pub read_evidence_wait_ms: i64,
    /// How many network errors each provider keeps for those reads.
    pub read_evidence_kept: i32,
}

/// The route processes' own limits (#1499): the Go route bridge on Android
/// and the desktop's route-sidecar and route-dispatcher, which receive them
/// in their configuration line, and the desktop's waits on those processes.
/// Android's bridge runs with the same values, which its tests pin to these.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteTransportLimits {
    /// How long a route process waits for its configuration line.
    pub input_ms: i64,
    /// A route's startup, from its configuration to ready.
    pub startup_ms: i64,
    /// A native (OpenVPN or OpenConnect) route's startup, which allows for its
    /// preparation.
    pub native_startup_ms: i64,
    /// A native route's own preparation.
    pub native_preparation_ms: i64,
    /// A route process's cleanup after it stops.
    pub cleanup_ms: i64,
    /// The dispatcher's startup.
    pub dispatcher_startup_ms: i64,
    /// How long a client connection may take to send its request headers.
    pub header_ms: i64,
    /// The most bytes of a request's or a reply's headers a route reads.
    pub header_bytes: i64,
    /// One upstream connection's dial, and a forwarded request's send.
    pub dial_ms: i64,
    /// A WireGuard endpoint name's lookup.
    pub endpoint_dns_ms: i64,
    /// One DNS query's exchange inside a WireGuard tunnel.
    pub packet_dns_query_ms: i64,
    /// How long a tunnel lasts with no progress in either direction.
    pub tunnel_idle_ms: i64,
    /// A route's concurrent client connections.
    pub route_connections: i64,
    /// The dispatcher's concurrent authenticated client connections.
    pub dispatcher_connections: i64,
    /// The dispatcher's connections still sending their request headers.
    pub dispatcher_pending: i64,
    /// How long one of those may take.
    pub dispatcher_pending_ms: i64,
    /// How often a route summarizes one repeated refusal for the diagnostic
    /// lines: the first is reported at once, its repeats once a window.
    pub refusal_window_ms: i64,
    /// The distinct refused hosts a route tracks in one window; further ones
    /// are counted together without their host.
    pub refusal_keys: i64,
    /// The desktop's wait for a route process to report ready: above the
    /// native startup.
    pub ready_ms: i64,
    /// The desktop's wait for an update's acknowledgement, and for a route
    /// process's list of kinds.
    pub apply_ms: i64,
    /// The desktop's wait for a stopped route process to exit before it
    /// kills it: above the cleanup.
    pub stop_ms: i64,
}

/// The route processes' limits: 5 s for input, 20 s to start a route (35 s
/// for a native route, whose preparation has 30 s), 5 s to clean up, 5 s to
/// start the dispatcher, 15 s and 8192 bytes for request headers, 30 s to
/// dial, 15 s for a WireGuard endpoint lookup and 3 s for each DNS query in
/// its tunnel, 5 min of tunnel idleness, 16 connections a route and 64 for
/// the dispatcher with 16 pending for 5 s, and a refusal summary every 30 s
/// for up to 32 hosts; the desktop waits 40 s for ready, 5 s for an
/// acknowledgement and 7 s for an exit.
#[export]
pub fn route_transport_limits() -> RouteTransportLimits {
    RouteTransportLimits {
        input_ms: 5_000,
        startup_ms: 20_000,
        native_startup_ms: 35_000,
        native_preparation_ms: 30_000,
        cleanup_ms: 5_000,
        dispatcher_startup_ms: 5_000,
        header_ms: 15_000,
        header_bytes: 8_192,
        dial_ms: 30_000,
        endpoint_dns_ms: 15_000,
        packet_dns_query_ms: 3_000,
        tunnel_idle_ms: 300_000,
        route_connections: 16,
        dispatcher_connections: 64,
        dispatcher_pending: 16,
        dispatcher_pending_ms: 5_000,
        refusal_window_ms: 30_000,
        refusal_keys: 32,
        ready_ms: 40_000,
        apply_ms: 5_000,
        stop_ms: 7_000,
    }
}

/// The shortest and longest local proxy credential a route process accepts.
const ROUTE_CREDENTIAL_LENGTH: std::ops::RangeInclusive<usize> = 16..=128;

/// Whether `value` is a route process's local proxy credential (its
/// username, password or realm): 16 to 128 of `A-Za-z0-9_-`, the base64url
/// alphabet. The host makes them fresh for each process; the Go route
/// bridge's own check is pinned to these vectors.
#[export]
pub fn route_credential_valid(value: String) -> bool {
    ROUTE_CREDENTIAL_LENGTH.contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// The desktop route dispatcher's limits: 3 restarts, a 15 s probe, 60 s of
/// evidence, and a 500 ms wait for a read's error among the last 16.
#[export]
pub fn route_dispatch_limits() -> RouteDispatchLimits {
    RouteDispatchLimits {
        dispatcher_restarts: 3,
        probe_ms: 15_000,
        evidence_ms: 60_000,
        read_evidence_wait_ms: 500,
        read_evidence_kept: 16,
    }
}
