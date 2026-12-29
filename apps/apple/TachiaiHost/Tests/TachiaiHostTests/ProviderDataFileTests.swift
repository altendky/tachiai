import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The provider-data file (#1995): synthetic reads through the model's store,
/// merge and document. The rules are the model's
/// (conformance/model/provider-data/).
@MainActor
final class ProviderDataFileTests: XCTestCase {
    private let keys = FakeKeys()
    private let clock = FakeClock()
    private let instance = providerRegistryUncommittedDefault().instances[0]
    private let day: Int64 = 86_400_000
    private var directory: URL!
    private var records: RecordStore!

    private let day15 = FindStreamsEntry(
        key: CatalogResourceKey(provider: "abema", kind: "slot", identity: "sumo/day15", intent: "BROADCAST"),
        title: "Day 15", availability: .available, scheduledStartMs: nil, durationSeconds: 17_100, broadcastTimes: nil)

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: keys)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func file() -> ProviderDataFile { ProviderDataFile(records: records, wallMs: clock.clock.wallMs) }
    private var streams: ConfiguredStreamStore { ConfiguredStreamStore(instance, records: records) }
    private func listed(_ entry: FindStreamsEntry) -> ProviderDataRead {
        providerDataListed(entry: entry.providerData(instance.id)!, readAtMs: clock.clock.wallMs())
    }
    private func titles(_ data: ProviderDataFile) -> [String?] {
        providerDataRecords(store: data.state).map { record -> String? in
            guard case .present(let value, _) = record.title else { return nil }
            return value
        }
    }
    private func stored() async throws -> Data? { try await records.read(.providerData) }

    func testAnAbsentOrUnreadableRecordLoadsAsEmptyAndTheNextSaveReplacesIt() async throws {
        let absent = file()
        await absent.load()
        XCTAssertEqual(titles(absent), [])
        try await records.write(Data("not a provider-data document".utf8), to: .providerData)
        let data = file()
        await data.load()
        XCTAssertEqual(titles(data), [])
        let unchanged = try await stored()
        XCTAssertEqual(unchanged, Data("not a provider-data document".utf8))
        await data.merge([listed(day15)], into: streams)
        let reopened = file()
        await reopened.load()
        XCTAssertEqual(titles(reopened), ["Day 15"])
    }

    func testAMergeIsSavedAndPublishedAndReadBackByAnotherFile() async throws {
        let first = file()
        await first.merge([listed(day15)], into: streams)
        XCTAssertEqual(titles(first), ["Day 15"])
        let other = file()
        XCTAssertEqual(titles(other), [])
        await other.load()
        XCTAssertEqual(providerDataRecords(store: other.state), providerDataRecords(store: first.state))
    }

    func testLoadingDropsRecordsUnreadForThirtyDaysWithoutWriting() async throws {
        let data = file()
        var day14 = day15
        day14.key.identity = "sumo/day14"
        day14.title = "Day 14"
        await data.merge([listed(day14)], into: streams)
        clock.advance(day)
        await data.merge([listed(day15)], into: streams)
        let written = try await stored()
        clock.advance(29 * day)
        let later = file()
        await later.load()
        XCTAssertEqual(titles(later), ["Day 15"])
        let unchanged = try await stored()
        XCTAssertEqual(unchanged, written)
        clock.advance(day)
        let last = file()
        await last.load()
        XCTAssertEqual(titles(last), [])
    }

    func testABatchTheModelRefusesChangesNothing() async throws {
        let data = file()
        await data.merge([listed(day15)], into: streams)
        let written = try await stored()
        let before = data.state
        var renamed = day15
        renamed.title = "Other"
        // Only a broadcast has a replay length.
        let refused = providerDataReplayLengths(
            instance: instance.id,
            lengths: [StreamReplayLength(resource: Resource(kind: "channel", identity: "abema-news", intent: .channel), seconds: 60)],
            readAtMs: clock.clock.wallMs())
        await data.merge([listed(renamed)] + refused, into: streams)
        let unchanged = try await stored()
        XCTAssertEqual(unchanged, written)
        XCTAssertTrue(data.state === before)
    }

    func testSavedStreamsTakeTheStoresNewerReadsAndRowsOnScreenTheSame() async throws {
        let saved = try await streams.write(.add(entry: day15)).shown
        let data = file()
        // A listing that states no availability or length reads only the title.
        var listing = day15
        listing.title = "Day 15 (final)"
        listing.availability = .unknown
        listing.durationSeconds = nil
        await data.merge([listed(listing)], into: streams)
        var expected = saved
        expected[0].entry.title = "Day 15 (final)"
        let renamed = try await streams.read().shown
        XCTAssertEqual(renamed, expected)
        // Rows already on screen take the same reads, without a read or write.
        XCTAssertEqual(streams.withProviderData(saved, data.state), expected)
        XCTAssertNil(streams.withProviderData(expected, data.state))
        // Nothing newer: nothing changes.
        let list = try await records.read(.streamList(instance.id))
        XCTAssertNil(try streams.withProviderData(list, data.state))
        // A list never stored stays unwritten.
        let twitch = providerRegistryUncommittedDefault().instances[1]
        await data.merge(
            [providerDataLiveStatus(instance: twitch.id, resource: Resource(kind: "broadcaster", identity: "1", intent: .channel), live: true,
                readAtMs: clock.clock.wallMs())],
            into: ConfiguredStreamStore(twitch, records: records))
        let never = try await records.read(.streamList(twitch.id))
        XCTAssertNil(never)
        XCTAssertEqual(providerDataRecords(store: data.state).count, 2)
    }

    /// A schedule slot's listed times reach the model, whose rule reads their
    /// start as the scheduled start (#2028).
    func testAScheduleSlotsStartReachesItsSavedStream() async throws {
        let saved = try await streams.write(.add(entry: day15)).shown
        let start = clock.clock.wallMs() + 3_600_000
        var listing = day15
        listing.broadcastTimes = CatalogBroadcastTimes(startEpochMs: start, endEpochMs: start + 17_100_000)
        await file().merge([listed(listing)], into: streams)
        var expected = saved
        expected[0].entry.scheduledStartMs = start
        let merged = try await streams.read().shown
        XCTAssertEqual(merged, expected)
    }
}
