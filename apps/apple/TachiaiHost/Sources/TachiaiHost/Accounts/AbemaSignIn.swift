import CryptoKit
import Foundation
import Observation
import TachiaiCore
#if canImport(Network)
import Network
#endif

/// The route an ABEMA sign-in page uses, from Connect until the sign-in ends:
/// the instance's own route for the approval browser (Android's approval
/// browser's route).
struct AbemaSignInRoute: Sendable {
    let path: RoutePath
    /// Whether the instance still has this route as it was claimed.
    let holds: @Sendable () async -> Bool
    /// The same route started again, after the app returned to the screen,
    /// whose engine may then have been closed (`RouteEngineOwner.closeAll`);
    /// nil when the instance no longer has it.
    let reopen: @Sendable () async -> RoutePath?

    /// The device's own connection, for tests and a provider that uses it.
    static let system = AbemaSignInRoute(path: .system, holds: { true }, reopen: { .system })
}

extension ProviderRoutes {
    /// The approval browser's route of `instance`; nil when it has none.
    func signIn(_ instance: String) async -> AbemaSignInRoute? {
        let claim = await claim(instance)
        guard let candidate = await claim.check(), let path = try? await open(candidate, for: .abemaApprovalBrowser) else {
            return nil
        }
        let routes = self
        return AbemaSignInRoute(
            path: path, holds: { await claim.check() != nil },
            reopen: {
                guard await claim.check() != nil, let now = await routes.current(candidate, of: instance) else { return nil }
                return try? await routes.open(now, for: .abemaApprovalBrowser)
            })
    }
}

/// Each step of a sign-in page's observation, by a fixed name in the device's
/// log (`TachiaiAbemaAccount event=…`). A name says only which step was
/// reached or which check refused; no URL, header, account or email is in
/// one.
public enum AbemaSignInStep: String, CaseIterable, Sendable {
    /// The app's extension was loaded into the page's controller, or not.
    case extensionLoaded = "EXTENSION_LOADED"
    case extensionFailed = "EXTENSION_FAILED"
    /// Its background page ran, or did not.
    case backgroundLoaded = "BACKGROUND_LOADED"
    case backgroundFailed = "BACKGROUND_FAILED"
    /// A message from the extension arrived; one the app does not take.
    case messageReceived = "MESSAGE_RECEIVED"
    case messageRefused = "MESSAGE_REFUSED"
    /// The background page's listener was added.
    case listenerReady = "LISTENER_READY"
    /// The listener saw a request of the email pattern.
    case requestSeen = "REQUEST_SEEN"
    /// Why an observed request was not kept: the sign-in had ended, the
    /// page was not one of `abema.tv`'s, the URL was not the email request,
    /// its `Authorization` values were not one bearer, or the bearer's
    /// expiry could not be read.
    case notCurrent = "NOT_CURRENT"
    case pageUntrusted = "PAGE_UNTRUSTED"
    case requestUnmatched = "REQUEST_UNMATCHED"
    case bearerRefused = "BEARER_REFUSED"
    case expiryRefused = "EXPIRY_REFUSED"
    /// An observed request's grant was kept for verifying.
    case grantCaptured = "GRANT_CAPTURED"
    /// The page closed with no grant to verify.
    case returnedWithout = "RETURNED_WITHOUT_GRANT"
    /// The page could not go on (`refused()`).
    case pageRefused = "PAGE_REFUSED"
    /// The kept grant's account is being read, and the result was saved.
    case readStarted = "READ_STARTED"
    case grantStored = "GRANT_STORED"
}

/// One ABEMA sign-in page (Android's `AbemaApprovalBrowserActivity`), from
/// Connect until it ends. The app's page shows ABEMA's account page with the
/// instance's own website data on its route; the user signs in on ABEMA's
/// page. What the page reports here is the URL, method and `Authorization`
/// values of ABEMA's own email request, which the app's extension observes
/// (#1777): nothing goes back to the page.
@MainActor
@Observable
public final class AbemaSignIn: Identifiable {
    public let id = UUID()
    /// The website data store the instance's sign-in keeps (Android's own
    /// browser profile): ABEMA's login is remembered there.
    public let store: UUID
    /// Sign in again: the page's remembered login is cleared first.
    public let fresh: Bool
    /// ABEMA's account page.
    public let start: URL
    /// The page's status line.
    public private(set) var line = AbemaApprovalLine.preparing
    /// Each time the route is started again, the page takes its new proxies.
    public private(set) var routeRevision = 0
    /// The route is gone: the page loads nothing more.
    public private(set) var routeLost = false

    @ObservationIgnored private(set) var path: RoutePath
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    @ObservationIgnored private let current: () -> Bool
    @ObservationIgnored private let captured: (AbemaCandidate) -> Void
    @ObservationIgnored private let closed: () -> Void
    @ObservationIgnored private let refusedPage: () -> Void
    @ObservationIgnored private let step: (AbemaSignInStep) -> Void

    init(
        store: UUID, fresh: Bool, path: RoutePath, start: URL? = nil, wallMs: @escaping @Sendable () -> Int64,
        current: @escaping () -> Bool, captured: @escaping (AbemaCandidate) -> Void, closed: @escaping () -> Void,
        refused: @escaping () -> Void, step: @escaping (AbemaSignInStep) -> Void = { _ in }
    ) {
        self.store = store
        self.fresh = fresh
        self.path = path
        self.wallMs = wallMs
        self.current = current
        self.captured = captured
        self.closed = closed
        refusedPage = refused
        self.step = step
        // The core's start page is a fixed https URL.
        self.start = start ?? URL(string: abemaApprovalPolicy().startUrl)!
    }

    /// The website data store of `instance`'s sign-in page. WebKit refuses
    /// some identifiers, among them the default ABEMA instance's
    /// `00000000-0000-0000-0000-000000000001`, so the store's is made from the
    /// instance's: the same for the same instance, a random-form (version 4)
    /// UUID and nothing else that names it.
    public static func store(for instance: String) -> UUID {
        var bytes = Array(SHA256.hash(data: Data("tachiai-abema-sign-in:\(instance)".utf8)).prefix(16))
        bytes[6] = bytes[6] & 0x0f | 0x40
        bytes[8] = bytes[8] & 0x3f | 0x80
        return UUID(
            uuid: (
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7], bytes[8], bytes[9], bytes[10],
                bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
            ))
    }

    /// The match pattern of the one request the extension may observe.
    public static var observedPattern: String { abemaEmailRequestPattern() }

    /// The match pattern of the pages it may observe that request from:
    /// WebKit gives the extension a page's request only when it may also
    /// access the page.
    public static var pagePattern: String { abemaEmailPagePattern() }

    /// The page's content-rule filters: every other load is blocked.
    public static var resourceFilters: [String] { abemaApprovalResourceFilters() }

    public var lineText: String { abemaApprovalText(line: line).render() }

    #if canImport(Network)
    /// For the page's data store: each of its requests goes through the route
    /// or fails.
    public func proxies() throws(RouteRefused) -> [ProxyConfiguration] { try path.proxies() }
    #endif

    // MARK: What the page reports

    /// Whether the page may load `url` (the core's approval rule): a top-level
    /// page of ABEMA's account pages, or any other frame's resource.
    public func allows(_ url: String, method: String, mainFrame: Bool) -> Bool {
        abemaApprovalRequestAllowed(url: url, method: method, mainFrame: mainFrame)
    }

    /// The page shows its status line.
    public func show(_ line: AbemaApprovalLine) { self.line = line }

    /// The page is ready for the user: it says what to do.
    public func loading() { line = abemaApprovalInstructionLine(automaticReturn: false, email: true) }

    /// ABEMA's email request, as the extension observed it while the page
    /// showed `page`. Only a request ABEMA's own account page made, with one
    /// bearer of the account it names, is kept; the latest replaces any
    /// earlier one, as on Android. Only the step it reached is logged.
    public func observed(url: String, method: String, authorizations: [String], page: String?) {
        guard current() else { return step(.notCurrent) }
        guard let page, abemaApprovalTrustedEmailPage(url: page) else { return step(.pageUntrusted) }
        guard let userId = abemaEmailRegistrationId(url: url) else { return step(.requestUnmatched) }
        guard let bearer = revealAbemaEmailCandidateBearer(url: url, method: method, authorizations: authorizations) else {
            return step(.bearerRefused)
        }
        guard let expiresAtMs = try? abemaBearerExpiryMs(bearer: bearer, userId: userId, nowMs: wallMs()) else {
            return step(.expiryRefused)
        }
        step(.grantCaptured)
        captured(AbemaCandidate(userId: userId, bearer: bearer, expiresAtMs: expiresAtMs))
    }

    /// The page's extension reached `step`.
    public func note(_ step: AbemaSignInStep) { self.step(step) }

    /// Return to Tachiai, or Back.
    public func returned() {
        line = .returning
        closed()
    }

    /// The page cannot go on: its web content ended, or its data could not
    /// be cleared. Nothing it captured is verified.
    public func refused() { refusedPage() }

    // MARK: Its route

    /// The app returned to the screen: the route is started again, and the
    /// page takes it. Nil when the instance no longer has it.
    func rerouted(_ path: RoutePath?) {
        guard let path else {
            routeLost = true
            line = .network
            return
        }
        self.path = path
        routeRevision += 1
    }
}
