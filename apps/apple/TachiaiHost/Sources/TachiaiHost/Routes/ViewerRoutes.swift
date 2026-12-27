import Foundation
import TachiaiCore

/// The viewer's feeds, as its routes stop and start them.
@MainActor
protocol RoutedFeeds: AnyObject {
    func fail(_ sides: [FeedSide], with failure: FeedFailure)
    /// Closes the feeds that still run; whether that was confirmed, with
    /// their routes.
    func retire(_ sides: [FeedSide]) async -> Bool
    /// Opens the feeds again, on the routes their providers have now.
    func reopen(_ sides: [FeedSide], _ retry: RetryKind)
    func announce(_ text: String)
    func stop(_ reason: ViewerStop)
}

/// The routes one viewer's feeds play through (Android's startup walk and
/// `ViewerRouteRun`). The shared core's engine tries each provider's routes in
/// order before playback, and moves feeds to another route when theirs was
/// changed or removed, or stopped working. This carries out its effects one
/// at a time; what it waits for comes back as the engine's next event.
@MainActor
public final class ViewerRoutes {
    /// Asks an instance's provider, without changing anything there, whether
    /// the instance can be used on the route it now has.
    public typealias Attempt = @Sendable (_ instance: String) async -> AttemptOutcome

    private static let run: Int64 = 1

    private let routes: ProviderRoutes
    private let attempt: Attempt
    private let nowMs: () -> Int64
    private let log: @Sendable (String) -> Void
    private let instances: [(id: String, service: RouteService)]
    private let slots: [FeedSide: RouteFeedSlot]

    private var engine: RouteEngineState?
    private var effects: [RouteEffect] = []
    private var carrying = false
    private var attempts: [Int64: Task<Void, Never>] = [:]
    private var wake: Task<Void, Never>?
    private var reading = false
    private var readMs: Int64 = 0
    private var stopped = false
    private weak var feeds: (any RoutedFeeds)?
    private var announced: Set<String> = []
    /// The route each instance is tried on.
    private var trying: [String: RouteCandidate] = [:]
    /// The last one each instance was tried on.
    private var tried: [String: RouteCandidate] = [:]
    /// How each startup scope ended, and who waits for that.
    private var outcomes: [Int64: ScopeOutcome] = [:]
    /// A page's own walk, in place of the usual one.
    private var walk: [WalkMode]?
    private var waiting: CheckedContinuation<Void, Never>?
    /// Shows what the startup does.
    private var status: ((String) -> Void)?
    /// The instances whose feeds started on a route.
    private var started: Set<String> = []

    public convenience init(
        _ streams: ChosenStreams, routes: ProviderRoutes, nowMs: @escaping () -> Int64, attempt: @escaping Attempt
    ) {
        self.init(streams, routes: routes, nowMs: nowMs, log: RouteLog.write, attempt: attempt)
    }

    init(
        _ streams: ChosenStreams, routes: ProviderRoutes, nowMs: @escaping () -> Int64,
        log: @escaping @Sendable (String) -> Void, attempt: @escaping Attempt
    ) {
        var instances: [(id: String, service: RouteService)] = []
        var slots: [FeedSide: RouteFeedSlot] = [:]
        for side in FeedSide.both {
            guard let stream = streams[side] else { continue }
            let service: RouteService = stream.service == .abema ? .abema : .twitch
            slots[side] = RouteFeedSlot(feed: side == .a ? 1 : 2, instanceId: stream.instance, service: service)
            if !instances.contains(where: { $0.id == stream.instance }) { instances.append((stream.instance, service)) }
        }
        self.routes = routes
        self.attempt = attempt
        self.nowMs = nowMs
        self.log = log
        self.instances = instances
        self.slots = slots
    }

    /// For the page of one instance, which plays nothing. It asks either
    /// provider on each route.
    init(
        page instance: String, service: RouteService, routes: ProviderRoutes, nowMs: @escaping () -> Int64,
        attempt: @escaping Attempt
    ) {
        self.routes = routes
        self.attempt = attempt
        self.nowMs = nowMs
        log = RouteLog.write
        instances = [(instance, service)]
        slots = [:]
        walk = [.readOnly]
    }

    // MARK: Before playback

    /// Tries each provider's routes in order until one answers, and gives
    /// `show` what it does meanwhile. A provider without a working route fails
    /// its feeds once they start. False when the task was cancelled.
    public func prepare(_ show: @escaping (String) -> Void) async -> Bool {
        for (index, instance) in instances.enumerated() {
            let scope = Int64(index + 1)
            let read = await read()
            guard !Task.isCancelled, !stopped else { break }
            status = show
            var events: [RouteEvent] = []
            if case .snapshot = read { events.append(.settingsObserved(read: read)) }
            events.append(.scopeOpened(scope: scope, instanceId: instance.id, service: instance.service, deadlineMs: nil, skip: []))
            apply(events)
            // Each provider's account is read on each route in turn; an ABEMA
            // guest's first route is held without a read (#1777).
            for mode in walk ?? [.readOnly] {
                // What a kept route is asked replaces that it was kept.
                if case .heldForMutation? = outcomes[scope] { outcomes[scope] = nil }
                apply([.scopeWalk(scope: scope, mode: mode, read: read)])
            }
            await withTaskCancellationHandler {
                while outcomes[scope] == nil, !stopped, engine?.scopes.contains(where: { $0.scope == scope && $0.stopped == nil }) == true {
                    await withCheckedContinuation { waiting = $0 }
                }
            } onCancel: {
                Task { @MainActor in self.stop() }
            }
        }
        status = nil
        if Task.isCancelled { stop() }
        return !stopped
    }

    /// The route a page's requests use, once `prepare` ended: the one that
    /// answered, else the last one tried.
    var route: RouteCandidate? { instances.first.flatMap { found($0.id) } }

    /// The ABEMA instances whose startup kept a route, once `prepare` ended:
    /// their saved accounts' readiness comes before the viewer opens
    /// (Android's readiness targets).
    public var abemaInstances: [String] { instances.filter { $0.service == .abema && found($0.id) != nil }.map(\.id) }

    /// The provider answered on it for the account.
    var admitted: Bool { if case .ready? = outcomes[1] { true } else { false } }

    /// No route gave an answer that lets the page go on.
    var failed: Bool { if case .failed? = outcomes[1] { true } else { false } }

    /// Takes the route the page's account used before, without trying others,
    /// and asks the provider on it unless the user cancelled that.
    func keep(_ candidate: RouteCandidate, asks: Bool, _ show: @escaping (String) -> Void) async -> Bool {
        walk = [.holdExact(proof: candidate.proof)] + (asks ? [.readOnly] : [])
        return await prepare(show)
    }

    // MARK: Playback

    /// The feeds start on the routes found for them.
    func start(_ feeds: any RoutedFeeds) async {
        self.feeds = feeds
        let read = await read()
        readMs = nowMs()
        apply([
            .playbackStarted(
                run: Self.run, feeds: FeedSide.both.compactMap { slots[$0] },
                scopes: instances.enumerated().map { RunScope(instanceId: $1.id, scope: Int64($0 + 1)) }, read: read)
        ])
        started = Set(running?.owners.map(\.instanceId) ?? [])
        apply(instances.indices.map { .scopeClosed(scope: Int64($0 + 1)) })
    }

    /// Reads the saved routes again every few seconds, as Android does: a
    /// changed or removed one moves its feeds.
    func tick() {
        guard running != nil, !reading, nowMs() - readMs >= routeEngineTimings().settingsCheckMs else { return }
        Task { await observe() }
    }

    func observe() async {
        reading = true
        readMs = nowMs()
        let read = await read()
        reading = false
        // One that cannot be read changes nothing here.
        if case .snapshot = read { apply([.settingsObserved(read: read)]) }
    }

    /// The user, another app or Stop holds the feeds: no move starts then.
    func paused(_ paused: Bool) {
        if let running, running.paused != paused { apply([.playbackPaused(run: Self.run, paused: paused)]) }
    }

    /// The feeds that became ready since the last time.
    func ready(_ sides: [FeedSide]) {
        let events = sides.compactMap { slots[$0] }.map { RouteEvent.feedReady(run: Self.run, feed: $0.feed) }
        if running != nil, !events.isEmpty { apply(events) }
    }
    func sustained(_ side: FeedSide) { send(side) { .feedHealthy(run: Self.run, feed: $0, sustained: true) } }
    func failed(_ side: FeedSide, _ failure: RouteFeedFailureInput) {
        send(side) { .feedFailed(run: Self.run, feed: $0, failure: failure) }
    }
    /// Retry once every route failed tries them again from the first.
    func retry(_ side: FeedSide) { send(side) { .userRetry(run: Self.run, feed: $0) } }

    private func send(_ side: FeedSide, _ event: (Int64) -> RouteEvent) {
        if running != nil, let slot = slots[side] { apply([event(slot.feed)]) }
    }

    /// Playback ended, or is not wanted any more.
    public func stop() {
        guard !stopped else { return }
        stopped = true
        wake?.cancel()
        attempts.values.forEach { $0.cancel() }
        attempts = [:]
        effects = []
        status = nil
        for instance in instances { routes.choose(nil, for: instance.id) }
        waiting?.resume()
        waiting = nil
    }

    // MARK: What the viewer shows

    private var running: RouteRunState? { engine?.runs.first }

    /// The feed moves to another route, or waits to.
    func moving(_ side: FeedSide) -> Bool {
        guard let running, let slot = slots[side] else { return false }
        return routeFeedMoving(run: running, feed: slot.feed)
    }

    /// The viewer had a route for the feed's provider.
    func held(_ side: FeedSide) -> Bool { slots[side].map { started.contains($0.instanceId) } ?? false }

    /// Any feed does.
    var switching: Bool { running.map { $0.switch != nil || !$0.pending.isEmpty } ?? false }

    /// The route the feed plays on.
    func route(_ side: FeedSide) -> FailureRoute? {
        running?.owners.first { $0.instanceId == slots[side]?.instanceId }?.candidate.name
    }

    /// Every route of the feed's provider failed.
    func exhausted(_ side: FeedSide) -> Bool { running?.feeds.first { $0.feed == slots[side]?.feed }?.exhausted != nil }

    /// The Status panel's line for the feed and what its pane says in place of
    /// the video.
    func lines(_ side: FeedSide) -> (status: RouteStatusLine?, pane: RouteNotice?) {
        guard let engine, let slot = slots[side],
            case .feed(let status, let pane) = routeFor(state: engine, query: .feed(run: Self.run, feed: slot.feed))
        else { return (nil, nil) }
        return (status, pane)
    }

    // MARK: The engine

    private func apply(_ events: [RouteEvent]) {
        guard !stopped else { return }
        let now = nowMs()
        let applied = routeEngineApply(
            capabilities: ProviderRoutes.capabilities, state: engine,
            steps: events.map { RouteStep(nowMs: now, event: $0, queries: []) })
        engine = applied.state
        effects += applied.results.flatMap(\.effects)
        choose()
        // An effect's own event only adds to these.
        guard !carrying else { return }
        carrying = true
        while !stopped, !effects.isEmpty { carry(effects.removeFirst()) }
        carrying = false
        announced = []
    }

    /// What an instance's requests use from now on: the route it is tried on,
    /// or plays on.
    func choose() {
        guard !stopped else { return }
        for instance in instances {
            let owner = running?.owners.first { $0.instanceId == instance.id }?.candidate
            routes.choose(trying[instance.id] ?? owner ?? found(instance.id), for: instance.id)
        }
    }

    /// What its startup found, until playback starts.
    private func found(_ instance: String) -> RouteCandidate? {
        guard running == nil, let index = instances.firstIndex(where: { $0.id == instance }) else { return nil }
        switch outcomes[Int64(index + 1)] {
        case .ready(let candidate), .heldForMutation(let candidate): return candidate
        // A page goes on there: its account may have to be connected again.
        case .failed: return slots.isEmpty ? tried[instance] : nil
        case nil: return nil
        }
    }

    private func carry(_ effect: RouteEffect) {
        switch effect {
        case .progress(let scope, let progress):
            // Those of a switch are the viewer's, which shows its own line.
            if outcomes[scope] == nil { status?(routeStartupStatusText(status: routeStartupStatus(progress: progress)).render()) }
        case .tryRoute(let scope, let number, let instance, let candidate, _):
            attempts[scope] = Task { await self.attempt(scope, number, instance, candidate) }
        case .cancelAttempts(let scope):
            attempts[scope]?.cancel()
        case .scopeResult(let scope, let outcome):
            outcomes[scope] = outcome
            choose()
            waiting?.resume()
            waiting = nil
        case .startRoute(let route):
            // Each feed starts it for itself as it opens.
            apply([.routeStarted(route: route, ok: true)])
        case .stopRoute(let route):
            // Its feeds' uses ended as they were retired.
            apply([.routeStopped(route: route, confirmed: true)])
        case .retireFeeds(let run, let move, let moved, _):
            Task {
                let confirmed = await feeds?.retire(sides(moved)) ?? true
                apply([.feedsRetired(run: run, switch: move, confirmed: confirmed)])
            }
        case .readSettings:
            Task { apply([.settingsObserved(read: await read())]) }
        case .awaitScopeCleanup(let move, let instance, _):
            // An attempt keeps nothing open.
            apply([.scopeCleanupReady(switch: move, instanceId: instance, admission: .ready)])
        case .failFeeds(_, let failed, let failure): feeds?.fail(sides(failed), with: failure)
        case .retryFeeds(_, let retried, let retry): feeds?.reopen(sides(retried), retry)
        case .stopViewer(_, let reason): feeds?.stop(reason)
        case .notice(_, let notice):
            // Once for feeds that moved together.
            let text = routeNoticeText(notice: notice).render()
            if announced.insert(text).inserted { feeds?.announce(text) }
        case .diagnostic(_, let diagnostic):
            log(viewerDiagnosticLine(diagnostic: .routeSwitch(diagnostic: diagnostic, slots: sides(diagnostic.feeds))))
        case .scheduleWake(let atMs):
            wake?.cancel()
            let ms = max(0, atMs - nowMs())
            wake = Task {
                do { try await Task.sleep(for: .milliseconds(ms)) } catch { return }
                apply([.tick])
            }
        case .applySharedRoute(let run, let move, _, _):
            // Nothing to install: each feed's own requests take its route.
            apply([.sharedRouteApplied(run: run, switch: move, ok: true)])
        case .retireScopes, .refuseBinding: break
        }
    }

    private func attempt(_ scope: Int64, _ number: Int64, _ instance: String, _ candidate: RouteCandidate) async {
        guard !stopped else { return }
        trying[instance] = candidate
        tried[instance] = candidate
        choose()
        let outcome = Task.isCancelled
            ? .rejected(rejection: StartupRejection(reason: .cancelled, transport: nil)) : await attempt(instance)
        let read = await read()
        attempts[scope] = nil
        trying[instance] = nil
        apply([.attemptResult(scope: scope, attempt: number, outcome: outcome, read: read)])
    }

    private func sides(_ feeds: [Int64]) -> [FeedSide] { FeedSide.both.filter { slots[$0].map { feeds.contains($0.feed) } ?? false } }

    private func read() async -> OwnerRead { await routes.settings(of: instances.map(\.id)) }
}
