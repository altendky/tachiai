import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(Network)
import Network
#endif
import TachiaiCore

/// What a gateway asks a provider for.
public typealias GatewayRequest = LiveGatewayRequest

/// The gateway's requests to the provider, in memory only, with the core's
/// limits for media requests. Each address is asked for only when `admit`
/// allows it, and a redirect is not followed. Everything runs on `queue`, and
/// through one session, which `configure` gives the feed's route.
final class GatewayUpstream: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private struct Transfer {
        let request: GatewayRequest
        let measured: Bool
        let data: (Data) -> Void
        let done: (LiveGatewayFailure?) -> Void
        var received: Int64 = 0
        var refusal: LiveGatewayFailure?
        var deadline: DispatchWorkItem?
        var answered = false
        /// Its deadline passed.
        var late = false
        var metrics: URLSessionTaskMetrics?
    }

    private let queue: DispatchQueue
    private let admit: @Sendable (URL, GatewayRequest) -> Bool
    private let limits: MediaRequestLimits
    private var session: URLSession!
    private var transfers: [Int: Transfer] = [:]
    /// What the measured transfers brought since the last one ended, as
    /// Media3's bandwidth meter counts it.
    private var measuring = 0
    private var measuredSince: Int64 = 0
    private var measuredBytes: Int64 = 0
    /// How the request whose `done` is called with a failure failed, if the
    /// connection or the provider's status did.
    private(set) var evidence: RequestEvidence?
    private(set) var speed = LiveGatewaySpeed(transfers: [])
    /// The clock of `speed`.
    private let clock: () -> Int64
    /// The session's requests go through a route's local proxy.
    private let usingProxy: Bool
    /// The session raises an exception when it is asked once it ended.
    private var closed = false

    init(
        queue: DispatchQueue, limits: MediaRequestLimits = mediaRequestLimits(), clock: (() -> Int64)? = nil,
        configure: (URLSessionConfiguration) -> Void = { _ in }, admit: @escaping @Sendable (URL, GatewayRequest) -> Bool
    ) {
        let began = ContinuousClock.now
        self.clock = clock ?? { Int64((.now - began) / .milliseconds(1)) }
        self.queue = queue
        self.limits = limits
        self.admit = admit
        let configuration = URLSessionConfiguration.ephemeral
        configure(configuration)
        #if canImport(Network)
        usingProxy = !configuration.proxyConfigurations.isEmpty
        #else
        usingProxy = false
        #endif
        super.init()
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // Each transfer's own deadline comes first.
        configuration.timeoutIntervalForRequest = Double(limits.headersMs) / 1000 * 2
        let operations = OperationQueue()
        operations.maxConcurrentOperationCount = 1
        operations.underlyingQueue = queue
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: operations)
    }

    /// Asks for `address`, giving its body as it arrives, and calls `done`
    /// with what went wrong, if anything did; nothing after `close()`.
    /// `measured` transfers count for the network's speed.
    func get(
        _ address: URL, as request: GatewayRequest, measured: Bool = false, data: @escaping (Data) -> Void,
        done: @escaping (LiveGatewayFailure?) -> Void
    ) -> URLSessionTask? {
        guard !closed else { return nil }
        guard admit(address, request) else {
            done(.notAdmitted)
            return nil
        }
        var asking = URLRequest(url: address)
        asking.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let task = session.dataTask(with: asking)
        transfers[task.taskIdentifier] = Transfer(request: request, measured: measured, data: data, done: done)
        wait(for: task, ms: limits.headersMs)
        task.resume()
        return task
    }

    var nowMs: Int64 { clock() }

    /// Ends every request; none calls back any more.
    func close() {
        closed = true
        transfers.values.forEach { $0.deadline?.cancel() }
        transfers = [:]
        session.invalidateAndCancel()
    }

    private func wait(for task: URLSessionTask, ms: Int32) {
        transfers[task.taskIdentifier]?.deadline?.cancel()
        let deadline = DispatchWorkItem { [weak self, weak task] in
            guard let task else { return }
            self?.transfers[task.taskIdentifier]?.late = true
            task.cancel()
        }
        transfers[task.taskIdentifier]?.deadline = deadline
        queue.asyncAfter(deadline: .now() + .milliseconds(Int(ms)), execute: deadline)
    }

    private func refuse(_ task: URLSessionTask, _ failure: LiveGatewayFailure) {
        if transfers[task.taskIdentifier]?.refusal == nil { transfers[task.taskIdentifier]?.refusal = failure }
    }

    private func limit(_ request: GatewayRequest) -> Int64 {
        switch request {
        case .playlist: Int64(limits.manifestBytes)
        case .segment: Int64(limits.responseBytes)
        case .key: Int64(hlsKeyBytes())
        }
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        refuse(task, .noAnswer)
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        guard let transfer = transfers[dataTask.taskIdentifier] else { return completionHandler(.cancel) }
        let status = (response as? HTTPURLResponse).map { Int32($0.statusCode) }
        let admission = mediaResponseAdmission(
            check: MediaResponseCheck(
                manifest: transfer.request == .playlist, httpStatus: status, position: 0, requestedBytes: nil,
                declaredBytes: response.expectedContentLength >= 0 ? response.expectedContentLength : nil,
                limitBytes: limit(transfer.request)))
        switch admission {
        case .accepted:
            transfers[dataTask.taskIdentifier]?.answered = true
            if transfer.measured {
                if measuring == 0 { measuredSince = nowMs }
                measuring += 1
            }
            wait(for: dataTask, ms: limits.stallMs)
            return completionHandler(.allow)
        case .rejected(let status, _): refuse(dataTask, .answered(httpStatus: status ?? 0))
        case .rangeNotHonored: refuse(dataTask, .noAnswer)
        case .limitReached: refuse(dataTask, .tooLarge)
        }
        completionHandler(.cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard var transfer = transfers[dataTask.taskIdentifier], transfer.refusal == nil else { return }
        transfer.received += Int64(data.count)
        transfers[dataTask.taskIdentifier] = transfer
        guard transfer.received <= limit(transfer.request) else {
            refuse(dataTask, .tooLarge)
            return dataTask.cancel()
        }
        if transfer.measured { measuredBytes += Int64(data.count) }
        wait(for: dataTask, ms: limits.stallMs)
        transfer.data(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        transfers[task.taskIdentifier]?.metrics = metrics
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
        transfer.deadline?.cancel()
        if transfer.measured, transfer.answered { measured() }
        evidence = evidence(of: transfer, error)
        transfer.done(
            transfer.refusal ?? (error == nil ? nil : transfer.received > 0 ? .partialBody : .noAnswer))
        evidence = nil
    }

    private func evidence(of transfer: Transfer, _ error: (any Error)?) -> RequestEvidence? {
        if let refusal = transfer.refusal {
            guard case .answered(let status) = refusal else { return nil }
            return RequestEvidence(httpStatus: status)
        }
        guard let code = (error as? URLError)?.code else { return nil }
        // Apple's URLSession may hand over an answer only with its first bytes
        // of body, so its metrics tell of one that stopped after the headers.
        let began = transfer.metrics?.transactionMetrics.last?.responseStartDate != nil
        return RequestEvidence(
            transport: TransportRecord(
                urlError: (transfer.late ? .timedOut : code).rawValue, metrics: transfer.metrics,
                bodyReadStarted: transfer.answered, usingProxy: usingProxy,
                localCancellation: code == .cancelled && !transfer.late),
            stage: transfer.answered || began ? .requestRead : .requestOpen)
    }

    private func measured() {
        measuring -= 1
        let now = nowMs
        // Within the same millisecond they count with the one that ended in it,
        // or else with the next.
        guard now > measuredSince || speed.transfers.last?.endedMs == now else { return }
        speed = liveGatewaySpeedAdd(speed: speed, bytes: measuredBytes, elapsedMs: now - measuredSince, nowMs: now)
        measuredSince = now
        measuredBytes = 0
    }
}
