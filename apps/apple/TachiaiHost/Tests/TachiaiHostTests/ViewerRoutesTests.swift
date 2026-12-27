import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Finding a provider's route before playback, and moving its feeds when it
/// changed.
@MainActor
final class ViewerRoutesTests: XCTestCase {
    private let bridge = FakeRouteBridge()
    private let provider = Provider()
    private let audio = FakeAudio()
    private var instance = providerReservedInstanceId(service: .twitch)!
    private var directory: URL!
    private var records: RecordStore!
    private var routes: ProviderRoutes!
    private var shown: [String] = []
    private var announced: [String] = []
    private var ended: [PlaybackNotice] = []
    private var sessions: [MediaFeedSession] = []
    private var watch: Watch!
    /// What happens as a feed's account is checked.
    private var accountCheck: @Sendable () async -> Void = {}
    /// How far the clock is ahead of the real one.
    private var skippedMs: Int64 = 0

    /// Answers on some routes; asked through which, in order.
    private final class Provider: @unchecked Sendable {
        private let lock = NSLock()
        private var asked: [String] = []
        private var outcomes: [String: AttemptOutcome] = [:]
        func answer(_ outcome: AttemptOutcome, on route: String) { lock.withLock { outcomes[route] = outcome } }
        func ask(_ route: String) -> AttemptOutcome {
            lock.withLock {
                asked.append(route)
                return outcomes[route] ?? .admitted
            }
        }
        func take() -> [String] {
            lock.withLock {
                defer { asked = [] }
                return asked
            }
        }
    }

    private final class Checks: @unchecked Sendable {
        private let lock = NSLock()
        private var made = 0
        var count: Int { lock.withLock { made } }
        func add() -> Int {
            lock.withLock {
                made += 1
                return made
            }
        }
    }

    private static let down = AttemptOutcome.rejected(
        rejection: StartupRejection(
            reason: .transport, transport: RouteTransportEvidence(failure: .connect, phase: .connect, localCancellation: false)))

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: FakeKeys())
        routes = ProviderRoutes(records: records, owner: RouteEngineOwner(bridge: bridge, idle: .seconds(60)) { _ in })
    }

    override func tearDown() async throws {
        _ = watch?.stop(.stopped)
        try? FileManager.default.removeItem(at: directory)
    }

    private func save(_ configuration: String, as name: String) async throws -> RouteRef {
        let saved = try await SavedRoutes(records: records).add(name, SavedRoutes.admit(Data(configuration.utf8)))
        return .saved(route: try XCTUnwrap(saved.last?.id), nameSnapshot: name)
    }

    private func choose(_ chosen: [RouteRef]) async throws { try await Self.choose(chosen, for: instance, in: records) }

    private nonisolated static func choose(_ chosen: [RouteRef], for instance: String, in records: RecordStore) async throws {
        try await records.update(.providerRegistry) { stored in
            let registry = try stored.get().map { try providerRegistryFromJson(json: $0) } ?? providerRegistryUncommittedDefault()
            return (try providerRegistryToJson(registry: providerRegistrySetRoutes(registry: registry, id: instance, routes: chosen)), ())
        }
    }

    private func viewer(_ service: FeedProvider = .twitch, feeds: Int = 1, recovery: PlaybackRecovery? = nil) -> ViewerRoutes {
        let streams = (0..<feeds).map { number in
            let stream = service == .abema ? ChosenStream.abemaEpisode(title: "\(number)") : .twitch(title: "\(number)", replay: true)
            return ChosenStream(instance: instance, provider: stream.provider, title: stream.title, feed: stream.feed)
        }
        let start = ContinuousClock.now
        let clock: () -> Int64 = { [unowned self] in Int64((ContinuousClock.now - start) / .milliseconds(1)) + skippedMs }
        let chosen = ChosenStreams(a: streams[0], b: feeds > 1 ? streams[1] : nil)!
        let viewer = ViewerRoutes(chosen, routes: routes, nowMs: clock, log: { _ in }) { [routes, provider] instance in
            // As the account's requests find their route.
            guard let candidate = await routes!.claim(instance).check() else { return .requiresMutation }
            return provider.ask(candidate.name.label)
        }
        watch = Watch(chosen, audio: audio, memory: nil, routes: viewer, recovery: recovery, nowMs: clock) {
            [unowned self, routes] stream, _ in
            let accountCheck = accountCheck
            let session = MediaFeedSession(resolve: { () async throws(FeedRefusal) in
                try await routes!.playback(
                    stream.instance, service: service,
                    prepare: { _ in FeedMedia(address: URL(string: "https://media.invalid/")!, kind: .replay) },
                    serve: { media, _ in media })
            }, authorized: {
                await accountCheck()
                return true
            }) { _ in FakePlayer() }
            sessions.append(session)
            return session
        }
        watch.announced = { [unowned self] in announced.append($0) }
        watch.ended = { [unowned self] in ended.append($0) }
        return viewer
    }

    private func play(_ viewer: ViewerRoutes) async {
        let ready = await viewer.prepare { self.shown.append($0) }
        XCTAssertTrue(ready)
        watch.start()
        await playing()
    }

    private func playing() async {
        await eventually {
            // The feeds that open together become ready in one pass.
            guard sessions.suffix(watch.selected.count).allSatisfy({ $0.player != nil || $0.failure != nil }) else { return false }
            watch.tick()
            return watch.selected.allSatisfy { watch.ready($0) && watch.pane($0).message == nil }
        }
    }

    func testTheFirstRouteThatWorksIsUsed() async throws {
        try await choose([try await save(TestRoute.socks5, as: "Tokyo"), try await save(TestRoute.http, as: "Osaka")])
        provider.answer(Self.down, on: "Tokyo")
        await play(viewer(feeds: 2))
        XCTAssertEqual(provider.take(), ["Tokyo", "Osaka"])
        XCTAssertEqual(bridge.take(), ["listen http", "listen http"])
        XCTAssertTrue(shown.contains { $0.contains("Tokyo") }, "\(shown)")
        XCTAssertTrue(shown.contains { $0.contains("Osaka") }, "\(shown)")
        XCTAssertTrue(watch.routeLine(.a).map { routeStatusLineText(line: $0).render().contains("Osaka") } ?? false)
    }

    /// A route that answered is right for the provider, whatever it answered.
    func testAProvidersRefusalEndsTheSearch() async throws {
        try await choose([try await save(TestRoute.socks5, as: "Tokyo"), .system])
        provider.answer(.rejected(rejection: StartupRejection(reason: .region, transport: nil)), on: "Tokyo")
        let viewer = viewer()
        let ready = await viewer.prepare { _ in }
        XCTAssertTrue(ready)
        watch.start()
        await eventually { !ended.isEmpty || watch.pane(.a).message != nil }
        XCTAssertEqual(provider.take(), ["Tokyo"])
        XCTAssertTrue(sessions.isEmpty)
        XCTAssertEqual(bridge.take(), [])
    }

    func testNothingPlaysWhenNoRouteWorks() async throws {
        try await choose([try await save(TestRoute.socks5, as: "Tokyo"), try await save(TestRoute.http, as: "Osaka")])
        for route in ["Tokyo", "Osaka"] { provider.answer(Self.down, on: route) }
        let viewer = viewer()
        _ = await viewer.prepare { _ in }
        watch.start()
        await eventually { !ended.isEmpty || watch.pane(.a).message != nil }
        XCTAssertEqual(provider.take(), ["Tokyo", "Osaka"])
        XCTAssertTrue(sessions.isEmpty)
        XCTAssertEqual(bridge.take(), [])
    }

    func testARemovedRoutesFeedsMoveToTheNextOne() async throws {
        let tokyo = try await save(TestRoute.socks5, as: "Tokyo"), osaka = try await save(TestRoute.http, as: "Osaka")
        try await choose([tokyo, osaka])
        let viewer = viewer(feeds: 2)
        await play(viewer)
        XCTAssertEqual(bridge.take(), ["listen socks5", "listen socks5"])
        try await choose([osaka])
        await viewer.observe()
        await playing()
        XCTAssertEqual(sessions.count, 4)
        XCTAssertEqual(bridge.take(), ["close socks5", "close socks5", "listen http", "listen http"])
        XCTAssertEqual(provider.take(), ["Tokyo", "Osaka"])
        XCTAssertEqual(announced, [routeNoticeText(notice: .nowUsing(route: .imported(title: "Osaka"))).render()])
        XCTAssertEqual(ended, [])
    }

    /// ABEMA's feeds share a route, which the core waits for. Its account is
    /// read on the route first, once for both (#1777).
    func testAbemasFeedsKeepPlayingOnTheirRouteAndMoveWithIt() async throws {
        instance = providerReservedInstanceId(service: .abema)!
        let tokyo = try await save(TestRoute.socks5, as: "Tokyo"), osaka = try await save(TestRoute.http, as: "Osaka")
        try await choose([tokyo, osaka])
        let viewer = viewer(.abema, feeds: 2)
        await play(viewer)
        XCTAssertEqual(provider.take(), ["Tokyo"])
        XCTAssertEqual(bridge.take(), ["listen socks5", "listen socks5"])
        for moved in [false, true] {
            if moved {
                try await choose([osaka])
                await viewer.observe()
                await playing()
                XCTAssertEqual(bridge.take(), ["close socks5", "close socks5", "listen http", "listen http"])
            }
            // Longer than the core waits.
            try await Task.sleep(for: .milliseconds(3_500))
            watch.tick()
            for side in FeedSide.both { XCTAssertNil(watch.pane(side).message, "moved: \(moved)") }
            XCTAssertEqual(sessions.count, moved ? 4 : 2)
        }
        XCTAssertEqual(ended, [])
    }

    private var asked: [Bool] { sessions.suffix(2).map { ($0.player as? FakePlayer)?.asked == true } }

    /// Whether its route is still being changed or the feed on the new one is
    /// not ready yet.
    func testFeedsThatMoveStayPausedAfterTheOutputIsLost() async throws {
        let tokyo = try await save(TestRoute.socks5, as: "Tokyo"), osaka = try await save(TestRoute.http, as: "Osaka")
        for opened in [false, true] {
            sessions = []
            try await choose([tokyo, osaka])
            let viewer = viewer(feeds: 2)
            await play(viewer)
            XCTAssertEqual(asked, [true, true])
            try await choose([osaka])
            await viewer.observe()
            if opened {
                await eventually { sessions.count == 4 }
            } else {
                XCTAssertTrue(viewer.moving(.a) && viewer.moving(.b))
                XCTAssertEqual(sessions.count, 2)
            }
            audio.outputChanged?(.lost)
            await eventually { sessions.count == 4 }
            await playing()
            skippedMs += 60_000
            watch.tick()
            XCTAssertEqual(asked, [false, false])
            watch.play()
            XCTAssertEqual(asked, [true, true])
            _ = watch.stop(.stopped)
        }
    }

    /// The one feed is checked before the change and the other after it.
    func testBothFeedsMoveWhenTheRouteChangesDuringTheirCheck() async throws {
        let tokyo = try await save(TestRoute.socks5, as: "Tokyo"), osaka = try await save(TestRoute.http, as: "Osaka")
        try await choose([tokyo, osaka])
        let checks = Checks()
        accountCheck = { [records, instance] in
            guard checks.add() == 1 else { return }
            try? await Self.choose([osaka], for: instance, in: records!)
        }
        let viewer = viewer(feeds: 2)
        await play(viewer)
        skippedMs += 60_000
        watch.tick()
        await eventually { checks.count >= 2 }
        await viewer.observe()
        await eventually { sessions.count == 4 }
        await playing()
        XCTAssertEqual(ended, [])
    }

    /// The connection of the feed that plays breaks.
    private func fail() {
        // It counts as playing once it was seen to.
        skippedMs += 1_000
        watch.tick()
        let player = sessions.last?.player as? FakePlayer
        player?.evidence = RequestEvidence(transport: transportErrorRecord(kind: .connect))
        player?.failure = .reason(.networkFailed)
        watch.tick()
    }

    func testAFeedWhoseConnectionKeepsFailingMovesToTheNextRoute() async throws {
        try await choose([try await save(TestRoute.socks5, as: "Tokyo"), try await save(TestRoute.http, as: "Osaka")])
        await play(viewer())
        XCTAssertEqual(provider.take(), ["Tokyo"])
        // It is tried again on its route first.
        for wait in [1_000, 3_000, 10_000] as [Int64] {
            fail()
            XCTAssertEqual(provider.take(), [])
            skippedMs += wait
            watch.tick()
            await playing()
        }
        XCTAssertEqual(sessions.count, 4)
        _ = bridge.take()
        fail()
        await eventually { sessions.count == 5 }
        await playing()
        XCTAssertEqual(provider.take(), ["Osaka"])
        XCTAssertEqual(bridge.take(), ["close socks5", "listen http"])
        XCTAssertEqual(announced, [routeNoticeText(notice: .nowUsing(route: .imported(title: "Osaka"))).render()])
        XCTAssertEqual(ended, [])
    }

    /// The route of a feed that opened again by itself may still run: the
    /// feed's next move finds that, and no other route starts beside it.
    func testAnEarlierRouteWhoseEndIsNotConfirmedStopsTheNextMove() async throws {
        let tokyo = try await save(TestRoute.socks5, as: "Tokyo"), osaka = try await save(TestRoute.http, as: "Osaka")
        try await choose([tokyo, osaka])
        let viewer = viewer()
        await play(viewer)
        _ = bridge.take()
        bridge.fail(["close"])
        fail()
        await eventually { bridge.take() == ["close socks5"] }
        bridge.fail([])
        skippedMs += 1_000
        watch.tick()
        await playing()
        XCTAssertEqual(sessions.count, 2)
        XCTAssertEqual(bridge.take(), ["listen socks5"])
        try await choose([osaka])
        await viewer.observe()
        await eventually { !ended.isEmpty || sessions.count > 2 }
        XCTAssertEqual(ended, [viewerStopNotice(stop: .cleanupUnconfirmed, playbackRetiring: false)])
        XCTAssertEqual(sessions.count, 2)
        XCTAssertEqual(bridge.take(), ["close socks5"])
    }

    func testTheNextViewerWaitsUntilTheRoutesStopped() async throws {
        let recovery = PlaybackRecovery()
        try await choose([try await save(TestRoute.socks5, as: "Tokyo")])
        await play(viewer(feeds: 2, recovery: recovery))
        XCTAssertNil(watch.stop(.stopped))
        XCTAssertFalse(recovery.block.playbackAvailable)
        XCTAssertEqual(recovery.block.line, playbackNoticeText(notice: .routeStoppingWait))
        await eventually { recovery.block.playbackAvailable }
        XCTAssertNil(recovery.block.line)
        XCTAssertFalse(recovery.asking)
        XCTAssertEqual(bridge.take(), ["listen socks5", "listen socks5", "close socks5", "close socks5"])
    }

    /// Also when the one that may still run is not the feed's last one.
    func testARouteThatMayStillRunBlocksTheNextViewer() async throws {
        let recovery = PlaybackRecovery()
        try await choose([try await save(TestRoute.socks5, as: "Tokyo")])
        await play(viewer(recovery: recovery))
        _ = bridge.take()
        bridge.fail(["close"])
        fail()
        await eventually { bridge.take() == ["close socks5"] }
        bridge.fail([])
        skippedMs += 1_000
        watch.tick()
        await playing()
        XCTAssertTrue(recovery.block.playbackAvailable)
        XCTAssertNil(watch.stop(.stopped))
        await eventually { recovery.asking }
        XCTAssertFalse(recovery.block.playbackAvailable)
        XCTAssertTrue(recovery.block.recoveryOptions)
        XCTAssertEqual(
            recovery.block.line, playbackNoticeText(notice: .playbackBlocked(code: cleanupRecoveryCode(recovery: .routeCleanupUnconfirmed))))
    }

    /// Nothing says that its route is to blame.
    func testAFeedWhoseProviderRefusesItStaysOnItsRoute() async throws {
        try await choose([try await save(TestRoute.socks5, as: "Tokyo"), try await save(TestRoute.http, as: "Osaka")])
        let viewer = viewer()
        await play(viewer)
        _ = provider.take()
        (sessions.last?.player as? FakePlayer)?.failure = .reason(.loginRejected)
        watch.tick()
        XCTAssertFalse(viewer.moving(.a))
        XCTAssertEqual(sessions.count, 1)
        XCTAssertEqual(provider.take(), [])
    }

    func testAPausedFeedMovesOncePlaybackGoesOn() async throws {
        let tokyo = try await save(TestRoute.socks5, as: "Tokyo")
        try await choose([tokyo, .system])
        let viewer = viewer()
        await play(viewer)
        watch.pause()
        try await choose([.system])
        await viewer.observe()
        XCTAssertTrue(viewer.moving(.a))
        XCTAssertEqual(sessions.count, 1)
        watch.play()
        await eventually { sessions.count == 2 }
        await playing()
        XCTAssertEqual(bridge.take(), ["listen socks5", "close socks5"])
    }

    /// Whenever it is cancelled: while a route is tried, and between two
    /// providers once one was found.
    func testACancelledSearchEndsAndLeavesNoChoice() async throws {
        try await choose([try await save(TestRoute.socks5, as: "Tokyo"), try await save(TestRoute.http, as: "Osaka")])
        provider.answer(Self.down, on: "Tokyo")
        let stream = ChosenStream.twitch(title: "One", replay: true)
        let streams = ChosenStreams(
            a: ChosenStream(instance: instance, provider: stream.provider, title: stream.title, feed: stream.feed),
            b: ChosenStream(instance: "another", provider: stream.provider, title: stream.title, feed: stream.feed))!
        var wait = 0, ready = false, cancelled = 0
        while !ready {
            let found = Gate()
            let viewer = ViewerRoutes(streams, routes: routes, nowMs: { 0 }, log: { _ in }) { [routes, provider] instance in
                guard let candidate = await routes!.claim(instance).check() else { return .requiresMutation }
                let outcome = provider.ask(candidate.name.label)
                if outcome == .admitted { found.open() }
                return outcome
            }
            let search = Task { await viewer.prepare { _ in } }
            await found.wait()
            for _ in 0..<wait { await Task.yield() }
            search.cancel()
            ready = await search.value
            if ready { viewer.stop() } else { cancelled += 1 }
            let left = await routes.claim(instance).check()
            XCTAssertEqual(left?.name, .imported(title: "Tokyo"), "cancelled after \(wait)")
            wait += 1 + wait / 8
        }
        XCTAssertGreaterThan(cancelled, 0)
    }
}

extension FailureRoute {
    fileprivate var label: String {
        switch self {
        case .imported(let title): title
        case .systemNetwork: "System"
        }
    }
}
