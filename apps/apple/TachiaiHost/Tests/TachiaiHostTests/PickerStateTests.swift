import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

@MainActor
final class PickerStateTests: XCTestCase {
    private let chooseStream = "Choose at least one configured stream before opening the viewer."
    private let keys = FakeKeys()
    private let twitch = providerRegistryUncommittedDefault().instances[1]
    private var directory: URL!
    private var store: RecordStore!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        store = RecordStore(directory: directory, keys: keys)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    /// The streams screen of one launch, which no channel's check reaches.
    private func picker() -> PickerModel {
        ProviderPages(
            records: RecordStore(directory: directory, keys: keys), oauth: FakeAccountServer(), api: FakeTwitch([]),
            routes: .test(RecordStore(directory: directory, keys: keys)), abema: .unused).picker
    }

    private func read() async -> PickerState {
        let picker = picker()
        await picker.refresh()
        return picker.state
    }

    func testNothingIsListedBeforeTheSetupIsRead() {
        let picker = picker().state
        XCTAssertEqual(picker.providers, [])
        XCTAssertEqual(picker.messages() + picker.status, [])
        XCTAssertFalse(picker.setupReady)
        XCTAssertFalse(picker.watch)
    }

    func testTheDefaultsStandInForASetupNeverSaved() async {
        let picker = await read()
        XCTAssertEqual(picker.providers.map(\.name), ["ABEMA", "Twitch"])
        XCTAssertEqual(picker.providers.map(\.route), ["System network", "System network"])
        XCTAssertEqual(
            picker.providers.first?.feeds.map(\.label),
            ["ABEMA: no stream selected for feed A", "ABEMA: no stream selected for feed B"])
        XCTAssertEqual(picker.messages(), [])
        XCTAssertEqual(picker.status, [chooseStream])
        XCTAssertTrue(picker.setupReady)
        XCTAssertFalse(picker.watch)
        XCTAssertNil(picker.chosen)
        // Reading stores nothing.
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testASavedSetupIsListed() async throws {
        var registry = providerRegistryUncommittedDefault()
        registry.instances[0].routes = []
        registry.instances[1].customName = "Tokyo"
        registry.instances[1].routes = [
            .saved(route: "11111111-1111-4111-8111-111111111111", nameSnapshot: "Home"), .system,
        ]
        registry.instances.append(ProviderInstance(id: "22222222-2222-4222-8222-222222222222",
            service: .unsupported(token: "future"), defaultName: "Future", customName: nil, routes: [.system],
            previousRoutes: [], extra: []))
        try await store.write(providerRegistryToJson(registry: registry), to: .providerRegistry)

        let picker = await read()
        XCTAssertEqual(picker.providers.map(\.name), ["ABEMA", "Tokyo · Twitch"])
        XCTAssertEqual(picker.providers.map(\.route), ["Route choice required", "Home"])
        XCTAssertTrue(picker.setupReady)
    }

    func testAnUnreadableSetupIsReported() async throws {
        // A stored record that is not a registry.
        try await store.write(Data("{}".utf8), to: .providerRegistry)
        let unreadable = await read()
        XCTAssertEqual(unreadable.providers.map(\.name), ["ABEMA", "Twitch"])
        XCTAssertEqual(unreadable.providers.map(\.route), [nil, nil])
        XCTAssertEqual(unreadable.messages(), [playbackNoticeText(notice: .setupUnreadable).render()])
        XCTAssertEqual(unreadable.status,
            [chooseStream, "Provider setup must be read successfully before playback."])
        XCTAssertFalse(unreadable.setupReady)

        // A key that cannot be used hides the saved choices too.
        try await store.write(
            viewerSelectionToJson(selection: ViewerSelection(a: nil, b: nil, schemaMinor: 0, extra: [])), to: .viewerSelection)
        keys.refuse(.keyUnavailable(status: -25308))
        let locked = await read()
        XCTAssertEqual(
            locked.messages(),
            [playbackNoticeText(notice: .setupUnreadable), playbackNoticeText(notice: .choicesUnreadable)].map { $0.render() })
    }

    // MARK: Choosing streams

    private func add(_ identity: String, _ title: String) async throws {
        _ = try await ConfiguredStreamStore(twitch, records: store).write(.add(entry: FindStreamsEntry(
            key: CatalogResourceKey(provider: "twitch", kind: "video", identity: identity, intent: "VIDEO"), title: title,
            availability: .available, scheduledStartMs: nil, durationSeconds: 3600, broadcastTimes: nil)))
    }

    private func rows(_ picker: PickerModel) -> [PickerState.Stream] { picker.state.providers.flatMap(\.streams) }

    func testChosenStreamsAreWatchedAndKept() async throws {
        try await add("1", "Day 1")
        try await add("2", "Day 2")
        let picker = picker()
        await picker.refresh()
        XCTAssertEqual(rows(picker).map(\.title), ["Day 1", "Day 2"])
        XCTAssertEqual(rows(picker)[0].lines, ["available"])
        XCTAssertEqual(rows(picker)[0].feeds.map(\.label), ["Assign Day 1 to feed A", "Assign Day 1 to feed B"])

        picker.assign(rows(picker)[1], to: .a, checked: true)
        picker.assign(rows(picker)[0], to: .b, checked: true)
        XCTAssertEqual(rows(picker).map { $0.feeds.map(\.selected) }, [[false, true], [true, false]])
        XCTAssertEqual(picker.state.providers[1].feeds.map(\.selected), [true, true])
        XCTAssertEqual(picker.state.status, [])
        XCTAssertTrue(picker.state.watch)
        let chosen = try XCTUnwrap(picker.state.chosen)
        XCTAssertEqual(chosen.a?.title, "Day 2")
        XCTAssertEqual(chosen.a?.instance, twitch.id)
        XCTAssertEqual(chosen.a?.feed.resource.identity, "2")
        XCTAssertEqual(chosen.a?.feed.playback, .twitchVideo)
        XCTAssertEqual(chosen.b?.title, "Day 1")
        await picker.settled()

        // The next launch starts with them.
        let next = self.picker()
        await next.refresh()
        XCTAssertEqual(next.state, picker.state)

        // One feed is enough.
        next.assign(rows(next)[1], to: .a, checked: false)
        XCTAssertNil(next.state.chosen?.a)
        XCTAssertTrue(next.state.watch)
    }

    /// ABEMA's episodes, live channels (#1733) and broadcasts (#1747) play.
    func testAnAbemaEpisodeIsWatchedBesideATwitchStream() async throws {
        let abema = providerRegistryUncommittedDefault().instances[0]
        func add(_ kind: String, _ identity: String, _ intent: String, _ title: String) async throws {
            _ = try await ConfiguredStreamStore(abema, records: store).write(.add(entry: FindStreamsEntry(
                key: CatalogResourceKey(provider: "abema", kind: kind, identity: identity, intent: intent), title: title,
                availability: .available, scheduledStartMs: nil, durationSeconds: nil, broadcastTimes: nil)))
        }
        try await add("episode", "test-1_s1_p1", "VIDEO", "Episode")
        try await add("channel", "sumo", "CHANNEL", "Channel")
        try await add("slot", "sumo/S1", "BROADCAST", "Broadcast")
        try await self.add("1", "Day 1")
        let picker = picker()
        await picker.refresh()
        func row(_ title: String) -> PickerState.Stream { rows(picker).first { $0.title == title }! }
        picker.assign(row("Episode"), to: .a, checked: true)
        picker.assign(row("Day 1"), to: .b, checked: true)
        XCTAssertTrue(picker.state.watch)
        XCTAssertEqual(picker.state.chosen?.a?.feed.playback, .abemaEpisode)
        XCTAssertEqual(picker.state.chosen?.b?.feed.playback, .twitchVideo)
        picker.assign(row("Channel"), to: .a, checked: true)
        XCTAssertTrue(picker.state.watch)
        XCTAssertEqual(picker.state.chosen?.a?.feed.playback, .abemaChannel)
        XCTAssertEqual(picker.state.chosen?.a?.feed.kind, .live)
        picker.assign(row("Broadcast"), to: .a, checked: true)
        XCTAssertTrue(picker.state.watch)
        XCTAssertEqual(picker.state.chosen?.a?.feed.playback, .abemaSlot)
        XCTAssertEqual(picker.state.chosen?.a?.feed.kind, .replay)
        await picker.settled()
    }

    func testARemovedStreamLeavesItsFeedEmpty() async throws {
        try await add("1", "Day 1")
        let picker = picker()
        await picker.refresh()
        picker.assign(rows(picker)[0], to: .a, checked: true)
        await picker.settled()
        let list = try await ConfiguredStreamStore(twitch, records: store).read()
        _ = try await ConfiguredStreamStore(twitch, records: store).write(.remove(id: list.streams[0].id))
        await picker.refresh()
        XCTAssertFalse(picker.state.watch)
        XCTAssertEqual(picker.state.status, [chooseStream])
        await picker.settled()
        let saved = try await store.selection()
        XCTAssertNil(saved?.a)
    }

    func testChoicesThatCannotBeSavedAreReported() async throws {
        try await add("1", "Day 1")
        let picker = picker()
        await picker.refresh()
        keys.refuse(.keyUnavailable(status: -25308))
        picker.assign(rows(picker)[0], to: .a, checked: true)
        await picker.settled()
        XCTAssertTrue(picker.state.watch)
        XCTAssertEqual(picker.state.messages(), [playbackNoticeText(notice: .choicesUnsaved).render()])
        keys.refuse(nil)
        // They are tried again before the app ends.
        await picker.finish()
        XCTAssertEqual(picker.state.messages(), [])
        let saved = try await store.selection()
        XCTAssertNotNil(saved?.a)
        picker.assign(rows(picker)[0], to: .b, checked: true)
        await picker.settled()
        XCTAssertEqual(picker.state.messages(), [])
    }
}
