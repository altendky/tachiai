//! A routed request's failure classification, limits and header grammar
//! (#1379), ported from Android's `ProviderTransportFailure.kt` and
//! `RoutedHttpsConnection.kt`. The host maps its platform's errors to
//! [`TransportExceptionKind`] and the status its own loopback route answered
//! a `CONNECT` with; which evidence they make is decided here. Diagnostic
//! detail (the exception kind, operation and category) never takes part in a
//! retry decision ([`super::route_transport_retryable`]).

use crate::export;
use crate::feed::TransportFailure;

use super::transport::{RouteTransportEvidence, TransportPhase};

/// The class of a failed request's error, in the host's order of
/// precedence (Android's `ProviderTransportExceptionKind`): TLS handshake,
/// TLS peer and other TLS errors, DNS, connection, socket timeout, protocol,
/// end of stream, other socket errors, a closed channel, an interrupted
/// read or write, any other I/O error, and anything else.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportExceptionKind {
    Unknown,
    TlsHandshake,
    TlsPeer,
    TlsOther,
    Dns,
    Connect,
    SocketTimeout,
    Protocol,
    Eof,
    Socket,
    ChannelClosed,
    InterruptedIo,
    Io,
    Other,
    /// The host's own loopback route refused the `CONNECT`; the route
    /// bridge logs its reason.
    RouteRefused,
}

/// The step of a request a transport failure was observed in, for
/// diagnostics (Android's `ProviderTransportOperation`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportOperation {
    Unknown,
    Call,
    Dns,
    Connect,
    Tls,
    RequestHeaders,
    RequestHeadersComplete,
    RequestBody,
    ResponseHeaders,
    ResponseBody,
}

/// A request's transport evidence with its diagnostic detail (Android's
/// `ProviderTransportEvidence`). Only `failure`, `phase` and
/// `local_cancellation` take part in decisions.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TransportRecord {
    pub failure: TransportFailure,
    pub phase: TransportPhase,
    pub local_cancellation: bool,
    pub exception_kind: TransportExceptionKind,
    pub operation: TransportOperation,
    pub phase_available: bool,
    pub proxy_present: bool,
}

impl TransportRecord {
    fn of(failure: TransportFailure, exception_kind: TransportExceptionKind) -> Self {
        Self {
            failure,
            phase: TransportPhase::Unknown,
            local_cancellation: false,
            exception_kind,
            operation: TransportOperation::Unknown,
            phase_available: false,
            proxy_present: false,
        }
    }
}

/// The decision-making part of a record.
#[export]
pub fn transport_record_evidence(record: TransportRecord) -> RouteTransportEvidence {
    RouteTransportEvidence {
        failure: record.failure,
        phase: record.phase,
        local_cancellation: record.local_cancellation,
    }
}

/// The failure an error of this kind is: a TLS error is TLS, a DNS error
/// DNS, a connection error a connect failure, a socket timeout a timeout and
/// another interrupted read or write a cancellation; anything else is
/// unknown.
fn failure_of(kind: TransportExceptionKind) -> TransportFailure {
    use TransportExceptionKind as K;
    match kind {
        K::TlsHandshake | K::TlsPeer | K::TlsOther => TransportFailure::Tls,
        K::Dns => TransportFailure::Dns,
        K::Connect => TransportFailure::Connect,
        K::SocketTimeout => TransportFailure::Timeout,
        K::InterruptedIo => TransportFailure::Cancelled,
        _ => TransportFailure::Unknown,
    }
}

/// The evidence of a failed request's error, from its kind alone, with no
/// phase (Android's `providerTransportEvidence` for an error that carries no
/// evidence of its own).
#[export]
pub fn transport_error_record(kind: TransportExceptionKind) -> TransportRecord {
    TransportRecord::of(failure_of(kind), kind)
}

/// The kind of a failed request's error on Apple's platforms, by its code in
/// `NSURLErrorDomain` (`NSURLError.h`), as Android names the same failures: a
/// device without a usable connection cannot look a host up there.
#[export]
pub fn url_error_kind(code: i64) -> TransportExceptionKind {
    use TransportExceptionKind as K;
    match code {
        // cancelled
        -999 => K::InterruptedIo,
        // timedOut
        -1001 => K::SocketTimeout,
        // cannotFindHost, dnsLookupFailed, notConnectedToInternet,
        // internationalRoamingOff, callIsActive, dataNotAllowed
        -1003 | -1006 | -1009 | -1020..=-1018 => K::Dns,
        // cannotConnectToHost
        -1004 => K::Connect,
        // networkConnectionLost
        -1005 => K::Socket,
        // httpTooManyRedirects, redirectToNonExistentLocation,
        // badServerResponse, cannotDecodeRawData, cannotDecodeContentData,
        // cannotParseResponse
        -1007 | -1010 | -1011 | -1017..=-1015 => K::Protocol,
        // secureConnectionFailed
        -1200 => K::TlsHandshake,
        // serverCertificateHasBadDate to serverCertificateNotYetValid
        -1204..=-1201 => K::TlsPeer,
        // clientCertificateRejected, clientCertificateRequired
        -1206 | -1205 => K::TlsOther,
        // unknown
        -1 => K::Unknown,
        _ => K::Other,
    }
}

/// What the metrics of a `URLSession` request's last transaction say it
/// started: each field is whether that date is there.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct UrlSessionTimes {
    pub domain_lookup: bool,
    pub connect: bool,
    pub secure_connection: bool,
    pub request: bool,
    pub response: bool,
    /// It used a connection that was already there.
    pub reused_connection: bool,
    /// The request went through the route's local proxy to an HTTPS host.
    pub tunnelled: bool,
}

/// How far a `URLSession` request got. One through the route's proxy that
/// started no TLS on its own connection still waited for the proxy's answer
/// to its `CONNECT`, so it was connecting.
#[export]
pub fn url_session_call_phase(times: UrlSessionTimes) -> RoutedCallPhase {
    use RoutedCallPhase as P;
    if times.response {
        P::ResponseHeaders
    } else if times.tunnelled && !times.reused_connection && !times.secure_connection {
        P::Connect
    } else if times.request {
        P::RequestHeaders
    } else if times.secure_connection {
        P::Tls
    } else if times.connect {
        P::Connect
    } else if times.domain_lookup {
        P::Dns
    } else {
        P::Call
    }
}

/// What the route's local proxy answered a `URLSession` request's `CONNECT`
/// with. `URLSession` names no status: it reports every refusal as a lost
/// connection, also that of a host the route is not for, which the host's own
/// purposes prevent. So one that was lost while it waited for that answer
/// counts as a failed dial (502), and any other failure as no answer.
#[export]
pub fn url_session_connect_status(code: i64, times: UrlSessionTimes) -> Option<i32> {
    const NETWORK_CONNECTION_LOST: i64 = -1005;
    (code == NETWORK_CONNECTION_LOST
        && times.tunnelled
        && url_session_call_phase(times) == RoutedCallPhase::Connect)
        .then_some(502)
}

/// Where a routed request had got to, as its call's events reported it
/// (Android's `RoutedHttpsCallPhase`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RoutedCallPhase {
    NotStarted,
    Call,
    Dns,
    Connect,
    Tls,
    RequestHeaders,
    RequestHeadersComplete,
    RequestBody,
    ResponseHeaders,
    ResponseBody,
}

/// A routed request's failure diagnostic category (Android's
/// `RoutedHttpsFailureCategory`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RoutedFailureCategory {
    TlsHandshake,
    TlsPeer,
    TlsOther,
    SocketTimeout,
    Dns,
    Connect,
    Protocol,
    InterruptedIo,
    Io,
    Other,
    RouteRefused,
}

/// What a host knows when one of its routed requests fails.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RoutedFailureInput {
    /// The kind of the error itself.
    pub error: TransportExceptionKind,
    /// The evidence the error already carries, when it does.
    pub carried: Option<TransportRecord>,
    /// The status the host's own loopback route answered the request's
    /// `CONNECT` with, when the error is exactly the HTTP client's report
    /// of that answer.
    pub connect_status: Option<i32>,
    /// The host itself disconnected the request.
    pub local_cancellation: bool,
    /// Whether the route was still active, or `None` when that was not
    /// asked (after a local cancellation) or could not be read.
    pub route_active: Option<bool>,
    /// A media segment's answer missed its setup deadline.
    pub setup_expired: bool,
    /// The request went through the route's local proxy.
    pub using_proxy: bool,
    /// The request's call events were observed.
    pub phase_available: bool,
    /// The step those events last reported.
    pub call_phase: RoutedCallPhase,
    /// A read of the response body had started.
    pub body_read_started: bool,
}

/// A routed request's classified failure.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RoutedFailure {
    pub record: TransportRecord,
    pub category: RoutedFailureCategory,
    /// The route was read and found inactive.
    pub route_inactive_observed: bool,
}

fn observed_phase(phase: RoutedCallPhase) -> TransportPhase {
    use RoutedCallPhase as P;
    match phase {
        P::Dns => TransportPhase::Dns,
        P::Connect => TransportPhase::Connect,
        P::Tls => TransportPhase::Tls,
        P::RequestHeaders | P::RequestHeadersComplete | P::RequestBody => TransportPhase::Request,
        P::ResponseHeaders | P::ResponseBody => TransportPhase::Response,
        P::NotStarted | P::Call => TransportPhase::Unknown,
    }
}

fn operation_of(phase: RoutedCallPhase) -> TransportOperation {
    use RoutedCallPhase as P;
    use TransportOperation as O;
    match phase {
        P::NotStarted => O::Unknown,
        P::Call => O::Call,
        P::Dns => O::Dns,
        P::Connect => O::Connect,
        P::Tls => O::Tls,
        P::RequestHeaders => O::RequestHeaders,
        P::RequestHeadersComplete => O::RequestHeadersComplete,
        P::RequestBody => O::RequestBody,
        P::ResponseHeaders => O::ResponseHeaders,
        P::ResponseBody => O::ResponseBody,
    }
}

fn category_of(kind: TransportExceptionKind) -> RoutedFailureCategory {
    use RoutedFailureCategory as C;
    use TransportExceptionKind as K;
    match kind {
        K::TlsHandshake => C::TlsHandshake,
        K::TlsPeer => C::TlsPeer,
        K::TlsOther => C::TlsOther,
        K::SocketTimeout => C::SocketTimeout,
        K::Dns => C::Dns,
        K::Connect => C::Connect,
        K::Protocol => C::Protocol,
        K::InterruptedIo => C::InterruptedIo,
        K::Eof | K::Socket | K::ChannelClosed | K::Io => C::Io,
        K::RouteRefused => C::RouteRefused,
        K::Unknown | K::Other => C::Other,
    }
}

/// Classify a routed request's failure (Android's
/// `RoutedHttpsConnection.rememberDiagnostic`), in this precedence:
///
/// - A local disconnect, or a route not known to be active, is a local
///   cancellation in the observed phase.
/// - A media segment whose answer missed its setup deadline timed out.
/// - Otherwise the error's own evidence, or its kind's, in the observed
///   phase when it names none. Through the route's proxy, a `CONNECT`
///   answered 400 or 403 is the route's refusal (an unknown failure, named
///   only in diagnostics), and 502 is the route's failed dial toward the
///   provider: connect evidence of route unavailability (#271).
///
/// The record keeps the error's exception kind, its operation (or the
/// observed one: the response body once a body read started) and whether
/// call events were observed.
#[export]
pub fn routed_request_failure(input: RoutedFailureInput) -> RoutedFailure {
    let cancelled = input.local_cancellation || input.route_active != Some(true);
    let phase = if input.phase_available {
        observed_phase(input.call_phase)
    } else {
        TransportPhase::Unknown
    };
    let answer = match input.connect_status {
        Some(status) if !cancelled && input.using_proxy => route_connect_answer(status),
        _ => RouteConnectAnswer::Other,
    };
    let route_refused = answer == RouteConnectAnswer::Refused;
    let route_unavailable = answer == RouteConnectAnswer::Unavailable;
    let mut classified = input
        .carried
        .unwrap_or_else(|| transport_error_record(input.error));
    if route_refused {
        classified.exception_kind = TransportExceptionKind::RouteRefused;
    } else if route_unavailable {
        classified.failure = TransportFailure::Connect;
        classified.phase = TransportPhase::Connect;
    }
    let mut record = if cancelled {
        TransportRecord {
            phase,
            local_cancellation: true,
            ..TransportRecord::of(TransportFailure::Cancelled, classified.exception_kind)
        }
    } else if input.setup_expired {
        TransportRecord {
            phase,
            ..TransportRecord::of(TransportFailure::Timeout, classified.exception_kind)
        }
    } else if classified.phase == TransportPhase::Unknown {
        TransportRecord {
            phase,
            ..classified
        }
    } else {
        classified
    };
    let operation = if !input.phase_available {
        TransportOperation::Unknown
    } else if input.body_read_started {
        TransportOperation::ResponseBody
    } else {
        operation_of(input.call_phase)
    };
    record.exception_kind = classified.exception_kind;
    record.operation = if classified.operation == TransportOperation::Unknown {
        operation
    } else {
        classified.operation
    };
    record.phase_available = classified.phase_available || input.phase_available;
    record.proxy_present = input.using_proxy;
    let category = if input.setup_expired && !cancelled {
        RoutedFailureCategory::SocketTimeout
    } else if route_refused {
        RoutedFailureCategory::RouteRefused
    } else {
        category_of(input.error)
    };
    RoutedFailure {
        record,
        category,
        route_inactive_observed: input.route_active == Some(false),
    }
}

/// The limits of a routed request's own connection.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RoutedConnectionLimits {
    /// The connect and read timeouts a new request starts with.
    pub default_timeout_ms: i32,
    /// The longest connect or read timeout a request may ask for; also what
    /// it gets when it asks for none.
    pub max_timeout_ms: i32,
    /// The largest request body.
    pub max_body_bytes: i32,
    /// How long closing a response waits to own its body.
    pub response_close_wait_ms: i32,
    /// The longest header name, in characters.
    pub max_header_name: i32,
    /// The longest header value, in UTF-16 code units.
    pub max_header_value: i32,
}

const MAX_TIMEOUT_MS: i32 = 15_000;

/// The limits of a routed request's own connection: 10 s connect and read
/// timeouts unless asked otherwise, at most 15 s each, a 64 KiB body and a
/// 1 s wait to close a response.
#[export]
pub fn routed_connection_limits() -> RoutedConnectionLimits {
    RoutedConnectionLimits {
        default_timeout_ms: 10_000,
        max_timeout_ms: MAX_TIMEOUT_MS,
        max_body_bytes: 64 * 1024,
        response_close_wait_ms: 1_000,
        max_header_name: 128,
        max_header_value: 8192,
    }
}

/// The connect or read timeout a routed request uses for the one it asked
/// for: at most 15 s, and 15 s when it asked for none (zero or less).
#[export]
pub fn routed_timeout_ms(requested_ms: i32) -> i32 {
    if requested_ms > 0 {
        requested_ms.min(MAX_TIMEOUT_MS)
    } else {
        MAX_TIMEOUT_MS
    }
}

fn token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&byte)
}

/// Whether a routed request may carry this header: a token name of 1 to 128
/// characters that is not `Proxy-Authorization` or `Proxy-Authenticate`
/// (the route's own), and a value of at most 8192 UTF-16 code units without
/// a carriage return or line feed.
#[export]
pub fn routed_request_header_valid(name: String, value: String) -> bool {
    let limits = routed_connection_limits();
    (1..=limits.max_header_name as usize).contains(&name.len())
        && name.bytes().all(token_byte)
        && value.encode_utf16().count() <= limits.max_header_value as usize
        && !value.contains(['\r', '\n'])
        && !name.eq_ignore_ascii_case("Proxy-Authorization")
        && !name.eq_ignore_ascii_case("Proxy-Authenticate")
}

/// What a routed request's method allows.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RoutedRequestMethod {
    /// The method may be sent at all: `GET`, `POST`, `PUT`, `OPTIONS` or
    /// `HEAD`.
    pub allowed: bool,
    /// A body may be written: an output request with `POST` or `PUT`.
    pub writable: bool,
    /// The request sends a body (perhaps empty): an output request, or any
    /// `POST` or `PUT`.
    pub sends_body: bool,
    /// The request may be a media segment whose body keeps arriving: a
    /// `GET` without output.
    pub progressing: bool,
}

/// What a routed request with `method` (and output when `output`) allows.
#[export]
pub fn routed_request_method(method: String, output: bool) -> RoutedRequestMethod {
    let method = method.as_str();
    let with_body = matches!(method, "POST" | "PUT");
    RoutedRequestMethod {
        allowed: matches!(method, "GET" | "POST" | "PUT" | "OPTIONS" | "HEAD"),
        writable: output && with_body,
        sends_body: output || with_body,
        progressing: method == "GET" && !output,
    }
}

/// How the host's own loopback route answered a request's `CONNECT`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteConnectAnswer {
    /// Any other status: not the route's own answer about the request.
    Other,
    /// 400 (malformed) or 403 (host or port refused): the route refused the
    /// request; the route bridge logs why.
    Refused,
    /// 502: the route's dial toward the provider host failed (a dead or
    /// refusing proxy, VPN or network), before any provider answer (#271).
    Unavailable,
}

/// What the status the host's own loopback route answered a `CONNECT` with
/// means.
#[export]
pub fn route_connect_answer(status: i32) -> RouteConnectAnswer {
    match status {
        400 | 403 => RouteConnectAnswer::Refused,
        502 => RouteConnectAnswer::Unavailable,
        _ => RouteConnectAnswer::Other,
    }
}
