//! Retryable classification (R3), ported from Android's
//! `ProviderRouteStartup.kt` and `ProviderTransportFailure.kt`. The host
//! supplies a reason and evidence, never a `retryable` flag, so platforms
//! cannot drift.

use crate::export;
use crate::feed::{ProviderStartupFailure, TransportFailure};

/// Android's routed provider requests (`RoutedHttpsConnection`, OkHttp
/// through the route's local proxy): a request that waits on its whole
/// answer, its body included, ends 30 s after it starts; a media segment,
/// whose body may keep arriving, instead has 30 s until its answer is
/// accepted and no overall limit after that (#1263). Requests on the System
/// network have neither.
const ROUTED_CALL_MS: i32 = 30_000;
const ROUTED_MEDIA_SETUP_MS: i32 = 30_000;

/// The time limits a configured route adds to each provider request. A
/// request that runs out failed without a usable answer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RoutedRequestLimits {
    /// The whole request, from its start to the end of its body: every
    /// routed request but a media segment (manifests, playlists,
    /// initialization segments and control requests).
    pub call_ms: i32,
    /// A media segment, from its start until its answer (status and
    /// headers) is accepted.
    pub media_setup_ms: i32,
}

/// The time limits a configured route adds to each provider request.
#[export]
pub fn routed_request_limits() -> RoutedRequestLimits {
    RoutedRequestLimits {
        call_ms: ROUTED_CALL_MS,
        media_setup_ms: ROUTED_MEDIA_SETUP_MS,
    }
}

/// The request phase a transport failure was observed in.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportPhase {
    Unknown,
    Dns,
    Connect,
    Tls,
    Request,
    Response,
}

/// Request-local transport evidence. A timeout without a known pre-TLS phase
/// is not proof that the route was unavailable; diagnostic exception kinds
/// never take part.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteTransportEvidence {
    pub failure: TransportFailure,
    pub phase: TransportPhase,
    pub local_cancellation: bool,
}

/// Why a startup attempt, or a whole startup, selected no route.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct StartupRejection {
    pub reason: ProviderStartupFailure,
    pub transport: Option<RouteTransportEvidence>,
}

impl StartupRejection {
    pub(crate) fn of(reason: ProviderStartupFailure) -> Self {
        Self {
            reason,
            transport: None,
        }
    }
}

/// Whether transport evidence shows the route itself was unavailable: DNS or
/// connection failures, or a timeout proven to be before TLS, and never a
/// local cancellation.
#[export]
pub fn route_transport_retryable(evidence: RouteTransportEvidence) -> bool {
    !evidence.local_cancellation
        && match evidence.failure {
            TransportFailure::Dns | TransportFailure::Connect => true,
            TransportFailure::Timeout => {
                matches!(
                    evidence.phase,
                    TransportPhase::Dns | TransportPhase::Connect
                )
            }
            _ => false,
        }
}

/// Whether a startup walk may try the next configured route after this
/// rejection: an unavailable configuration, or a transport failure whose
/// evidence shows route unavailability. Every provider answer is terminal.
#[export]
pub fn startup_rejection_retryable(rejection: StartupRejection) -> bool {
    rejection.reason == ProviderStartupFailure::ConfigurationUnavailable
        || rejection.reason == ProviderStartupFailure::Transport
            && rejection.transport.is_some_and(route_transport_retryable)
}

/// What a provider's failed startup read answered, as the host normalized
/// it: Android's ABEMA catalog failure (`CatalogFailure`) or Twitch session
/// state, the web's ABEMA channel error or Twitch account reason.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StartupReadFailure {
    /// The provider needs an account action: ABEMA's catalog lost access
    /// (`ACCESS_REQUIRED`); Twitch's grant is missing or must reconnect.
    AccessRequired,
    /// The host superseded or paused the read.
    Cancelled,
    /// The provider limited the read's rate.
    RateLimited,
    /// The read's input or the provider's answer was refused as malformed:
    /// ABEMA's `INVALID_INPUT`; Twitch's invalid response or a client, user
    /// or scope mismatch.
    Malformed,
    /// The read ran out of time (ABEMA's viewer account check).
    Deadline,
    /// The read's route was replaced while it ran (ABEMA's viewer account
    /// check).
    Revoked,
    /// Any other failure, such as a temporary one.
    Other,
}

/// A provider's failed startup read over one route.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct StartupRead {
    /// The transport evidence of its failed request, if any.
    pub transport: Option<RouteTransportEvidence>,
    pub failure: StartupReadFailure,
    /// Whether the read saw an HTTP status from the provider.
    pub http_status_seen: bool,
    /// Whether the read's resources were confirmed released.
    pub cleanup_confirmed: bool,
}

/// Why a provider's failed startup read rejected its route, ported from
/// Android's `AbemaChannelStartupObservation.rejection` and
/// `twitchStartupRejection`: unconfirmed cleanup first, then transport
/// evidence (TLS or other transport, with the evidence), then the read's
/// failure, then an HTTP status, and otherwise unknown.
#[export]
pub fn provider_startup_rejection(read: StartupRead) -> StartupRejection {
    if !read.cleanup_confirmed {
        return StartupRejection::of(ProviderStartupFailure::CleanupUnconfirmed);
    }
    if let Some(evidence) = read.transport {
        return StartupRejection {
            reason: if evidence.failure == TransportFailure::Tls {
                ProviderStartupFailure::Tls
            } else {
                ProviderStartupFailure::Transport
            },
            transport: Some(evidence),
        };
    }
    StartupRejection::of(match read.failure {
        StartupReadFailure::AccessRequired => ProviderStartupFailure::Authentication,
        StartupReadFailure::Cancelled => ProviderStartupFailure::Cancelled,
        StartupReadFailure::RateLimited => ProviderStartupFailure::RateLimited,
        StartupReadFailure::Malformed => ProviderStartupFailure::Malformed,
        StartupReadFailure::Deadline => ProviderStartupFailure::Deadline,
        StartupReadFailure::Revoked => ProviderStartupFailure::Revoked,
        StartupReadFailure::Other if read.http_status_seen => ProviderStartupFailure::Http,
        StartupReadFailure::Other => ProviderStartupFailure::Unknown,
    })
}

/// Desktop's transport evidence for a Chromium network error (D6): its
/// `net::` name with or without that prefix (`ERR_NAME_NOT_RESOLVED`), or
/// `ROUTE_REFUSED` for the route dispatcher's refusal of a failed route.
/// `None` for an error that is not transport evidence. The desktop adapter
/// settles this table against observed errors before relying on it.
#[export]
pub fn chromium_transport_evidence(error: String) -> Option<RouteTransportEvidence> {
    let name = error.strip_prefix("net::").unwrap_or(&error);
    let evidence = |failure, phase| RouteTransportEvidence {
        failure,
        phase,
        local_cancellation: false,
    };
    Some(match name {
        "ERR_NAME_NOT_RESOLVED" | "ERR_NAME_RESOLUTION_FAILED" | "ERR_DNS_SERVER_FAILED" => {
            evidence(TransportFailure::Dns, TransportPhase::Dns)
        }
        "ERR_DNS_TIMED_OUT" => evidence(TransportFailure::Timeout, TransportPhase::Dns),
        "ERR_CONNECTION_REFUSED"
        | "ERR_CONNECTION_FAILED"
        | "ERR_ADDRESS_UNREACHABLE"
        | "ERR_INTERNET_DISCONNECTED"
        | "ERR_PROXY_CONNECTION_FAILED"
        | "ERR_TUNNEL_CONNECTION_FAILED"
        | "ERR_SOCKS_CONNECTION_FAILED"
        | "ERR_SOCKS_CONNECTION_HOST_UNREACHABLE"
        | "ROUTE_REFUSED" => evidence(TransportFailure::Connect, TransportPhase::Connect),
        "ERR_CONNECTION_TIMED_OUT" => evidence(TransportFailure::Timeout, TransportPhase::Connect),
        "ERR_SSL_PROTOCOL_ERROR" | "ERR_SSL_VERSION_OR_CIPHER_MISMATCH" => {
            evidence(TransportFailure::Tls, TransportPhase::Tls)
        }
        name if name.starts_with("ERR_CERT_") => {
            evidence(TransportFailure::Tls, TransportPhase::Tls)
        }
        "ERR_TIMED_OUT" => evidence(TransportFailure::Timeout, TransportPhase::Unknown),
        "ERR_CONNECTION_RESET"
        | "ERR_CONNECTION_CLOSED"
        | "ERR_EMPTY_RESPONSE"
        | "ERR_NETWORK_CHANGED" => evidence(TransportFailure::Unknown, TransportPhase::Unknown),
        "ERR_ABORTED" => RouteTransportEvidence {
            failure: TransportFailure::Cancelled,
            phase: TransportPhase::Unknown,
            local_cancellation: true,
        },
        _ => return None,
    })
}
