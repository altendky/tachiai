import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore

/// The gateway's requests to the provider, in memory only. Each address, also
/// a redirect's, is asked for only when `admit` allows it. Everything runs on
/// `queue`.
final class GatewayUpstream: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    enum Failure: Error, Equatable {
        case notAdmitted
        case status(Int)
        case tooLarge
        case transport
    }

    private struct Transfer {
        let limit: Int
        let data: (Data) -> Void
        let done: (Result<URL, Failure>) -> Void
        var received = 0
        var refusal: Failure?
    }

    private let admit: @Sendable (URL) -> Bool
    private var session: URLSession!
    private var transfers: [Int: Transfer] = [:]
    /// Requests and redirects that were not admitted.
    private(set) var refused = 0

    init(queue: DispatchQueue, admit: @escaping @Sendable (URL) -> Bool) {
        self.admit = admit
        super.init()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = Double(nativeHostLimits().httpsGetTimeoutMs) / 1000
        // A route's proxy would go into `proxyConfigurations` here.
        let operations = OperationQueue()
        operations.maxConcurrentOperationCount = 1
        operations.underlyingQueue = queue
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: operations)
    }

    /// Asks for `address`, giving its body as it arrives. `done` gets the
    /// address that answered, after any redirects.
    @discardableResult
    func get(
        _ address: URL, limit: Int, data: @escaping (Data) -> Void, done: @escaping (Result<URL, Failure>) -> Void
    ) -> URLSessionTask? {
        guard admit(address) else {
            refused += 1
            done(.failure(.notAdmitted))
            return nil
        }
        let task = session.dataTask(with: address)
        transfers[task.taskIdentifier] = Transfer(limit: limit, data: data, done: done)
        task.resume()
        return task
    }

    func close() { session.invalidateAndCancel() }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        if let address = request.url, admit(address) { return completionHandler(request) }
        refused += 1
        transfers[task.taskIdentifier]?.refusal = .notAdmitted
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            if transfers[dataTask.taskIdentifier]?.refusal == nil {
                transfers[dataTask.taskIdentifier]?.refusal = .status(status)
            }
            return completionHandler(.cancel)
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard var transfer = transfers[dataTask.taskIdentifier], transfer.refusal == nil else { return }
        transfer.received += data.count
        if transfer.received > transfer.limit { transfer.refusal = .tooLarge }
        transfers[dataTask.taskIdentifier] = transfer
        if transfer.refusal == nil { transfer.data(data) } else { dataTask.cancel() }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let transfer = transfers.removeValue(forKey: task.taskIdentifier) else { return }
        if let refusal = transfer.refusal {
            transfer.done(.failure(refusal))
        } else if error == nil, let address = task.response?.url {
            transfer.done(.success(address))
        } else {
            transfer.done(.failure(.transport))
        }
    }
}
