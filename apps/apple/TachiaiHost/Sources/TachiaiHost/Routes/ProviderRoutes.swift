import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore
#if canImport(Network)
import Network
#endif

/// How a provider's request travels: through its route, or over the device's
/// own connection when that is the route the user chose for the provider.
public struct RoutePath: Sendable {
    let route: OpenRoute?
    /// The connections that this path's own requests (`sendOnce`) share; nil
    /// for a connection of its own each.
    var connections: SharedConnections? = nil

    /// The device's own connection (Android's System network).
    static let system = RoutePath(route: nil)

    /// The same path, whose own requests share their connections until
    /// `connections.end()`, which must come before its route is closed. For
    /// one start, whose requests follow one another within seconds, and the
    /// gateway of the feed it starts (#1749).
    func sharingConnections() -> RoutePath {
        var path = self
        path.connections = SharedConnections()
        return path
    }

    #if canImport(Network)
    /// For a session's `proxyConfigurations`: each of its requests goes through
    /// the route or fails. A closed route gives none. The session must end
    /// before its route is closed.
    public func proxies() throws(RouteRefused) -> [ProxyConfiguration] {
        guard let route else { return [] }
        return [try route.proxy()]
    }
    #endif
}

/// The one session of a path whose requests share their connections, made
/// for the first of them. Like a request's own (`sendOnce`), it caches
/// nothing and keeps no cookie or credential.
final class SharedConnections: @unchecked Sendable {
    private let lock = NSLock()
    private var session: URLSession?
    private var ended = false

    /// The session, which `make` makes the first time; nil once it ended.
    func session(_ make: () throws -> URLSession) rethrows -> URLSession? {
        try using(make) { $0 }
    }

    /// What `use` gives with the session, which `make` makes the first time;
    /// nil once it ended. It cannot end meanwhile, so a request `use` makes on
    /// it is cancelled with it rather than made on a session that ended.
    func using<T>(_ make: () throws -> URLSession, _ use: (URLSession) -> T) rethrows -> T? {
        try lock.withLock {
            guard !ended else { return nil }
            if let session { return use(session) }
            let made = try make()
            session = made
            return use(made)
        }
    }

    /// Ends the session and the requests it has under way.
    func end() {
        let ending = lock.withLock { () -> URLSession? in
            ended = true
            defer { session = nil }
            return session
        }
        ending?.invalidateAndCancel()
    }
}

/// The route of a playing feed.
final class PlaybackRoute: Sendable {
    let path: RoutePath
    /// What the feed stops with when its route does.
    let failure: FeedFailure
    private let check: @Sendable () async -> Bool

    init(_ path: RoutePath, failure: FeedFailure, check: @escaping @Sendable () async -> Bool) {
        self.path = path
        self.failure = failure
        self.check = check
    }

    /// Whether the provider still has this route as it was started.
    func holds() async -> Bool { await check() }

    /// Its requests fail from then on.
    func close() {
        // Its shared connections end before it does (#1749).
        path.connections?.end()
        Task { await ended() }
    }

    /// Closes it, and first its shared connections; whether that was
    /// confirmed.
    @discardableResult
    func ended() async -> Bool {
        path.connections?.end()
        guard let route = path.route else { return true }
        // A repeated call reports the first one's outcome.
        do { try await route.close() } catch { return false }
        return true
    }
}

/// Why an operation has no route. Nothing was sent.
public enum RouteRefused: Error, Equatable {
    /// The provider's routes changed, cannot be read, or the one it uses is
    /// gone.
    case denied
    /// Its route did not start.
    case notStarted(RouteStartFailure)
}

/// The routes the saved providers use (Android's `ProviderRoutePool`): which
/// one an operation may use is the shared core's, from what is saved now.
public struct ProviderRoutes: Sendable {
    /// Each provider instance has routes of its own, as on Android.
    static let capabilities = RoutingCapabilities(
        abema: ServiceRouting(granularity: .perInstance, sharedEffectiveRoute: true),
        twitch: ServiceRouting(granularity: .perInstance, sharedEffectiveRoute: false))

    private let records: RecordStore
    private let owner: RouteEngineOwner
    private let chosen = Chosen()
    /// Where what fails on the routes, and they themselves, is noted.
    private(set) var failures: Failures

    /// The routes an open viewer uses.
    private final class Chosen: @unchecked Sendable {
        private let lock = NSLock()
        private var routes: [String: RouteCandidate] = [:]
        subscript(instance: String) -> RouteCandidate? {
            get { lock.withLock { routes[instance] } }
            set { lock.withLock { routes[instance] = newValue } }
        }
    }

    public init(records: RecordStore, owner: RouteEngineOwner) { self.init(records: records, owner: owner, failures: .none) }

    public init(records: RecordStore, owner: RouteEngineOwner, failures: Failures) {
        self.records = records
        self.owner = owner
        self.failures = failures
    }

    /// The same routes for another page or viewer, whose failures belong
    /// together.
    public func separate() -> ProviderRoutes {
        var routes = self
        routes.failures = failures.separate()
        return routes
    }

    /// What `instance` uses from now on in place of its first route.
    func choose(_ candidate: RouteCandidate?, for instance: String) { chosen[instance] = candidate }

    /// A claim on the route chosen for `instance`, which a change of its other
    /// routes keeps, or on its first one.
    func claim(_ instance: String) async -> RouteClaim {
        var expected: String?
        if let candidate = chosen[instance] {
            // One that is gone is refused.
            expected = await current(candidate, of: instance)?.proof ?? candidate.proof
        }
        // One that is not saved has no routes, whichever service it names.
        var service = RouteService.twitch
        if case .snapshot(let settings) = await settings(of: [instance]), let saved = settings.instances.first {
            service = saved.service
        }
        return RouteClaim(instance, service, expected: expected) { await settings(of: [instance]) }
    }

    /// Runs `operation` with a route of `instance`, which is checked before
    /// and after it: what was read while the route changed is dropped. The
    /// route is closed when `operation` ends.
    func through<T: Sendable>(
        _ instance: String, for purpose: RouteHostPurpose, _ operation: (RoutePath) async throws -> T
    ) async throws -> T {
        let claim = await claim(instance)
        guard let candidate = await claim.check() else { throw RouteRefused.denied }
        let path = try await open(candidate, for: purpose)
        do {
            // Starting the route took time.
            guard await claim.check() != nil else { throw RouteRefused.denied }
            let result = try await operation(path)
            guard await claim.check() != nil else { throw RouteRefused.denied }
            try? await path.route?.close()
            return result
        } catch {
            try? await path.route?.close()
            throw error
        }
    }

    /// Prepares a feed of `instance` whose requests all use the provider's
    /// route until the feed is closed. `prepare` finds the media on that path,
    /// and `serve` gives the player a source whose requests take it. When
    /// `sharingConnections`, the path's own requests and its gateway's share
    /// their connections until the route is closed, as Android's route
    /// session shares one pool (#1749).
    func playback(
        _ instance: String, service: FeedProvider, sharingConnections: Bool = false,
        prepare: @Sendable (RoutePath) async throws(FeedRefusal) -> FeedMedia,
        serve: @Sendable (FeedMedia, RoutePath) async throws(FeedRefusal) -> FeedMedia
    ) async throws(FeedRefusal) -> FeedMedia {
        guard let candidate = await claim(instance).check() else {
            let route = if let chosen = chosen[instance] { chosen } else { await pool(of: instance)?.candidates.first }
            throw Self.refusal(service, route?.name)
        }
        var path: RoutePath
        do { path = try await open(candidate, for: .playback) } catch { throw Self.refusal(service, candidate.name) }
        if sharingConnections { path = path.sharingConnections() }
        let route = PlaybackRoute(path, failure: Self.refusal(service, candidate.name).failure) {
            await current(candidate, of: instance) != nil
        }
        do throws(FeedRefusal) {
            let media = try await prepare(path)
            // Its requests may have used a route chosen meanwhile.
            guard await route.holds() else { throw FeedRefusal(route.failure) }
            var served = try await serve(media, path)
            served.route = route
            return served
        } catch {
            var refused = error
            refused.routeEnded = await route.ended()
            throw refused
        }
    }

    #if canImport(Network)
    /// The feed through the app's own gateway, whose requests use the route.
    /// AVPlayer itself takes no route.
    public func playback(
        _ instance: String, service: FeedProvider, prepare: @Sendable () async throws(FeedRefusal) -> FeedMedia
    ) async throws(FeedRefusal) -> FeedMedia {
        try await playback(
            instance, service: service, prepare: { _ async throws(FeedRefusal) in try await prepare() }
        ) { media, path async throws(FeedRefusal) in
            guard let proxies = try? path.proxies() else { throw Self.refusal(service, nil) }
            return try await media.throughGateway { $0.proxyConfigurations = proxies }
        }
    }
    #endif

    static func refusal(_ service: FeedProvider, _ route: FailureRoute?) -> FeedRefusal {
        FeedRefusal(providerStartupFeedFailure(provider: service, startup: nil, route: route))
    }

    private func pool(of instance: String) async -> RoutePool? {
        guard case .snapshot(let settings) = await settings(of: [instance]) else { return nil }
        return settings.instances.first.map { routePool(instance: $0) }
    }

    /// The route as it is saved now, if the instance still has it unchanged.
    func current(_ candidate: RouteCandidate, of instance: String) async -> RouteCandidate? {
        guard case .snapshot(let settings) = await settings(of: [instance]), let saved = settings.instances.first else {
            return nil
        }
        return routePoolRepin(instance: saved, choice: candidate.choice, configuration: candidate.configuration)
    }

    /// Starts what the core chose, if the saved route is still that one.
    func open(_ candidate: RouteCandidate, for purpose: RouteHostPurpose) async throws(RouteRefused) -> RoutePath {
        switch candidate.choice {
        case .systemNetwork: return .system
        case .saved(let id):
            guard let route = try? await SavedRoutes(records: records).route(id),
                parsedRouteInfo(route: route).configurationKey == candidate.configuration
            else { throw .denied }
            do { return RoutePath(route: try await owner.open(route, for: purpose)) } catch {
                if !Task.isCancelled { failures.report(.routeCreate, error.category) }
                throw .notStarted(error)
            }
        }
    }

    /// What is saved for the instances, as the core compares it; a removed one
    /// is left out. The saved routes are read only when one of them uses any.
    func settings(of instances: [String]) async -> OwnerRead {
        do {
            let saved = try await records.providers().instances.filter { instances.contains($0.id) }
            let uses = saved.contains { $0.routes.contains { if case .saved = $0 { true } else { false } } }
            let inventory = uses ? try await SavedRoutes(records: records).inventory() : routeInventoryEmpty()
            let names = routeInventorySummaries(inventory: inventory)
            return .snapshot(
                settings: RouteSettings(
                    instances: saved.compactMap { instance in
                        Self.service(instance.service).map {
                            InstanceRoutes(
                                instanceId: instance.id, service: $0,
                                routes: instance.routes.map { Self.configured($0, inventory, names) })
                        }
                    }))
        } catch {
            return .failed
        }
    }

    private static func configured(_ route: RouteRef, _ inventory: RouteInventory, _ names: [RouteSummary]) -> ConfiguredRoute {
        switch route {
        case .system: return ConfiguredRoute(choice: .systemNetwork, config: .systemNetwork, runnable: true, name: "")
        case .saved(let id, let snapshot):
            let info = (try? routeInventoryRoute(inventory: inventory, id: id)).map { parsedRouteInfo(route: $0) }
            return ConfiguredRoute(
                choice: .saved(routeId: id), config: info.map { .key(key: $0.configurationKey) } ?? .missing,
                runnable: info.map { SavedRoutes.kinds.contains($0.kind) } ?? false,
                name: names.first { $0.id == id }?.name ?? snapshot ?? "")
        }
    }

    private static func service(_ service: Service) -> RouteService? {
        switch service {
        case .twitch: .twitch
        case .abema: .abema
        default: nil
        }
    }
}

extension RouteStartFailure {
    /// As Android's journal names what starting a route throws.
    fileprivate var category: FailureJournalCategory {
        switch self {
        case .unavailable: .illegalArgument
        case .refused: .illegalState
        case .failed: .io
        }
    }
}

/// One operation's claim on one route of a provider (Android's
/// `ProviderRouteAdmission`): the shared core's binding, in an engine of its
/// own. Once the provider's routes changed or could not be read it refuses for
/// good, and the next operation makes a new claim.
actor RouteClaim {
    private static let binding: Int64 = 0

    private let read: @Sendable () async -> OwnerRead
    private var engine: RouteEngineState?

    init(_ instance: String, _ service: RouteService, expected: String?, read: @escaping @Sendable () async -> OwnerRead) {
        self.read = read
        engine = routeEngineApply(
            capabilities: ProviderRoutes.capabilities, state: nil,
            steps: [
                RouteStep(
                    nowMs: 0,
                    event: .bindingOpened(binding: Self.binding, instanceId: instance, service: service, expected: expected),
                    queries: [])
            ]
        ).state
    }

    /// The route the operation may use now, from what is saved now; nil when
    /// it may use none.
    func check() async -> RouteCandidate? {
        let read = await read()
        let applied = routeEngineApply(
            capabilities: ProviderRoutes.capabilities, state: engine,
            steps: [
                RouteStep(
                    nowMs: 0, event: .bindingChecked(binding: Self.binding, read: read, remainActive: true),
                    queries: [.binding(binding: Self.binding)])
            ])
        engine = applied.state
        guard case .use(let candidate)? = applied.results.last?.answers.first else { return nil }
        return candidate
    }
}
