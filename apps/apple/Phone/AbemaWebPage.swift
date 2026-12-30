import TachiaiHost
import UIKit
#if canImport(WebKit)
import WebKit
#endif

/// ABEMA's pages: the core's page without a browser (#1980). A debug build
/// launched with `TACHIAI_ABEMA_PAGES=web` opens them in web views instead,
/// to compare the two, where there are web views (not on Apple TV).
func abemaPages() -> any AbemaPages {
    #if DEBUG && canImport(WebKit)
    if ProcessInfo.processInfo.environment["TACHIAI_ABEMA_PAGES"] == "web" { return AbemaWebPages() }
    #endif
    return AbemaScriptPages()
}

extension AbemaHelper {
    /// Android's page scripts, as the app's files hold them.
    static let bundled = AbemaHelper(
        control: file("metadata-runtime"), initialize: file("metadata-runtime-initialize"), playback: file("native-bootstrap"))

    private static func file(_ name: String) -> String {
        // Without its scripts a page never answers, and its read fails.
        Bundle.main.url(forResource: name, withExtension: "js").flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""
    }
}

#if canImport(WebKit)
/// Opens ABEMA's pages in web views of their own.
struct AbemaWebPages: AbemaPages {
    func open(_ contents: AbemaPageContents, through path: RoutePath) async throws -> any AbemaPage {
        try await AbemaWebPage(contents, path)
    }
}

/// A page that shows nothing, keeps nothing and loads no other page. Its
/// scripts are its own (`AbemaPageContents`); its policy says which addresses
/// they may ask.
@MainActor
private final class AbemaWebPage: NSObject, AbemaPage {
    private struct Unavailable: Error {}

    private let name: String
    private let address: URL
    private var web: WKWebView?
    private let start: String
    private var opened = false
    private var started = false

    init(_ contents: AbemaPageContents, _ path: RoutePath) throws {
        guard let address = URL(string: contents.address), !contents.policy.contains("\""), let window = Self.window else {
            throw Unavailable()
        }
        name = contents.name
        start = contents.start
        self.address = address
        super.init()
        let settings = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.nonPersistent()
        // Before anything loads. A closed route throws.
        store.proxyConfigurations = try path.proxies()
        settings.websiteDataStore = store
        settings.mediaTypesRequiringUserActionForPlayback = .all
        settings.preferences.javaScriptCanOpenWindowsAutomatically = false
        // As a phone, as Android's and the iPhone's pages ask: an iPad would
        // otherwise ask as a Mac (#1956).
        settings.defaultWebpagePreferences.preferredContentMode = .mobile
        for script in contents.scripts {
            settings.userContentController.addUserScript(
                WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        }
        // WebKit puts the scripts of a view outside the window to sleep.
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: settings)
        web.alpha = 0.01
        web.isUserInteractionEnabled = false
        web.accessibilityElementsHidden = true
        web.navigationDelegate = self
        web.uiDelegate = self
        window.insertSubview(web, at: 0)
        self.web = web
        web.loadHTMLString(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
                + "<meta http-equiv=\"Content-Security-Policy\" content=\"\(contents.policy)\"></head><body></body></html>",
            baseURL: address)
    }

    /// The window that holds the page: the app's, or the Share extension's
    /// sheet's (#1841), which may not use `UIApplication`.
    private static var window: UIWindow? {
        #if SHARE_EXTENSION
        ShareViewController.shown?.view.window
        #else
        UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first
        #endif
    }

    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? {
        guard let web else { throw AbemaPageEnded() }
        guard started else { return nil }
        let answer = try? await web.callAsyncJavaScript(
            """
            const value = window[name]?.[step](...values);
            return value === undefined || value === null ? null : typeof value === 'string' ? value : JSON.stringify(value);
            """,
            arguments: ["name": name, "step": step.function, "values": step.arguments], in: nil, contentWorld: .page)
        guard self.web != nil else { throw AbemaPageEnded() }
        return answer as? String
    }

    func close() async { end() }

    /// Ends the page's requests and its scripts with it.
    private func end() {
        guard let web else { return }
        self.web = nil
        web.stopLoading()
        web.configuration.userContentController.removeAllUserScripts()
        web.removeFromSuperview()
    }
}

extension AbemaWebPage: WKNavigationDelegate, WKUIDelegate {
    /// Only the page itself, once.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard !opened, action.targetFrame?.isMainFrame == true, action.request.url == address else { return .cancel }
        opened = true
        return .allow
    }

    /// The page stands, and its policy applies to what the script asks.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !started else { return }
        started = true
        webView.evaluateJavaScript(start, completionHandler: nil)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { end() }

    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? { nil }

    func webView(
        _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType
    ) async -> WKPermissionDecision { .deny }
}
#endif
