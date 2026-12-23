import SwiftUI
import TachiaiCore
import TachiaiHost
import WebKit

/// ABEMA's sign-in page (Android's `AbemaApprovalBrowserActivity`): its
/// heading with Return to Tachiai, its status line, and ABEMA's account page
/// with the instance's own website data on its route. The user signs in on
/// ABEMA's page; Tachiai never sees the password.
///
/// Only ABEMA's own email request is observed (#1777): an app-owned
/// WebExtension with no content scripts, allowed that one request's URL and
/// nothing else, reads its `Authorization` values and sends them to the app
/// over native messaging. Nothing goes from the app to the page, no script is
/// added to it and no handler is reachable from it.
///
/// The header's Translate checkbox (#1936) draws translations of the page's
/// text over it, from pictures of the page taken on the device.
struct AbemaSignInScreen: View {
    let signIn: AbemaSignIn
    /// The instance's translation settings.
    let text: ProviderTextPage?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(abemaApprovalText(line: .title).render())
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let translation = text?.translation {
                    SignInTranslateCheckbox(checked: translation.signInTranslate) { translation.setSignInTranslate($0) }
                }
                Button(abemaApprovalText(line: .return).render()) { signIn.returned() }
                    .fixedSize()
            }
            Text(signIn.lineText)
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
            AbemaSignInPage(
                signIn: signIn, revision: signIn.routeRevision, translate: text?.translation.signInTranslate ?? false,
                reader: text.map { text -> SignInPageReader in { show in text.translation.signInReader(text.source, show: show) } })
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .screen()
        .onAppear { text?.translation.refreshSignIn() }
    }
}

/// The web view, which is made once its content rules, its extension and,
/// for Sign in again, the clearing of its data are ready.
private struct AbemaSignInPage: UIViewRepresentable {
    let signIn: AbemaSignIn
    /// The route's revision, which the page's proxies follow.
    let revision: Int
    /// The header's Translate checkbox is checked.
    let translate: Bool
    /// Makes the page's translation, which shows its chips with the function
    /// it is given; nil without translation.
    let reader: SignInPageReader?

    func makeCoordinator() -> AbemaSignInBrowser { AbemaSignInBrowser(signIn: signIn, reader: reader) }

    func makeUIView(context: Context) -> SignInPageHost {
        let host = SignInPageHost()
        context.coordinator.open(in: host)
        return host
    }

    func updateUIView(_ host: SignInPageHost, context: Context) {
        context.coordinator.reroute(revision)
        context.coordinator.translate(translate)
    }

    static func dismantleUIView(_ host: SignInPageHost, coordinator: AbemaSignInBrowser) { coordinator.close() }
}

/// Makes a sign-in page's translation, given what shows its chips.
typealias SignInPageReader = @MainActor (@escaping (FrameTextShown?) -> Void) -> SignInTextReader

/// Opens ABEMA's account page and keeps it to the core's rules.
@MainActor
final class AbemaSignInBrowser: NSObject {
    private let signIn: AbemaSignIn
    private let reader: SignInPageReader?
    /// The instance's own store, made once WebKit has started.
    private var store: WKWebsiteDataStore?
    private var web: WKWebView?
    private var observer: AnyObject?
    private var translation: SignInPageTranslation?
    /// The header's Translate checkbox, applied once the page exists.
    private var translating = false
    private var revision = 0
    private var closed = false

    /// Without `reader` the page is never translated, as for a renewal's
    /// page, which nobody sees.
    init(signIn: AbemaSignIn, reader: SignInPageReader? = nil) {
        self.signIn = signIn
        self.reader = reader
    }

    /// Translates the page while the checkbox is checked.
    func translate(_ on: Bool) {
        translating = on
        translation?.set(on)
    }

    func open(in host: UIView) {
        Task {
            do {
                try await prepare(host)
            } catch {
                guard !closed else { return }
                signIn.refused()
            }
        }
    }

    private func prepare(_ host: UIView) async throws {
        Self.startWebKit()
        let store = WKWebsiteDataStore(forIdentifier: signIn.store)
        self.store = store
        // Before anything loads. A closed route throws.
        store.proxyConfigurations = try signIn.proxies()
        revision = signIn.routeRevision
        let rules = try await Self.rules()
        if signIn.fresh {
            signIn.show(.clearing)
            await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
        }
        guard !closed else { return }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        configuration.userContentController.add(rules)
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        // ABEMA's mobile site, which Android's browser gets: an iPad would
        // otherwise ask for desktop sites, as a Mac (#1956).
        configuration.defaultWebpagePreferences.preferredContentMode = .mobile
        if #available(iOS 18.4, *) {
            let observer: AbemaSignInObserver
            do { observer = try await AbemaSignInObserver(store: store, signIn: signIn) } catch {
                signIn.note(.extensionFailed)
                throw error
            }
            guard !closed else { return observer.close() }
            configuration.webExtensionController = observer.controller
            self.observer = observer
        }
        let web = WKWebView(frame: host.bounds, configuration: configuration)
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        host.addSubview(web)
        self.web = web
        if let reader, let host = host as? SignInPageHost {
            let translation = SignInPageTranslation(web: web, in: host, reader: reader)
            self.translation = translation
            translation.set(translating)
        }
        if #available(iOS 18.4, *), let observer = observer as? AbemaSignInObserver { observer.show(web) }
        signIn.loading()
        web.load(URLRequest(url: signIn.start))
    }

    /// The route was started again: the page's requests take it.
    func reroute(_ now: Int) {
        guard web != nil, now != revision else { return }
        revision = now
        guard !signIn.routeLost, let proxies = try? signIn.proxies() else {
            web?.stopLoading()
            return
        }
        store?.proxyConfigurations = proxies
    }

    /// Touching a store by its identifier before WebKit has made a web view
    /// crashed in the Simulator (#1563), so one is made and dropped first.
    private static func startWebKit() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        _ = WKWebView(frame: .zero, configuration: configuration)
    }

    /// A deleted instance's sign-in page data goes with it.
    static func clear(_ instance: String) async {
        startWebKit()
        try? await WKWebsiteDataStore.remove(forIdentifier: AbemaSignIn.store(for: instance))
    }

    func close() {
        closed = true
        translation?.close()
        translation = nil
        web?.stopLoading()
        web?.navigationDelegate = nil
        web?.uiDelegate = nil
        web?.removeFromSuperview()
        web = nil
        if #available(iOS 18.4, *), let observer = observer as? AbemaSignInObserver { observer.close() }
        observer = nil
    }

    /// Every load is blocked except what the core's approval rule allows,
    /// as WebKit filters can say it.
    private static func rules() async throws -> WKContentRuleList {
        let block: [String: Any] = ["trigger": ["url-filter": ".*"], "action": ["type": "block"]]
        let allowed: [[String: Any]] = AbemaSignIn.resourceFilters.map {
            ["trigger": ["url-filter": $0], "action": ["type": "ignore-previous-rules"]]
        }
        let encoded = String(decoding: try JSONSerialization.data(withJSONObject: [block] + allowed), as: UTF8.self)
        guard
            let list = try await WKContentRuleListStore.default()?.compileContentRuleList(
                forIdentifier: "abema-sign-in", encodedContentRuleList: encoded)
        else { throw URLError(.cannotLoadFromNetwork) }
        return list
    }
}

extension AbemaSignInBrowser: WKNavigationDelegate, WKUIDelegate {
    /// Top-level pages stay on ABEMA's account pages and frames load only
    /// what the core allows. Nothing is downloaded.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        let mainFrame = action.targetFrame?.isMainFrame ?? true
        let url = action.request.url?.absoluteString ?? ""
        if !mainFrame, url == "about:blank" || url == "about:srcdoc" { return .allow }
        if action.shouldPerformDownload {
            signIn.show(.downloads)
            return .cancel
        }
        guard signIn.allows(url, method: action.request.httpMethod ?? "GET", mainFrame: mainFrame) else {
            if mainFrame { signIn.show(.destination) }
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard response.canShowMIMEType else {
            signIn.show(.downloads)
            return .cancel
        }
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
            signIn.show(.http)
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        translation?.loadStarted()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { translation?.loaded() }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        translation?.loaded()
        failed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        translation?.loaded()
        failed(error)
    }

    /// A refused page or a newer load is not a failure of the route.
    private func failed(_ error: any Error) {
        let error = error as NSError
        if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
        // WebKit's "frame load interrupted by policy change".
        if error.domain == "WebKitErrorDomain", error.code == 102 { return }
        signIn.show(.network)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { signIn.refused() }

    /// A new window opens in this page, if the rule allows it.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = action.request.url, signIn.allows(url.absoluteString, method: "GET", mainFrame: true) {
            webView.load(URLRequest(url: url))
        } else {
            signIn.show(.destination)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType
    ) async -> WKPermissionDecision { .deny }
}

/// The app's own WebExtension for one sign-in page (iOS 18.4 or later): a
/// background page and nothing else. It may observe only ABEMA's email
/// request (the core's pattern), reads only its `Authorization` values and
/// sends them, with its URL and method, to the app. WebKit gives it a page's
/// request only when it may also access the page, so it is also granted
/// `abema.tv`'s pages (the core's page pattern), and nothing more. It has no
/// content script and no scripting, and no page can message it. It is
/// unloaded when the sign-in page closes. Each step it reaches is logged by a
/// fixed name (`AbemaSignInStep`).
@available(iOS 18.4, *)
@MainActor
private final class AbemaSignInObserver: NSObject, WKWebExtensionControllerDelegate {
    let controller: WKWebExtensionController
    private let context: WKWebExtensionContext
    private let signIn: AbemaSignIn
    private let window = Window()
    private weak var web: WKWebView?

    private final class Window: NSObject, WKWebExtensionWindow {
        var tab: Tab?
        func tabs(for context: WKWebExtensionContext) -> [any WKWebExtensionTab] { tab.map { [$0] } ?? [] }
        func activeTab(for context: WKWebExtensionContext) -> (any WKWebExtensionTab)? { tab }
    }

    private final class Tab: NSObject, WKWebExtensionTab {
        weak var view: WKWebView?
        weak var window: Window?
        init(view: WKWebView, window: Window) {
            self.view = view
            self.window = window
        }
        func webView(for context: WKWebExtensionContext) -> WKWebView? { view }
        func window(for context: WKWebExtensionContext) -> (any WKWebExtensionWindow)? { window }
    }

    init(store: WKWebsiteDataStore, signIn: AbemaSignIn) async throws {
        self.signIn = signIn
        let pattern = AbemaSignIn.observedPattern
        let page = AbemaSignIn.pagePattern
        let directory = FileManager.default.temporaryDirectory.appending(path: "abema-sign-in", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Self.manifest([pattern, page]).write(to: directory.appending(path: "manifest.json"))
        try Self.background(pattern).write(to: directory.appending(path: "background.js"))
        let webExtension = try await WKWebExtension(resourceBaseURL: directory)
        let setup = WKWebExtensionController.Configuration.nonPersistent()
        setup.defaultWebsiteDataStore = store
        controller = WKWebExtensionController(configuration: setup)
        context = WKWebExtensionContext(for: webExtension)
        super.init()
        controller.delegate = self
        context.setPermissionStatus(.grantedExplicitly, for: WKWebExtension.Permission.webRequest)
        context.setPermissionStatus(.grantedExplicitly, for: WKWebExtension.Permission.nativeMessaging)
        context.setPermissionStatus(.grantedExplicitly, for: try WKWebExtension.MatchPattern(string: pattern))
        context.setPermissionStatus(.grantedExplicitly, for: try WKWebExtension.MatchPattern(string: page))
        try controller.load(context)
        signIn.note(.extensionLoaded)
        // Not awaited: a background page that has not loaded observes nothing,
        // which ends in no grant, as on a page that never sent the request.
        let context = context
        Task {
            do {
                try await context.loadBackgroundContent()
                signIn.note(.backgroundLoaded)
            } catch {
                signIn.note(.backgroundFailed)
            }
        }
    }

    /// The page the extension's events belong to.
    func show(_ view: WKWebView) {
        web = view
        let tab = Tab(view: view, window: window)
        window.tab = tab
        controller.didOpenWindow(window)
        controller.didOpenTab(tab)
        controller.didFocusWindow(window)
    }

    func close() {
        try? controller.unload(context)
    }

    /// The manifest: a background page, `webRequest` and native messaging,
    /// and the request's and pages' patterns. No content script, no
    /// scripting and nothing externally connectable.
    private static func manifest(_ patterns: [String]) throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "manifest_version": 3,
            "name": "Tachiai ABEMA sign-in",
            "version": "1.0",
            "background": ["scripts": ["background.js"], "persistent": false],
            "permissions": ["webRequest", "nativeMessaging"],
            "host_permissions": patterns,
        ] as [String: Any])
    }

    /// Reads only the `Authorization` values of the observed request and sends
    /// them, with its URL and method, to the app. It also says when its
    /// listener is ready, with nothing else.
    private static func background(_ pattern: String) throws -> Data {
        let quoted = String(decoding: try JSONSerialization.data(withJSONObject: [pattern]), as: UTF8.self)
        return Data(
            """
            'use strict';
            const send = message => browser.runtime.sendNativeMessage('tachiai', message).catch(() => {});
            browser.webRequest.onSendHeaders.addListener(details => {
              const authorizations = (details.requestHeaders || [])
                .filter(header => header.name.toLowerCase() === 'authorization')
                .map(header => typeof header.value === 'string' ? header.value : '');
              send({ event: 'request', url: details.url, method: details.method, authorizations });
            }, { urls: \(quoted) }, ['requestHeaders']);
            send({ event: 'ready' });
            """.utf8)
    }

    /// A message from the extension: its listener is ready, or one observed
    /// request. Nothing is sent back.
    func webExtensionController(
        _ controller: WKWebExtensionController, sendMessage message: Any, toApplicationWithIdentifier identifier: String?,
        for extensionContext: WKWebExtensionContext, replyHandler: @escaping (Any?, (any Error)?) -> Void
    ) {
        replyHandler(nil, nil)
        signIn.note(.messageReceived)
        guard extensionContext === context, let values = message as? [String: Any] else { return signIn.note(.messageRefused) }
        switch values["event"] as? String {
        case "ready":
            signIn.note(.listenerReady)
        case "request":
            signIn.note(.requestSeen)
            guard let url = values["url"] as? String, let method = values["method"] as? String,
                let authorizations = values["authorizations"] as? [String]
            else { return signIn.note(.messageRefused) }
            signIn.observed(url: url, method: method, authorizations: authorizations, page: web?.url?.absoluteString)
        default:
            signIn.note(.messageRefused)
        }
    }
}
