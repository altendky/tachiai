import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

final class PickerStateTests: XCTestCase {
    private let chooseStream = "Choose at least one configured stream before opening the viewer."
    private let keys = FakeKeys()
    private var directory: URL!
    private var store: RecordStore!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        store = RecordStore(directory: directory, keys: keys)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    func testNothingIsListedBeforeTheSetupIsRead() {
        let picker = PickerState.loading
        XCTAssertEqual(picker.providers, [])
        XCTAssertEqual(picker.messages() + picker.status, [])
        XCTAssertFalse(picker.setupReady)
        XCTAssertFalse(picker.watch)
    }

    func testTheDefaultsStandInForASetupNeverSaved() async {
        let picker = await PickerState.read(from: store)
        XCTAssertEqual(picker.providers.map(\.name), ["ABEMA", "Twitch"])
        XCTAssertEqual(picker.providers.map(\.route), ["System network", "System network"])
        XCTAssertEqual(picker.providers.first?.feeds,
            ["ABEMA: no stream selected for feed A", "ABEMA: no stream selected for feed B"])
        XCTAssertEqual(picker.messages(), [])
        XCTAssertEqual(picker.status, [chooseStream])
        XCTAssertTrue(picker.setupReady)
        XCTAssertFalse(picker.watch)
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

        let picker = await PickerState.read(from: store)
        XCTAssertEqual(picker.providers.map(\.name), ["ABEMA", "Tokyo · Twitch"])
        XCTAssertEqual(picker.providers.map(\.route), ["Route choice required", "Home"])
        XCTAssertTrue(picker.setupReady)
    }

    func testAnUnreadableSetupIsReported() async throws {
        let unreadable = PickerState(.unreadable)
        XCTAssertEqual(unreadable.providers.map(\.name), ["ABEMA", "Twitch"])
        XCTAssertEqual(unreadable.providers.map(\.route), [nil, nil])
        XCTAssertEqual(unreadable.messages(), [playbackNoticeText(notice: .setupUnreadable).render()])
        XCTAssertEqual(unreadable.status,
            [chooseStream, "Provider setup must be read successfully before playback."])
        XCTAssertFalse(unreadable.setupReady)

        // A stored record that is not a registry, and a key that cannot be used.
        try await store.write(Data("{}".utf8), to: .providerRegistry)
        var picker = await PickerState.read(from: store)
        XCTAssertEqual(picker, unreadable)
        keys.refuse(.keyUnavailable(status: -25308))
        picker = await PickerState.read(from: store)
        XCTAssertEqual(picker, unreadable)
    }
}
