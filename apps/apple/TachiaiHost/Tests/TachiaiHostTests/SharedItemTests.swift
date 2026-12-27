import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// An ABEMA link shared to the Share extension (#1841): what is taken, and its
/// preview in Find streams, as Android's share handoff shows it.
@MainActor
final class SharedItemTests: XCTestCase {
    private let clock = FakeClock()
    private let abema = FakeAbema()
    private let bridge = FakeRouteBridge()
    private let instance = providerRegistryUncommittedDefault().instances[0]
    private let link = "https://abema.tv/video/episode/90-1234_s1_p1"
    private var records: RecordStore!
    private var directory: URL!
    private var streams: StreamManagement!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: FakeKeys())
        await abema.set(channels: [("abema-news", "ABEMA NEWS")])
    }

    override func tearDown() async throws {
        streams?.close()
        try? FileManager.default.removeItem(at: directory)
    }

    /// Opens the streams with `item` to preview; whether it was shown.
    private func open(_ item: SharedItem) async -> Bool? {
        let routes = ProviderRoutes.test(records, bridge)
        let channels = AbemaChannels(instance: instance.id, routes: routes, connection: abema, wallMs: clock.clock.wallMs)
        streams = StreamManagement(
            instance: instance, catalog: abema.parts.listings(instance.id, routes, channels, refused: false, clock.clock),
            lengths: ReplayLengths(), records: records, failures: routes.failures, wallMs: clock.clock.wallMs)
        var shown: Bool?
        streams.load()
        streams.preview(item.entry) { shown = $0 }
        await eventually { shown != nil }
        return shown
    }

    func testOnlyAPublicABEMALinkIsAnItem() throws {
        let item = try XCTUnwrap(SharedItem(text: link))
        XCTAssertEqual(item.entry.key, CatalogResourceKey(provider: "abema", kind: "episode", identity: "90-1234_s1_p1", intent: "VIDEO"))
        XCTAssertEqual(item.entry.availability, .unknown)
        for text in ["", "Grand Sumo", "https://example.com/video/episode/90-1234_s1_p1", link + String(repeating: "a", count: 2048)] {
            XCTAssertNil(SharedItem(text: text), text)
        }
    }

    func testTheItemIsPreviewedOnceTheStreamsAreReadAndCanBeAdded() async throws {
        let item = try XCTUnwrap(SharedItem(text: link))
        let shown = await open(item)
        XCTAssertEqual(shown, true)
        XCTAssertEqual(streams.shown.entries, [item.entry])
        let listed = try XCTUnwrap(streams.entries(streams.shown).first)
        XCTAssertTrue(streams.result(listed).canAdd)
        streams.add(listed)
        await eventually { streams.rows?.count == 1 }
        XCTAssertTrue(streams.result(listed).added)
    }

    func testNoItemIsPreviewedWhenTheStreamsCannotBeRead() async throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        // A record whose key is gone.
        try Data("stored".utf8).write(to: directory.appendingPathComponent("model-stream-list-\(instance.id).enc"))
        let shown = await open(try XCTUnwrap(SharedItem(text: link)))
        XCTAssertEqual(shown, false)
        XCTAssertNotEqual(streams.shown.entries.map(\.key), [try XCTUnwrap(SharedItem(text: link)).entry.key])
    }
}
