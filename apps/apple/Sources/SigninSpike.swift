// Developer-only feasibility spike for #1563 (spike 4): can each provider
// instance have its own isolated, persistent browser storage on iOS, and can
// the sign-in pages Android uses load there? Debug builds only, and only when
// launched with `-tachiaiSpike signin`; it is not the product UX.
//
// `-tachiaiSpikeStep` picks one step per launch, because surviving a restart
// is part of the question:
// - write: two stores for two made-up instances, isolation checks, then a
//   grant record written as proposed (Keychain key, encrypted file).
// - verify: a new process finds both markers and the record, removes store A.
// - after: a new process finds A empty and B intact.
// - rules: navigation and resource admission on this app's own pages.
// - extension: whether an app-owned web extension can observe one request
//   header on this app's own page (SigninExtensionProbe).
// - abema, twitch: loads that provider's sign-in page once and watches.
//   Touch is off unless `-tachiaiSpikeTouch 1`.
// - cleanup: removes everything the steps above stored.
//
// No step runs a script or a native message handler in a provider page, and
// the user agent is WebKit's own. The screen and the log show host names,
// counts and closed results: never a URL, a cookie, a token or a page title.

#if os(iOS) && DEBUG
import CryptoKit
import Security
import SwiftUI
import UIKit
import WebKit

struct SigninSpikeConfiguration {
    enum Step: String, CaseIterable {
        case write, verify, after, rules, `extension`, abema, twitch, cleanup
    }

    let step: Step
    let touch: Bool

    static func fromLaunchArguments() -> SigninSpikeConfiguration? {
        let defaults = UserDefaults.standard
        guard defaults.string(forKey: "tachiaiSpike") == "signin" else { return nil }
        return SigninSpikeConfiguration(
            step: Step(rawValue: defaults.string(forKey: "tachiaiSpikeStep") ?? "write") ?? .write,
            touch: defaults.string(forKey: "tachiaiSpikeTouch") == "1"
        )
    }
}

/// Made-up identities, so no real provider instance is involved.
private enum SpikeStore {
    static let instanceA = UUID(uuidString: "15630000-0000-4000-8000-0000000000A1")!
    static let instanceB = UUID(uuidString: "15630000-0000-4000-8000-0000000000B2")!
    static let abema = UUID(uuidString: "15630000-0000-4000-8000-0000000000C3")!
    static let twitch = UUID(uuidString: "15630000-0000-4000-8000-0000000000D4")!
    static let all = [instanceA, instanceB, abema, twitch]
}

private func pause(_ milliseconds: Int) async {
    try? await Task.sleep(for: .milliseconds(milliseconds))
}

private func errorCode(_ error: any Error) -> String {
    let failure = error as NSError
    return "\(failure.domain) \(failure.code)"
}

// MARK: Loopback server

/// A minimal HTTP server on 127.0.0.1 for this spike's own pages. The port is
/// fixed because web storage belongs to an origin, and an origin has a port.
private final class SigninLoopback: @unchecked Sendable {
    static let port: UInt16 = 18563
    static let origin = "http://127.0.0.1:\(port)"
    /// The same server under another host name: the "refused" host.
    static let otherOrigin = "http://localhost:\(port)"
    static let httpOnlyCookie = "spike_http"

    struct Report: Sendable {
        /// What the page said, plus the HttpOnly cookie the server received.
        let values: [String: String]
    }

    private struct Request {
        let method: String
        let host: String
        let path: String
        let query: [String: String]
        let headers: [String: String]
        let body: Data
    }

    private let queue = DispatchQueue(label: "net.fstab.tachiai.spike.signin")
    private let clients = DispatchQueue(label: "net.fstab.tachiai.spike.signin.clients", attributes: .concurrent)
    // Touched only on `queue`.
    private var accepted = 0
    private var unreadable = 0
    private var unsent = 0
    private var hitCounts: [String: Int] = [:]
    private var reports: [String: Report] = [:]
    private var agent = "none"

    /// Plain sockets: with a fixed port, Network framework's listener accepted
    /// nothing WebKit could load from in the iOS 26.5 Simulator.
    func start() throws {
        func failure() -> any Error { NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        guard listener >= 0 else { throw failure() }
        Self.set(listener, SO_REUSEADDR, Int32(1))
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = Self.port.bigEndian
        address.sin_addr.s_addr = INADDR_LOOPBACK.bigEndian
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, listen(listener, 16) == 0 else {
            let error = failure()
            close(listener)
            throw error
        }
        Thread.detachNewThread { [self] in
            while true {
                let client = accept(listener, nil, nil)
                guard client >= 0 else {
                    if errno == EINTR || errno == ECONNABORTED { continue }
                    return
                }
                clients.async { [self] in
                    serve(client)
                    close(client)
                }
            }
        }
    }

    private static func set<Value>(_ descriptor: Int32, _ option: Int32, _ value: Value) {
        var value = value
        setsockopt(descriptor, SOL_SOCKET, option, &value, socklen_t(MemoryLayout<Value>.size))
    }

    /// Connections the server saw, and how many it could not read or answer.
    func summary() -> String {
        queue.sync { "connections \(accepted), unreadable \(unreadable), unanswered \(unsent)" }
    }

    /// Requests served to `host` ("127.0.0.1" or "localhost") for `path`.
    func hits(_ host: String, _ path: String) -> Int {
        queue.sync { hitCounts["\(host) \(path)"] ?? 0 }
    }

    func report(_ slot: String) -> Report? {
        queue.sync { reports[slot] }
    }

    func userAgent() -> String {
        queue.sync { agent }
    }

    /// One request and its answer on a blocking socket.
    private func serve(_ client: Int32) {
        queue.sync { accepted += 1 }
        Self.set(client, SO_NOSIGPIPE, Int32(1))
        Self.set(client, SO_RCVTIMEO, timeval(tv_sec: 10, tv_usec: 0))
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 16384)
        while buffer.count <= 65536 {
            let count = recv(client, &chunk, chunk.count, 0)
            guard count > 0 else { break }
            buffer.append(contentsOf: chunk[0..<count])
            guard let request = Self.parse(buffer) else { continue }
            let answer = [UInt8](queue.sync { respond(request) })
            var sent = 0
            while sent < answer.count {
                let written = answer[sent...].withUnsafeBytes { send(client, $0.baseAddress, $0.count, 0) }
                guard written > 0 else {
                    queue.sync { unsent += 1 }
                    return
                }
                sent += written
            }
            return
        }
        queue.sync { unreadable += 1 }
    }

    /// The whole request, or nil while bytes are missing.
    private static func parse(_ buffer: Data) -> Request? {
        guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let lines = String(decoding: buffer[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let parts = (lines.first ?? "").split(separator: " ")
        guard parts.count >= 2, let components = URLComponents(string: String(parts[1])) else { return nil }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            let pair = line.split(separator: ":", maxSplits: 1)
            guard pair.count == 2 else { continue }
            headers[pair[0].lowercased()] = pair[1].trimmingCharacters(in: .whitespaces)
        }
        let body = buffer[end.upperBound...]
        guard body.count >= Int(headers["content-length"] ?? "0") ?? 0 else { return nil }
        var query: [String: String] = [:]
        for item in components.queryItems ?? [] { query[item.name] = item.value ?? "" }
        return Request(
            method: String(parts[0]),
            host: String((headers["host"] ?? "-").split(separator: ":").first ?? "-"),
            path: components.path,
            query: query,
            headers: headers,
            body: Data(body)
        )
    }

    private static func cookie(_ name: String, in header: String?) -> String {
        for pair in (header ?? "").components(separatedBy: "; ") where pair.hasPrefix(name + "=") {
            return String(pair.dropFirst(name.count + 1))
        }
        return ""
    }

    /// The whole answer. Runs on `queue`.
    private func respond(_ request: Request) -> Data {
        hitCounts["\(request.host) \(request.path)", default: 0] += 1
        if let value = request.headers["user-agent"] { agent = value }
        var status = "200 OK"
        var type = "text/html; charset=utf-8"
        var extra = ""
        var body = ""
        switch request.path {
        case "/storage.html":
            if let mark = request.query["mark"], !mark.isEmpty {
                extra = "Set-Cookie: \(Self.httpOnlyCookie)=\(mark); Path=/; Max-Age=604800; HttpOnly; SameSite=Lax\r\n"
            }
            body = SigninPages.storage
        case "/rules.html": body = SigninPages.rules
        case "/leave.html": body = SigninPages.leave
        case "/tick.html": body = SigninPages.tick
        case "/header.html": body = SigninPages.header
        case "/report":
            let slot = request.query["slot"] ?? "-"
            var values = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: String] ?? ["error": "unreadable"]
            values["http"] = Self.cookie(Self.httpOnlyCookie, in: request.headers["cookie"])
            reports[slot] = Report(values: values)
            type = "text/plain"
        case let path where path.hasPrefix("/px/"):
            type = "image/svg+xml"
            body = "<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>"
        case let path where path.hasPrefix("/to-other/"):
            status = "302 Found"
            extra = "Location: \(Self.otherOrigin)/\(path.dropFirst("/to-other/".count))\r\n"
        default:
            body = "ok"
        }
        let payload = Data(body.utf8)
        let head = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(payload.count)\r\n\(extra)"
            + "Cache-Control: no-store\r\nConnection: close\r\n\r\n"
        return Data(head.utf8) + payload
    }
}

/// This spike's own pages. Their scripts talk to the loopback server only;
/// the app never evaluates a script or adds a message handler.
private enum SigninPages {
    private static let common = """
    const query = new URLSearchParams(location.search);
    const slot = query.get('slot') || '-';
    const other = 'http://localhost:' + location.port;
    const report = values => fetch('/report?slot=' + encodeURIComponent(slot), { method: 'POST', body: JSON.stringify(values) });
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const image = src => new Promise(resolve => {
      const element = new Image();
      element.onload = () => resolve('loaded');
      element.onerror = () => resolve('failed');
      element.src = src;
    });
    """

    private static func page(_ script: String) -> String {
        """
        <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
        <body>Tachiai sign-in spike: local test page<script>
        'use strict';
        \(common)
        (async () => {
        \(script)
        })().catch(error => report({ error: error && error.name ? error.name : 'error' }));
        </script></body></html>
        """
    }

    /// Writes `mark` when given, then reports what this store holds.
    static let storage = page("""
    const database = await new Promise((resolve, reject) => {
      const open = indexedDB.open('spike', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('marks');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const run = (mode, action) => new Promise((resolve, reject) => {
      const transaction = database.transaction('marks', mode);
      const request = action(transaction.objectStore('marks'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
    });
    const mark = query.get('mark');
    if (mark) {
      document.cookie = 'spike_js=' + mark + '; Path=/; Max-Age=604800';
      localStorage.setItem('spike', mark);
      await run('readwrite', store => store.put(mark, 'spike'));
    }
    const found = document.cookie.split('; ').find(pair => pair.startsWith('spike_js='));
    await report({
      js: found ? found.slice(9) : '',
      local: localStorage.getItem('spike') || '',
      idb: (await run('readonly', store => store.get('spike'))) || '',
    });
    """)

    static let rules = page("""
    const same = await image('/px/same/' + slot);
    const direct = await image(other + '/px/direct/' + slot);
    const redirected = await image('/to-other/px/redirected/' + slot);
    const frame = document.createElement('iframe');
    frame.src = other + '/frame/' + slot;
    document.body.append(frame);
    await wait(1500);
    await report({ same, direct, redirected });
    """)

    /// Leaves for the other host, directly or through a redirect.
    static let leave = page("""
    await report({ ready: 'yes' });
    location.href = query.get('by') === 'redirect' ? '/to-other/landed/' + slot : other + '/landed/' + slot;
    """)

    static let tick = page("""
    await report({ ready: 'yes' });
    for (;;) {
      await fetch('/tick/' + slot).catch(() => null);
      await wait(100);
    }
    """)

    /// One request with a made-up header value, and one to a host the
    /// extension has no permission for.
    static let header = page("""
    await wait(500);
    await fetch('/with-header', { headers: { Authorization: 'Bearer synthetic-marker' } });
    await image(other + '/px/outside');
    await wait(1000);
    await report({ ready: 'yes' });
    """)
}

// MARK: Admission

/// Content rule lists standing in for Android's per-request check.
private enum SigninRules {
    private static var block: [String: Any] {
        ["trigger": ["url-filter": ".*"], "action": ["type": "block"]]
    }

    private static func allow(_ filter: String) -> [String: Any] {
        ["trigger": ["url-filter": filter], "action": ["type": "ignore-previous-rules"]]
    }

    static func encoded(allowing filters: [String]) -> String {
        let rules = [block] + filters.map(allow)
        guard let data = try? JSONSerialization.data(withJSONObject: rules) else { return "[]" }
        return String(decoding: data, as: UTF8.self)
    }

    static func literal(_ text: String) -> String {
        text.replacingOccurrences(of: ".", with: "\\.")
    }

    /// The core's ABEMA resource rule as rule-list filters: its route hosts,
    /// with the region hosts limited to their exact resource.
    static func abemaFilters() -> [String] {
        let policy = abemaApprovalPolicy()
        let hosts = policy.routeHosts.filter { !policy.regionHosts.contains($0) }
        let hostFilters = hosts.map { host in
            host.hasPrefix("*.")
                ? "^https://[^/?#@]+\(literal(String(host.dropFirst())))[:/]"
                : "^https://\(literal(host))[:/]"
        }
        return hostFilters + policy.regionUrls.map { "^\(literal($0))$" }
    }

    @MainActor
    static func compile(_ name: String, allowing filters: [String]) async throws -> WKContentRuleList {
        guard let store = WKContentRuleListStore.default() else { throw URLError(.cannotCreateFile) }
        let list = try await store.compileContentRuleList(
            forIdentifier: "spike-signin-\(name)",
            encodedContentRuleList: encoded(allowing: filters)
        )
        guard let list else { throw URLError(.cannotCreateFile) }
        return list
    }
}

/// Main-frame and subframe admission, as counts and host names.
@MainActor
private final class SigninGuard: NSObject, WKNavigationDelegate, WKUIDelegate {
    typealias Rule = (_ url: String, _ method: String, _ mainFrame: Bool) -> Bool

    private let rule: Rule
    private(set) var mainHosts: [String] = []
    private(set) var refusedMain: [String] = []
    private(set) var refusedFrames: [String] = []
    private(set) var asked = 0
    private(set) var mainStatus: [Int] = []
    private(set) var popups = 0
    private(set) var processEnds = 0
    private(set) var finished = 0
    private(set) var failure = "none"

    init(rule: @escaping Rule) {
        self.rule = rule
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        asked += 1
        // No target frame means a new window, which is never opened.
        let mainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        let url = navigationAction.request.url
        let text = url?.absoluteString ?? ""
        if !mainFrame, text == "about:blank" || text == "about:srcdoc" { return .allow }
        let host = url?.host() ?? "\(url?.scheme ?? "none"):"
        if navigationAction.shouldPerformDownload || !rule(text, navigationAction.request.httpMethod ?? "GET", mainFrame) {
            if mainFrame { refusedMain.append(host) } else { refusedFrames.append(host) }
            return .cancel
        }
        if mainFrame, mainHosts.last != host { mainHosts.append(host) }
        return .allow
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        if navigationResponse.isForMainFrame, let http = navigationResponse.response as? HTTPURLResponse {
            mainStatus.append(http.statusCode)
        }
        return navigationResponse.canShowMIMEType ? .allow : .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finished += 1
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        failure = errorCode(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        failure = errorCode(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        processEnds += 1
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        popups += 1
        return nil
    }
}

// MARK: Grant record

/// The proposed iOS form of Android's `AndroidPrivateSecretStore`: a random
/// key that stays on this device, and an encrypted file outside backups. It
/// stores the core's own empty ABEMA grant record, so no secret is involved.
private enum SigninVault {
    private static let service = "net.fstab.tachiai.spike.signin"
    private static let instance = SpikeStore.instanceA.uuidString.lowercased()

    private static func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
    }

    private static func add(_ account: String, _ data: Data, _ accessible: CFString) -> OSStatus {
        var attributes = query(account)
        SecItemDelete(attributes as CFDictionary)
        attributes[kSecAttrAccessible as String] = accessible
        attributes[kSecValueData as String] = data
        return SecItemAdd(attributes as CFDictionary, nil)
    }

    private static func file() throws -> URL {
        let directory = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        ).appending(path: "spike-signin", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appending(path: "grant.bin", directoryHint: .notDirectory)
    }

    static func write() -> [String] {
        var lines: [String] = []
        let classes: [(String, CFString)] = [
            ("whenUnlockedThisDeviceOnly", kSecAttrAccessibleWhenUnlockedThisDeviceOnly),
            ("whenPasscodeSetThisDeviceOnly", kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly),
            ("afterFirstUnlock", kSecAttrAccessibleAfterFirstUnlock),
        ]
        for (name, accessible) in classes {
            let status = add("probe", Data("synthetic".utf8), accessible)
            lines.append("keychain add \(name) \(status)")
            SecItemDelete(query("probe") as CFDictionary)
        }
        let key = SymmetricKey(size: .bits256)
        let status = add("key", key.withUnsafeBytes { Data($0) }, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
        lines.append("keychain add afterFirstUnlockThisDeviceOnly (grant key) \(status)")
        guard status == errSecSuccess else { return lines }
        do {
            let clear = try abemaGrantToStorageBytes(grant: abemaGrantEmpty(instance: instance))
            let sealed = try AES.GCM.seal(clear, using: key, authenticating: Data(instance.utf8))
            guard let combined = sealed.combined else { return lines + ["grant seal failed"] }
            var target = try file()
            try combined.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try target.setResourceValues(values)
            lines.append("grant file written \(combined.count) bytes, excluded from backup")
        } catch {
            lines.append("grant file failed \(errorCode(error))")
        }
        return lines
    }

    static func read() -> String {
        var attributes = query("key")
        attributes[kSecReturnData as String] = true
        attributes[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        guard status == errSecSuccess, let item = result as? [String: Any], let bytes = item[kSecValueData as String] as? Data else {
            return "grant key read \(status)"
        }
        let kept = item[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
        do {
            let box = try AES.GCM.SealedBox(combined: Data(contentsOf: file()))
            let clear = try AES.GCM.open(box, using: SymmetricKey(data: bytes), authenticating: Data(instance.utf8))
            let info = abemaGrantInfo(grant: try abemaGrantFromStorageBytes(bytes: clear, instance: instance))
            return "grant read back: class kept \(kept), same instance \(info.instance == instance), connected \(info.connected)"
        } catch {
            return "grant key read, record failed \(errorCode(error))"
        }
    }

    static func remove() -> String {
        let status = SecItemDelete(query("key") as CFDictionary)
        SecItemDelete(query("probe") as CFDictionary)
        if let target = try? file() {
            try? FileManager.default.removeItem(at: target.deletingLastPathComponent())
        }
        return "grant key delete \(status)"
    }
}

// MARK: Extension probe

/// Whether an app-owned web extension sees a request header of a page in a
/// web view it is attached to. This answers it with a made-up value on this
/// app's own loopback page only.
///
/// Kept away from provider pages by construction: this type builds its own
/// web view configuration and in-memory store and never hands them out, its
/// rule admits only the loopback origin, the extension's one host permission
/// is 127.0.0.1, and only the `extension` step, a launch of its own, creates
/// it. `SigninSpikeModel.webView`, which opens every other page, never sets
/// an extension controller and traps if one is present.
@available(iOS 18.4, *)
@MainActor
private final class SigninExtensionProbe: NSObject, WKWebExtensionControllerDelegate {
    private final class Window: NSObject, WKWebExtensionWindow {
        weak var tab: Tab?

        func tabs(for context: WKWebExtensionContext) -> [any WKWebExtensionTab] {
            tab.map { [$0] } ?? []
        }

        func activeTab(for context: WKWebExtensionContext) -> (any WKWebExtensionTab)? {
            tab
        }
    }

    private final class Tab: NSObject, WKWebExtensionTab {
        let view: WKWebView
        let window: Window

        init(view: WKWebView, window: Window) {
            self.view = view
            self.window = window
        }

        func webView(for context: WKWebExtensionContext) -> WKWebView? {
            view
        }

        func window(for context: WKWebExtensionContext) -> (any WKWebExtensionWindow)? {
            window
        }
    }

    private static let manifest = """
    {
      "manifest_version": 3,
      "name": "Tachiai sign-in spike",
      "description": "Observes one made-up header on a local page.",
      "version": "1.0",
      "background": { "scripts": ["background.js"], "persistent": false },
      "permissions": ["webRequest", "nativeMessaging"],
      "host_permissions": ["http://127.0.0.1/*"]
    }
    """

    /// Sends only comparisons and counts, never a header value.
    private static let background = """
    const send = message => browser.runtime.sendNativeMessage('spike', message);
    send({ event: 'ready', api: typeof browser.webRequest });
    const listen = (event, name) => event.addListener(details => {
      const headers = details.requestHeaders || [];
      const header = headers.find(item => item.name.toLowerCase() === 'authorization');
      send({
        event: name,
        host: new URL(details.url).hostname,
        path: new URL(details.url).pathname,
        headers: headers.length,
        present: !!header,
        matches: !!header && header.value === 'Bearer synthetic-marker',
        cookie: headers.some(item => item.name.toLowerCase() === 'cookie'),
      });
    }, { urls: ['http://127.0.0.1/*'] }, ['requestHeaders']);
    listen(browser.webRequest.onBeforeSendHeaders, 'onBeforeSendHeaders');
    listen(browser.webRequest.onSendHeaders, 'onSendHeaders');
    send({ event: 'listening' });
    """

    private let guardian = SigninGuard { url, _, _ in url.hasPrefix(SigninLoopback.origin + "/") }
    private var controller: WKWebExtensionController?
    private var tab: Tab?
    private var ready = "no"
    private var listening = false
    private var loading = "pending"
    private var observed: [String] = []
    private var outside = 0

    func run(server: SigninLoopback, host: SigninHostView, line: (String) -> Void) async {
        do {
            let directory = FileManager.default.temporaryDirectory.appending(path: "spike-extension", directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try Data(Self.manifest.utf8).write(to: directory.appending(path: "manifest.json"))
            try Data(Self.background.utf8).write(to: directory.appending(path: "background.js"))
            let webExtension = try await WKWebExtension(resourceBaseURL: directory)
            line("extension parsed, errors \(webExtension.errors.count)")

            let store = WKWebsiteDataStore.nonPersistent()
            let setup = WKWebExtensionController.Configuration.nonPersistent()
            setup.defaultWebsiteDataStore = store
            let controller = WKWebExtensionController(configuration: setup)
            controller.delegate = self
            self.controller = controller

            let context = WKWebExtensionContext(for: webExtension)
            context.setPermissionStatus(.grantedExplicitly, for: WKWebExtension.Permission.webRequest)
            context.setPermissionStatus(.grantedExplicitly, for: WKWebExtension.Permission.nativeMessaging)
            context.setPermissionStatus(.grantedExplicitly, for: try WKWebExtension.MatchPattern(string: "http://127.0.0.1/*"))
            try controller.load(context)
            line("extension loaded, access to 127.0.0.1 \(context.hasAccess(to: URL(string: SigninLoopback.origin + "/")!))"
                + ", to localhost \(context.hasAccess(to: URL(string: SigninLoopback.otherOrigin + "/")!))"
                + ", to all hosts \(context.hasAccessToAllHosts)")

            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = store
            configuration.webExtensionController = controller
            let view = WKWebView(frame: host.bounds, configuration: configuration)
            view.navigationDelegate = guardian
            view.uiDelegate = guardian
            host.show(view)

            let window = Window()
            let tab = Tab(view: view, window: window)
            window.tab = tab
            self.tab = tab
            controller.didOpenWindow(window)
            controller.didOpenTab(tab)
            controller.didFocusWindow(window)

            line("window and tab announced")
            // Not awaited: in the iOS 26.5 Simulator this never returned for a
            // service worker, so the manifest uses a background page instead.
            Task { [weak self] in
                do {
                    try await context.loadBackgroundContent()
                    self?.loading = "loaded"
                } catch {
                    self?.loading = errorCode(error)
                }
            }
            for _ in 0..<100 where !listening { await pause(100) }
            line("background \(loading), webRequest \(ready), listening \(listening)"
                + ", errors [\(context.errors.map(errorCode).joined(separator: ","))]")

            view.load(URLRequest(url: URL(string: SigninLoopback.origin + "/header.html?slot=extension")!))
            for _ in 0..<100 where server.report("extension") == nil { await pause(100) }
            await pause(1000)
            line("page reported \(server.report("extension") != nil)"
                + ", server got the request \(server.hits("127.0.0.1", "/with-header"))"
                + ", other host \(server.hits("localhost", "/px/outside"))")
            if observed.isEmpty { line("extension observed nothing") }
            observed.forEach(line)
            line("events for other hosts \(outside), context errors \(context.errors.count)")
            host.show(nil)
            try? controller.unload(context)
        } catch {
            line("extension failed \(errorCode(error))")
        }
    }

    func webExtensionController(
        _ controller: WKWebExtensionController,
        sendMessage message: Any,
        toApplicationWithIdentifier applicationIdentifier: String?,
        for extensionContext: WKWebExtensionContext,
        replyHandler: @escaping (Any?, (any Error)?) -> Void
    ) {
        defer { replyHandler(nil, nil) }
        guard let values = message as? [String: Any], let event = values["event"] as? String else { return }
        if event == "ready" {
            ready = values["api"] as? String ?? "unknown"
            return
        }
        if event == "listening" {
            listening = true
            return
        }
        guard values["host"] as? String == "127.0.0.1" else {
            outside += 1
            return
        }
        guard values["path"] as? String == "/with-header" else { return }
        observed.append("\(event): headers \(values["headers"] as? Int ?? -1), authorization seen \(values["present"] as? Bool ?? false)"
            + ", value as sent \(values["matches"] as? Bool ?? false), cookie seen \(values["cookie"] as? Bool ?? false)")
    }
}

// MARK: Steps

/// Holds the one web view on screen.
final class SigninHostView: UIView {
    func show(_ view: WKWebView?) {
        subviews.forEach { $0.removeFromSuperview() }
        guard let view else { return }
        view.frame = bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(view)
    }
}

@MainActor
final class SigninSpikeModel: ObservableObject {
    @Published private(set) var lines: [String] = []
    @Published private(set) var state = "running"

    let configuration: SigninSpikeConfiguration
    let host = SigninHostView(frame: CGRect(x: 0, y: 0, width: 360, height: 420))
    private let server = SigninLoopback()
    private var slots = 0
    private var started = false

    init(configuration: SigninSpikeConfiguration) {
        self.configuration = configuration
    }

    private static func results(_ step: SigninSpikeConfiguration.Step) -> URL {
        URL.documentsDirectory.appending(path: "signin-\(step.rawValue).txt", directoryHint: .notDirectory)
    }

    private func line(_ text: String) {
        lines.append(text)
        NSLog("TachiaiSpike signin %@", text)
        // The phone's log did not reach the development machine, so the same
        // lines go to a file that can be copied off over USB.
        try? Data((lines.joined(separator: "\n") + "\n").utf8).write(to: Self.results(configuration.step), options: .atomic)
    }

    func start() {
        guard !started else { return }
        started = true
        UIApplication.shared.isIdleTimerDisabled = true
        line("step \(configuration.step.rawValue), iOS \(UIDevice.current.systemVersion)")
        startWebKit()
        Task {
            do {
                switch configuration.step {
                case .write: try await write()
                case .verify: try await verify()
                case .after: try await after()
                case .rules: try await rules()
                case .extension: try await probeExtension()
                case .abema: try await abema()
                case .twitch: await twitch()
                case .cleanup: await cleanup()
                }
                line("server: \(server.summary())")
                state = "done"
            } catch {
                line("failed \(errorCode(error)), server: \(server.summary())")
                state = "failed"
            }
            NSLog("TachiaiSpike signin %@", state)
        }
    }

    /// Listing the data stores before anything else has used WebKit crashes
    /// inside WebKit (iOS 26.5 Simulator), so make and drop a web view first.
    private func startWebKit() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        _ = WKWebView(frame: .zero, configuration: configuration)
    }

    /// The only way this model opens a page. Nothing here adds a script,
    /// a message handler, an extension or another user agent.
    private func webView(store: WKWebsiteDataStore, guardian: SigninGuard, rules: WKContentRuleList?) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        if let rules { configuration.userContentController.add(rules) }
        if #available(iOS 18.4, *) { precondition(configuration.webExtensionController == nil) }
        precondition(configuration.userContentController.userScripts.isEmpty)
        let view = WKWebView(frame: host.bounds, configuration: configuration)
        view.navigationDelegate = guardian
        view.uiDelegate = guardian
        view.allowsLinkPreview = false
        view.isInspectable = false
        host.show(view)
        return view
    }

    private func localGuard() -> SigninGuard {
        SigninGuard { url, _, mainFrame in !mainFrame || url.hasPrefix(SigninLoopback.origin + "/") }
    }

    private func report(_ slot: String) async -> SigninLoopback.Report? {
        for _ in 0..<150 {
            if let report = server.report(slot) { return report }
            await pause(100)
        }
        return nil
    }

    // MARK: Isolation and persistence

    /// Which marker each kind of storage holds in `store`, after writing
    /// `mark` when given.
    private func markers(_ store: WKWebsiteDataStore, writing mark: String? = nil) async -> String {
        slots += 1
        let slot = "storage-\(slots)"
        let guardian = localGuard()
        let view = webView(store: store, guardian: guardian, rules: nil)
        defer { host.show(nil) }
        let written = mark.map { "&mark=synthetic-\($0)" } ?? ""
        view.load(URLRequest(url: URL(string: "\(SigninLoopback.origin)/storage.html?slot=\(slot)\(written)")!))
        guard let report = await report(slot) else { return "no report, \(guardian.failure)" }
        if let error = report.values["error"] { return "page error \(error)" }
        func name(_ key: String) -> String {
            switch report.values[key] {
            case .some("synthetic-A"): return "A"
            case .some("synthetic-B"): return "B"
            case .some(""), .none: return "-"
            default: return "?"
            }
        }
        let cookies = await store.httpCookieStore.allCookies()
        return "cookie \(name("js")), HttpOnly cookie \(name("http")), localStorage \(name("local")), IndexedDB \(name("idb"))"
            + " (cookie API \(cookies.count), HttpOnly \(cookies.filter(\.isHTTPOnly).count))"
    }

    private func known() async -> String {
        let identifiers = await WKWebsiteDataStore.allDataStoreIdentifiers
        return "stores \(identifiers.count), A \(identifiers.contains(SpikeStore.instanceA)), B \(identifiers.contains(SpikeStore.instanceB))"
    }

    /// Removal fails while a web view still uses the store, so retry briefly.
    private func remove(_ identifier: UUID) async -> String {
        var last = "none"
        for attempt in 1...10 {
            do {
                try await WKWebsiteDataStore.remove(forIdentifier: identifier)
                return "removed on attempt \(attempt), earlier error \(last)"
            } catch {
                last = errorCode(error)
                await pause(500)
            }
        }
        return "not removed, \(last)"
    }

    private func write() async throws {
        try server.start()
        let leftovers = await WKWebsiteDataStore.allDataStoreIdentifiers
        for identifier in [SpikeStore.instanceA, SpikeStore.instanceB] where leftovers.contains(identifier) {
            line("leftover store \(await remove(identifier))")
        }
        let storeA = WKWebsiteDataStore(forIdentifier: SpikeStore.instanceA)
        let storeB = WKWebsiteDataStore(forIdentifier: SpikeStore.instanceB)
        line("A new: \(await markers(storeA))")
        line("A writes A: \(await markers(storeA, writing: "A"))")
        line("B before writing: \(await markers(storeB))")
        line("B writes B: \(await markers(storeB, writing: "B"))")
        line("A again: \(await markers(storeA))")
        line("B again: \(await markers(storeB))")
        line("default store: \(await markers(.default()))")
        line("in-memory store: \(await markers(.nonPersistent()))")
        line("persistent A \(storeA.isPersistent) B \(storeB.isPersistent), \(await known())")
        line("user agent \(server.userAgent())")
        SigninVault.write().forEach { line($0) }
        line(SigninVault.read())
        // Cookies reach the disk after a delay; the launch that follows kills
        // this process.
        await pause(10000)
    }

    private func verify() async throws {
        try server.start()
        line("after restart: \(await known())")
        line("A: \(await markers(WKWebsiteDataStore(forIdentifier: SpikeStore.instanceA)))")
        line("B: \(await markers(WKWebsiteDataStore(forIdentifier: SpikeStore.instanceB)))")
        line(SigninVault.read())
        line("remove A: \(await remove(SpikeStore.instanceA))")
        line("after removal: \(await known())")
        line("B: \(await markers(WKWebsiteDataStore(forIdentifier: SpikeStore.instanceB)))")
        await pause(5000)
    }

    private func after() async throws {
        try server.start()
        line("after second restart: \(await known())")
        line("B: \(await markers(WKWebsiteDataStore(forIdentifier: SpikeStore.instanceB)))")
        line("A opened again: \(await markers(WKWebsiteDataStore(forIdentifier: SpikeStore.instanceA)))")
    }

    // MARK: Admission on local pages

    private func rules() async throws {
        try server.start()
        let local = try await SigninRules.compile("local", allowing: ["^\(SigninRules.literal(SigninLoopback.origin))/"])
        let nothing = try await SigninRules.compile("nothing", allowing: [])
        _ = try await SigninRules.compile("abema", allowing: SigninRules.abemaFilters())
        line("rule lists compiled, ABEMA filters from the core \(SigninRules.abemaFilters().count)")

        for (name, list) in [("without", nil), ("with", local)] as [(String, WKContentRuleList?)] {
            let slot = "rules-\(name)"
            let guardian = localGuard()
            let view = webView(store: .nonPersistent(), guardian: guardian, rules: list)
            view.load(URLRequest(url: URL(string: "\(SigninLoopback.origin)/rules.html?slot=\(slot)")!))
            let values = await report(slot)?.values ?? [:]
            line("\(name) rule list: same host \(values["same"] ?? "?"), other host \(values["direct"] ?? "?") (\(server.hits("localhost", "/px/direct/\(slot)")) reached it)"
                + ", redirected \(values["redirected"] ?? "?") (\(server.hits("localhost", "/px/redirected/\(slot)")))"
                + ", other-host frame reached \(server.hits("localhost", "/frame/\(slot)")), delegate asked \(guardian.asked)")
            host.show(nil)
        }

        for way in ["direct", "redirect"] {
            let slot = "leave-\(way)"
            let guardian = localGuard()
            let view = webView(store: .nonPersistent(), guardian: guardian, rules: nil)
            view.load(URLRequest(url: URL(string: "\(SigninLoopback.origin)/leave.html?slot=\(slot)&by=\(way)")!))
            _ = await report(slot)
            await pause(2000)
            line("page leaving, \(way): refused \(guardian.refusedMain.count), reached \(server.hits("localhost", "/landed/\(slot)"))"
                + ", still on \(view.url?.host() ?? "-")")
            host.show(nil)
        }

        let guardian = localGuard()
        let view = webView(store: .nonPersistent(), guardian: guardian, rules: nil)
        view.load(URLRequest(url: URL(string: "\(SigninLoopback.origin)/tick.html?slot=tick")!))
        _ = await report("tick")
        await pause(2000)
        let running = server.hits("127.0.0.1", "/tick/tick")
        view.configuration.userContentController.add(nothing)
        await pause(500)
        let stopped = server.hits("127.0.0.1", "/tick/tick")
        await pause(2000)
        line("stop everything while a page runs: requests \(running) before, \(stopped) at the stop, \(server.hits("127.0.0.1", "/tick/tick")) two seconds later")
        host.show(nil)

        let policy = abemaApprovalPolicy()
        line("core rules: start page allowed \(abemaApprovalNavigationAllowed(url: policy.startUrl))"
            + ", other site allowed \(abemaApprovalNavigationAllowed(url: "https://example.com/"))")
    }

    private func probeExtension() async throws {
        try server.start()
        if #available(iOS 18.4, *) {
            let probe = SigninExtensionProbe()
            await probe.run(server: server, host: host) { line($0) }
        } else {
            line("web extensions need iOS 18.4")
        }
    }

    // MARK: Provider sign-in pages

    private func abema() async throws {
        let rules = try await SigninRules.compile("abema", allowing: SigninRules.abemaFilters())
        let guardian = SigninGuard { url, method, mainFrame in
            abemaApprovalRequestAllowed(url: url, method: method, mainFrame: mainFrame)
        }
        await watch(abemaApprovalPolicy().startUrl, store: SpikeStore.abema, guardian: guardian, rules: rules)
    }

    /// Android opens this page in the phone's own browser; this only asks
    /// whether an embedded view would be refused. The core has no navigation
    /// rule for it, so the hosts are the spike's.
    private func twitch() async {
        let guardian = SigninGuard { url, _, mainFrame in
            guard let parsed = URL(string: url), parsed.scheme == "https", let host = parsed.host() else { return false }
            return !mainFrame || host == "twitch.tv" || host.hasSuffix(".twitch.tv")
        }
        await watch("https://www.twitch.tv/activate", store: SpikeStore.twitch, guardian: guardian, rules: nil)
    }

    private func watch(_ page: String, store identifier: UUID, guardian: SigninGuard, rules: WKContentRuleList?) async {
        let store = WKWebsiteDataStore(forIdentifier: identifier)
        let view = webView(store: store, guardian: guardian, rules: rules)
        view.isUserInteractionEnabled = configuration.touch
        line("touch \(configuration.touch ? "on" : "off")")
        guard let url = URL(string: page) else { return }
        view.load(URLRequest(url: url))
        for second in 1... {
            await pause(1000)
            if second == 5 || second == 25 || (configuration.touch && second % 30 == 0) {
                let cookies = await store.httpCookieStore.allCookies()
                line("\(second) s: http \(guardian.mainStatus.map { "\($0)" }.joined(separator: ",")), finished \(guardian.finished), hosts \(guardian.mainHosts.joined(separator: ","))"
                    + ", loading \(view.isLoading), secure \(view.hasOnlySecureContent), failure \(guardian.failure)")
                line("refused pages \(guardian.refusedMain.count) [\(Set(guardian.refusedMain).sorted().joined(separator: ","))]"
                    + ", frames \(guardian.refusedFrames.count) [\(Set(guardian.refusedFrames).sorted().joined(separator: ","))]"
                    + ", popups \(guardian.popups), process ends \(guardian.processEnds)"
                    + ", cookies \(cookies.count) (HttpOnly \(cookies.filter(\.isHTTPOnly).count))")
            }
            // With touch off the page stays on screen but nothing else runs.
            if second >= 25, !configuration.touch { return }
        }
    }

    private func cleanup() async {
        let leftovers = await WKWebsiteDataStore.allDataStoreIdentifiers
        for identifier in leftovers where SpikeStore.all.contains(identifier) {
            line(await remove(identifier))
        }
        for name in ["local", "nothing", "abema"] {
            try? await WKContentRuleListStore.default()?.removeContentRuleList(forIdentifier: "spike-signin-\(name)")
        }
        line(SigninVault.remove())
        for step in SigninSpikeConfiguration.Step.allCases where step != .cleanup {
            try? FileManager.default.removeItem(at: Self.results(step))
        }
        line("left: \(await known())")
    }
}

private struct SigninSurface: UIViewRepresentable {
    let host: SigninHostView

    func makeUIView(context: Context) -> SigninHostView { host }
    func updateUIView(_ view: SigninHostView, context: Context) {}
}

struct SigninSpikeView: View {
    @StateObject private var model: SigninSpikeModel

    init(configuration: SigninSpikeConfiguration) {
        _model = StateObject(wrappedValue: SigninSpikeModel(configuration: configuration))
    }

    var body: some View {
        GeometryReader { proxy in
            // Side by side in landscape, so the results stay on screen.
            let layout = proxy.size.width > proxy.size.height
                ? AnyLayout(HStackLayout(alignment: .top, spacing: 6))
                : AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            layout {
                results
                SigninSurface(host: model.host)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .border(.gray)
            }
        }
        .padding(.horizontal, 6)
        .preferredColorScheme(.dark)
        .onAppear { model.start() }
    }

    private var results: some View {
        VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text("Sign-in spike #1563 (developer only)")
                .font(.caption.bold())
            SwiftUI.Text(model.state)
                .font(.caption2.monospaced().bold())
                .accessibilityIdentifier("signin-state")
            ScrollView {
                SwiftUI.Text(model.lines.joined(separator: "\n"))
                    .font(.system(size: 8).monospaced())
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("signin-lines")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
