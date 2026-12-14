import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore

/// How a feed's request failed, for its recovery and the routes' (Android's
/// `NativePlaybackTransportFailure`). It names no address and no text.
public struct RequestEvidence: Equatable, Sendable {
    /// How the connection failed, if it did.
    let transport: TransportRecord?
    /// The status the provider refused it with, if it answered.
    let httpStatus: Int32?
    let stage: MediaFailureStage
    private let at = ContinuousClock.now

    init(transport: TransportRecord? = nil, httpStatus: Int32? = nil, stage: MediaFailureStage = .requestOpen) {
        self.transport = transport
        self.httpStatus = httpStatus
        self.stage = stage
    }

    /// A request that never reached the provider, as `transport` says; nil when
    /// it may have.
    init?(unavailable transport: TransportRecord?) {
        guard let transport, routeTransportRetryable(evidence: transportRecordEvidence(record: transport)) else { return nil }
        self.init(transport: transport)
    }

    var ageMs: Int64 { Int64((.now - at) / .milliseconds(1)) }

    /// What the core's automatic recovery takes of it.
    var forRecovery: FeedFailureEvidence {
        FeedFailureEvidence(
            transport: transport.map { mediaTransportEvidence(record: $0, stage: stage, ageMs: ageMs) },
            http: httpStatus.map { MediaHttpEvidence(stage: stage, ageMs: ageMs, status: $0) },
            player: nil, periodBoundaryAgeMs: nil)
    }

    /// What tells the route engine whether the feed's route is to blame.
    var forRoutes: RouteFeedTransport? {
        transport.map { RouteFeedTransport(evidence: transportRecordEvidence(record: $0), ageMs: ageMs) }
    }
}

extension TransportRecord {
    /// A request's failure with `error`, an `NSURLErrorDomain` code, as the
    /// core classifies it. `metrics` are the request's, if they arrived.
    /// `usingProxy`: it went through its route's local proxy.
    init(
        urlError code: Int, metrics: URLSessionTaskMetrics?, bodyReadStarted: Bool, usingProxy: Bool = false,
        routeActive: Bool? = true, localCancellation: Bool = false
    ) {
        let times = metrics?.transactionMetrics.last.map { last in
            UrlSessionTimes(
                domainLookup: last.domainLookupStartDate != nil, connect: last.connectStartDate != nil,
                secureConnection: last.secureConnectionStartDate != nil, request: last.requestStartDate != nil,
                response: last.responseStartDate != nil, reusedConnection: last.isReusedConnection,
                tunnelled: usingProxy && last.request.url?.scheme == "https")
        }
        self = routedRequestFailure(
            input: RoutedFailureInput(
                error: urlErrorKind(code: Int64(code)), carried: nil,
                connectStatus: times.flatMap { urlSessionConnectStatus(code: Int64(code), times: $0) },
                localCancellation: localCancellation, routeActive: routeActive, setupExpired: false, usingProxy: usingProxy,
                phaseAvailable: times != nil, callPhase: times.map { urlSessionCallPhase(times: $0) } ?? .notStarted,
                bodyReadStarted: bodyReadStarted)
        ).record
    }
}
