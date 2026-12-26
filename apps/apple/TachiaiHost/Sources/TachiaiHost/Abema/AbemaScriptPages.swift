import Foundation
import TachiaiCore

/// ABEMA's pages without a web view (#1980): the same scripts, run by the
/// core's page in QuickJS (`ScriptPage`), for Apple TV, which has no web
/// view, and as a debug choice on the iPhone. Its requests are made here, on
/// the page's route, and only those its policy allows, as a web view's are.
public struct AbemaScriptPages: AbemaPages {
    public init() {}

    public func open(_ contents: AbemaPageContents, through path: RoutePath) async throws -> any AbemaPage {
        try AbemaScriptPage(contents, path)
    }
}

private final class AbemaScriptPage: AbemaPage, @unchecked Sendable {
    private let page: ScriptPage
    private let requests: AbemaScriptRequests
    private let name: String

    init(_ contents: AbemaPageContents, _ path: RoutePath) throws {
        guard let address = URL(string: contents.address) else { throw URLError(.badURL) }
        let configuration = URLSessionConfiguration.ephemeral
        // A page's own cookies, as a web view's non-persistent store keeps
        // them, and nothing else.
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 60
        configuration.proxyConfigurations = try path.proxies()
        let requests = AbemaScriptRequests(configuration, address: address)
        page = ScriptPage(
            setup: ScriptPageSetup(
                address: contents.address, policy: contents.policy, scripts: contents.scripts, start: contents.start,
                userAgent: Self.userAgent, language: Locale.preferredLanguages.first ?? "en-US", platform: Self.platform,
                timeZone: TimeZone.current.identifier),
            host: requests)
        requests.page = page
        self.requests = requests
        name = contents.name
    }

    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: step.arguments.map { $0 as Any }, options: [.fragmentsAllowed]),
            let arguments = String(data: data, encoding: .utf8)
        else { return nil }
        do {
            return try await page.call(name: name, function: step.function, arguments: arguments)
        } catch {
            throw AbemaPageEnded()
        }
    }

    func close() async {
        page.close()
        requests.end()
    }

    /// As a web view on this device names itself.
    private static var userAgent: String {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        let os = "\(version.majorVersion)_\(version.minorVersion)" + (version.patchVersion > 0 ? "_\(version.patchVersion)" : "")
        #if os(tvOS)
        return "Mozilla/5.0 (Apple TV; CPU OS \(os) like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)"
        #else
        return "Mozilla/5.0 (iPhone; CPU iPhone OS \(os) like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
        #endif
    }

    private static var platform: String {
        #if os(tvOS)
        "AppleTV"
        #else
        "iPhone"
        #endif
    }
}

/// The page's requests, on its route's session.
private final class AbemaScriptRequests: NSObject, ScriptPageHost, URLSessionTaskDelegate, @unchecked Sendable {
    /// The most a request's answer may hold; the page bounds each one
    /// itself, more tightly.
    private static let answerBytes = 16 << 20

    weak var page: ScriptPage?
    private let lock = NSLock()
    private let address: URL
    private var session: URLSession?
    private var tasks: [UInt64: URLSessionDataTask] = [:]
    /// Requests that may follow a redirect, by task.
    private var follows: [Int: Bool] = [:]

    init(_ configuration: URLSessionConfiguration, address: URL) {
        self.address = address
        super.init()
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    func send(id: UInt64, request: ScriptRequest) {
        guard let url = URL(string: request.url) else {
            page?.received(id: id, response: nil)
            return
        }
        var asked = URLRequest(url: url)
        asked.httpMethod = request.method
        asked.httpBody = request.body
        for header in request.headers { asked.addValue(header.value, forHTTPHeaderField: header.name) }
        if asked.value(forHTTPHeaderField: "Accept") == nil { asked.setValue("*/*", forHTTPHeaderField: "Accept") }
        asked.setValue(Locale.preferredLanguages.first ?? "en-US", forHTTPHeaderField: "Accept-Language")
        // What a web view sends for its page: its origin, for a request to
        // another origin or one that is not a read, and its origin as the
        // referrer to another origin.
        let origin = "\(address.scheme ?? "https")://\(address.host ?? "")"
        let foreign = url.host != address.host || url.scheme != address.scheme
        if foreign || !["GET", "HEAD"].contains(request.method) { asked.setValue(origin, forHTTPHeaderField: "Origin") }
        asked.setValue(foreign ? origin + "/" : address.absoluteString, forHTTPHeaderField: "Referer")
        lock.lock()
        guard let session else {
            lock.unlock()
            page?.received(id: id, response: nil)
            return
        }
        let task = session.dataTask(with: asked) { [weak self] data, response, error in
            self?.finish(id, data, response, error)
        }
        tasks[id] = task
        follows[task.taskIdentifier] = request.followRedirects
        lock.unlock()
        task.resume()
    }

    func cancel(id: UInt64) {
        lock.lock()
        let task = tasks.removeValue(forKey: id)
        lock.unlock()
        task?.cancel()
    }

    func end() {
        lock.lock()
        let session = self.session
        self.session = nil
        tasks.removeAll()
        lock.unlock()
        session?.invalidateAndCancel()
    }

    private func finish(_ id: UInt64, _ data: Data?, _ response: URLResponse?, _ error: (any Error)?) {
        lock.lock()
        let task = tasks.removeValue(forKey: id)
        if let task { follows.removeValue(forKey: task.taskIdentifier) }
        lock.unlock()
        guard task != nil else { return }
        guard error == nil, let response = response as? HTTPURLResponse, let data, data.count <= Self.answerBytes,
            let status = UInt16(exactly: response.statusCode)
        else {
            page?.received(id: id, response: nil)
            return
        }
        let headers = response.allHeaderFields.compactMap { name, value -> ScriptHeader? in
            guard let name = name as? String else { return nil }
            return ScriptHeader(name: name, value: "\(value)")
        }
        let final = response.url?.absoluteString ?? task?.originalRequest?.url?.absoluteString ?? ""
        page?.received(
            id: id,
            response: ScriptResponse(
                status: status, url: final, redirected: final != task?.originalRequest?.url?.absoluteString, headers: headers,
                body: data))
    }

    /// A redirect is followed only where the request allows it and the
    /// page's policy allows its address; otherwise the request fails.
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        lock.lock()
        let follow = follows[task.taskIdentifier] ?? false
        lock.unlock()
        if follow, let url = request.url?.absoluteString, page?.allows(url: url) == true {
            completionHandler(request)
        } else {
            task.cancel()
            completionHandler(nil)
        }
    }
}
