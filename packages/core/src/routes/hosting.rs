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
