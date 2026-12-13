@testable import TachiaiHost
import TachiaiCore
import XCTest

/// When feeds that are told to play together start (#1637). What AVPlayer
/// makes of it is in `AVJointStartTests`.
@MainActor
final class JointStartTests: XCTestCase {
    /// What the feeds were told, in order.
    private var told: [String] = []

    private final class Feed: JointFeed {
        let name: String
        let tell: (String) -> Void
        /// Whether it loads as soon as it is asked to, and not at all otherwise.
        let loads: Bool
        private(set) var loading = false
        private var start: Int?
        private var pending: CheckedContinuation<Bool, Never>?

        init(_ name: String, loads: Bool = true, tell: @escaping (String) -> Void) {
            self.name = name
            self.loads = loads
            self.tell = tell
        }

        func play(_ joint: JointStart) {
            start = (start ?? 0) + 1
            joint.ask(self, start: start!)
        }

        /// What Pause, a failure and closing the feed have in common.
        func stop() {
            start = nil
            cancelPreroll()
        }

        let hostNowS = 100.0
        func awaits(_ start: Int) -> Bool { self.start == start }

        func preroll() async -> Bool {
            loading = true
            defer { loading = false }
            return loads ? true : await withCheckedContinuation { pending = $0 }
        }

        func cancelPreroll() {
            pending?.resume(returning: false)
            pending = nil
        }

        func start(atS time: Double?) {
            start = nil
            tell("\(name) \(time.map { "at \($0)" } ?? "by itself")")
        }

        func started() { tell("\(name) started") }
    }

    private func feed(_ name: String, loads: Bool = true) -> Feed {
        Feed(name, loads: loads) { [weak self] in self?.told.append($0) }
    }

    private func wait(_ what: String, until condition: () -> Bool) async throws {
        let end = Date().addingTimeInterval(10)
        while !condition() {
            guard Date() < end else {
                XCTFail(what)
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    func testBothHaveTheirTimeBeforeTheViewerHearsOfOne() async throws {
        let joint = JointStart()
        let (a, b) = (feed("A"), feed("B"))
        a.play(joint)
        b.play(joint)
        try await wait("started") { told.count == 4 }
        XCTAssertEqual(told, ["A at 100.05", "B at 100.05", "A started", "B started"])
    }

    func testOneFeedStartsByItself() async throws {
        let joint = JointStart()
        feed("A", loads: false).play(joint)
        try await wait("started") { told.count == 2 }
        XCTAssertEqual(told, ["A by itself", "A started"])
    }

    func testAFeedThatStopsWhileItLoadsLeavesTheOther() async throws {
        let joint = JointStart()
        let (a, b) = (feed("A", loads: false), feed("B"))
        a.play(joint)
        b.play(joint)
        try await wait("loading") { a.loading }
        a.stop()
        try await wait("started") { told.count == 2 }
        XCTAssertEqual(told, ["B by itself", "B started"])
    }

    func testAFeedThatStopsOnceItHasLoadedLeavesTheOther() async throws {
        let joint = JointStart()
        let (a, b) = (feed("A"), feed("B", loads: false))
        a.play(joint)
        b.play(joint)
        try await wait("loading") { b.loading }
        a.stop()
        try await wait("started") { told.count == 2 }
        XCTAssertEqual(told, ["B by itself", "B started"])
    }

    func testAFeedThatDoesNotLoadHoldsTheOtherForTheCoresLimit() async throws {
        let joint = JointStart()
        let (a, b) = (feed("A", loads: false), feed("B"))
        let began = ContinuousClock.now
        a.play(joint)
        b.play(joint)
        try await wait("started") { told.count == 4 }
        XCTAssertEqual(told, ["A by itself", "B by itself", "A started", "B started"])
        let limit = Duration.milliseconds(playbackLimits().jointStartMs)
        XCTAssertGreaterThanOrEqual(ContinuousClock.now - began, limit)
        XCTAssertLessThan(ContinuousClock.now - began, limit + .seconds(1))
    }

    /// Pause and Play again while the first start still loads.
    func testAnotherStartReplacesTheFirst() async throws {
        let joint = JointStart()
        let (a, b) = (feed("A", loads: false), feed("B"))
        a.play(joint)
        b.play(joint)
        try await wait("loading") { a.loading }
        a.stop()
        b.stop()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(told, [])
        b.play(joint)
        try await wait("started") { told.count == 2 }
        XCTAssertEqual(told, ["B by itself", "B started"])
    }
}
