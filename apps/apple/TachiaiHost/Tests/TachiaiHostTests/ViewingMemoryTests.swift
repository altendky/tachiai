import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

final class ViewingMemoryTests: XCTestCase {
    private var directory: URL!
    private let keys = FakeKeys()
    private var store: RecordStore!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        store = RecordStore(directory: directory, keys: keys)
    }

    override func tearDown() { try? FileManager.default.removeItem(at: directory) }

    private let one = String(repeating: "1", count: 64)
    private let two = String(repeating: "2", count: 64)

    private func feed(_ identity: String) -> PairFeedIdentity {
        PairFeedIdentity(
            instanceId: "instance",
            resource: CatalogIdentity(providerId: "twitch", kind: "video", identity: identity, intent: "VIDEO"), playback: .replay)
    }

    private func spoil(_ record: Record) throws {
        try Data("spoilt".utf8).write(to: directory.appendingPathComponent("\(record.name).enc"))
    }

    func testAnOffsetIsReadBackEitherWayRound() async throws {
        let (pair, turned) = (pairOffsetIdentity(a: feed("1"), b: feed("2")), pairOffsetIdentity(a: feed("2"), b: feed("1")))
        var read = try await store.pairOffset(pair)
        XCTAssertNil(read)
        try await store.save(PairOffsetPreference(offsetMs: 1_500, enabled: true, correspondence: nil), for: pair)
        let again = RecordStore(directory: directory, keys: keys)
        read = try await again.pairOffset(pair)
        XCTAssertEqual(read, PairOffsetPreference(offsetMs: 1_500, enabled: true, correspondence: nil))
        read = try await again.pairOffset(turned)
        XCTAssertEqual(read?.offsetMs, -1_500)
        read = try await again.pairOffset(pairOffsetIdentity(a: feed("1"), b: feed("3")))
        XCTAssertNil(read)
    }

    func testUnreadableOffsetsAreNotReplaced() async throws {
        let pair = pairOffsetIdentity(a: feed("1"), b: feed("2"))
        let preference = PairOffsetPreference(offsetMs: 1_500, enabled: true, correspondence: nil)
        try await store.save(preference, for: pair)
        try spoil(.pairOffsets)
        let file = directory.appendingPathComponent("\(Record.pairOffsets.name).enc")
        for attempt in [{ _ = try await self.store.pairOffset(pair) }, { try await self.store.save(preference, for: pair) }] {
            do {
                try await attempt()
                XCTFail("an unreadable record was taken")
            } catch {}
        }
        XCTAssertEqual(try Data(contentsOf: file), Data("spoilt".utf8))
    }

    func testPositionsAreReadBackReplacedAndForgotten() async throws {
        try await store.save([StoredPosition(item: one, positionMs: 1_000), StoredPosition(item: two, positionMs: 2_000)])
        try await store.save([StoredPosition(item: one, positionMs: 3_000)])
        var read = await store.replayPositions()
        XCTAssertEqual(Dictionary(uniqueKeysWithValues: read.map { ($0.item, $0.positionMs) }), [one: 3_000, two: 2_000])
        try await store.forgetReplayPositions([one, String(repeating: "3", count: 64)])
        read = await store.replayPositions()
        XCTAssertEqual(read, [StoredPosition(item: two, positionMs: 2_000)])
    }

    func testUnreadablePositionsAreNoneAndReplaced() async throws {
        try await store.save([StoredPosition(item: one, positionMs: 1_000)])
        try spoil(.replayPositions)
        var read = await store.replayPositions()
        XCTAssertEqual(read, [])
        try await store.save([StoredPosition(item: two, positionMs: 2_000)])
        read = await store.replayPositions()
        XCTAssertEqual(read, [StoredPosition(item: two, positionMs: 2_000)])
    }
}
