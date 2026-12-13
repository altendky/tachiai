import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The Routes page: importing, saving and deleting, with records in a
/// temporary directory.
@MainActor
final class RoutesModelTests: XCTestCase {
    private let keys = FakeKeys()
    private var directory: URL!
    private var records: RecordStore!
    private var page: RoutesModel!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: keys)
        page = RoutesModel(records: records)
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: directory) }

    private func text(_ line: RouteSettingsLine) -> String { routeSettingsText(line: line).render() }

    private func settle() async { await eventually { !page.busy } }

    private func save(_ configuration: String, as name: String) async {
        page.enter(configuration)
        await settle()
        page.save(as: name)
        await settle()
        XCTAssertEqual(page.message, text(.saved))
    }

    private func stored() async throws -> RouteInventory {
        try routeInventoryFromStorageBytes(bytes: try await records.read(.routeInventory) ?? Data())
    }

    // MARK: Importing

    func testARouteIsPreviewedNamedAndSaved() async throws {
        page.opened()
        XCTAssertEqual(page.message, text(.readyToImport))
        page.enter(TestRoute.wireGuard())
        XCTAssertTrue(page.busy)
        await settle()
        XCTAssertEqual(page.message, text(.reviewBeforeSaving))
        let key = try XCTUnwrap(parsedRouteInfo(route: SavedRoutes.admit(Data(TestRoute.wireGuard().utf8))).publicKey)
        XCTAssertEqual(
            page.draft?.details,
            "WireGuard\nEndpoint: 192.0.2.1:51820\nPublic key: \(key)\nPrivate keys and credentials: hidden")
        XCTAssertTrue(page.rows.isEmpty)
        for name in ["", "  ", String(repeating: "a", count: Int(modelLimits().maxRouteName) + 1)] {
            XCTAssertFalse(page.canSave(as: name))
            page.save(as: name)
            XCTAssertFalse(page.busy)
        }
        page.save(as: " Tokyo ")
        await settle()
        XCTAssertNil(page.draft)
        XCTAssertEqual(page.message, text(.saved))
        XCTAssertEqual(page.rows.map(\.name), ["Tokyo"])
        XCTAssertEqual(
            page.rows.first?.details,
            "Tokyo · WireGuard\n192.0.2.1:51820\nPublic key: \(key)\nSaved only · not connected")

        // The next launch reads it, and can start it.
        let next = RoutesModel(records: RecordStore(directory: directory, keys: keys))
        next.opened()
        await eventually { next.rows == page.rows }
        let route = try await SavedRoutes(records: records).route(try XCTUnwrap(page.rows.first?.id))
        XCTAssertEqual(parsedRouteInfo(route: route).endpoint, "192.0.2.1:51820")
    }

    func testRoutesKeepTheOrderTheyWereSavedInUntilDeleted() async throws {
        page.opened()
        await save(TestRoute.socks5, as: "Second hand")
        await save(TestRoute.http, as: "Office")
        await save(TestRoute.wireGuard(), as: "Office")
        XCTAssertEqual(
            page.rows.map(\.details),
            [
                "Second hand · SOCKS5 proxy\n192.0.2.2:1080\nSaved only · not connected",
                "Office · HTTP CONNECT proxy\n192.0.2.3:3128\nSaved only · not connected",
                page.rows[2].details,
            ])
        page.delete(page.rows[1].id)
        XCTAssertTrue(page.busy)
        await settle()
        XCTAssertEqual(page.message, text(.deleted))
        XCTAssertEqual(page.rows.map(\.name), ["Second hand", "Office"])
        let left = routeInventorySummaries(inventory: try await stored()).map(\.kind)
        XCTAssertEqual(left, [.socks5, .wireguard])
    }

    func testARefusedConfigurationSaysWhyWithTheKindsThisAppRuns() async throws {
        page.opened()
        XCTAssertNoThrow(try admitRouteImport(bytes: Data(TestRoute.openVPN.utf8), offered: [.openvpn]))
        let kinds: [RouteKind] = [.wireguard, .httpConnect, .socks5]
        func refused(_ category: RouteImportCategory, _ detail: RouteImportDetail = .general) -> String {
            routeImportFailureText(category: category, detail: detail, offered: kinds).render()
        }
        for (configuration, message) in [
            ("a web page", refused(.format)),
            (TestRoute.openVPN, refused(.kind)),
            (TestRoute.openVPN + "\nauth-nocache", refused(.option)),
            (TestRoute.wireGuard().replacingOccurrences(of: "0.0.0.0/0", with: "192.0.2.0/24"), refused(.value, .wireGuardDnsNotRouted)),
            (String(repeating: "a", count: page.entryLimit + 1), refused(.size)),
        ] {
            page.enter(configuration)
            await settle()
            XCTAssertNil(page.draft)
            XCTAssertEqual(page.message, message)
        }
        for text in [page.help, page.formats, refused(.format)] {
            XCTAssertTrue(text.contains("WireGuard") && text.contains("SOCKS5") || text.contains("socks5://"))
            XCTAssertFalse(text.contains("OpenVPN") || text.contains("OpenConnect"))
        }
    }

    func testNothingShownNamesASecret() async {
        page.opened()
        for (configuration, secret) in [
            (TestRoute.wireGuard(), TestRoute.key(1)), (TestRoute.socks5, "canary-secret"), (TestRoute.http, "canary-secret"),
        ] {
            page.enter(configuration)
            await settle()
            let draft = page.draft
            XCTAssertNotNil(draft)
            XCTAssertFalse("\(draft?.details ?? "") \(String(reflecting: draft)) \(page.message ?? "")".contains(secret))
        }
    }

    func testLeavingThePageDropsWhatWasNotSaved() async {
        page.opened()
        page.enter(TestRoute.socks5)
        page.closed()
        XCTAssertFalse(page.busy)
        page.opened()
        XCTAssertEqual(page.message, text(.readyToImport))
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(page.draft)
        page.enter(TestRoute.socks5)
        await settle()
        XCTAssertNotNil(page.draft)
        page.discard()
        XCTAssertNil(page.draft)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent("model-route-inventory.enc").path))
    }

    // MARK: Files

    func testAFileOpenedInTheAppIsReadBeforeThePageIsThere() async throws {
        let file = directory.appendingPathComponent("tunnel.conf")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(TestRoute.wireGuard().utf8).write(to: file)
        page.open(file)
        page.opened()
        XCTAssertNil(page.message)
        await settle()
        XCTAssertEqual(page.message, text(.reviewBeforeSaving))
        XCTAssertNotNil(page.draft)
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))

        try Data(repeating: 0x61, count: page.entryLimit + 1).write(to: file)
        page.open(file)
        XCTAssertNil(page.draft)
        await settle()
        XCTAssertEqual(page.message, routeImportFailureText(category: .size, detail: .general, offered: SavedRoutes.kinds).render())
        try FileManager.default.removeItem(at: file)
        page.open(file)
        await settle()
        XCTAssertEqual(page.message, routeImportUnreadableText().render())
    }

    func testAFileThatNeverArrivesTimesOut() async {
        page = RoutesModel(records: records, importMs: 20) { _ in
            while !Task.isCancelled { await Task.yield() }
            return Data(TestRoute.socks5.utf8)
        }
        page.opened()
        page.open(directory)
        XCTAssertTrue(page.busy)
        await settle()
        XCTAssertEqual(page.message, text(.fileImportTimedOut))
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(page.draft)
        XCTAssertEqual(page.message, text(.fileImportTimedOut))
    }

    func testACopyInTheAppsInboxIsRemovedAndNothingElse() throws {
        let inbox = directory.appendingPathComponent("Inbox")
        try FileManager.default.createDirectory(at: inbox.appendingPathComponent("folder"), withIntermediateDirectories: true)
        let files = [inbox, directory!, inbox.appendingPathComponent("folder")].map { $0.appendingPathComponent("tunnel.conf") }
        for file in files {
            try Data().write(to: file)
            RouteFile.removeCopy(file, inbox: inbox)
        }
        XCTAssertEqual(files.map { FileManager.default.fileExists(atPath: $0.path) }, [false, true, true])
    }

    // MARK: Storage

    func testAChangeThatCannotBeStoredKeepsThePreview() async {
        page.opened()
        await save(TestRoute.socks5, as: "Kept")
        page.enter(TestRoute.http)
        await settle()
        keys.refuse(.keyUnavailable(status: -25308))
        page.save(as: "Office")
        await settle()
        XCTAssertEqual(page.message, text(.saveFailed))
        XCTAssertNotNil(page.draft)
        XCTAssertEqual(page.rows.map(\.name), ["Kept"])
        page.discard()
        page.delete(page.rows[0].id)
        await settle()
        XCTAssertEqual(page.message, text(.deleteFailed))
        XCTAssertEqual(page.rows.map(\.name), ["Kept"])
        keys.refuse(nil)
        page.closed()
        page.opened()
        await eventually { page.message == text(.readyToImport) }
        XCTAssertEqual(page.rows.map(\.name), ["Kept"])
    }

    func testTheModelsLimitOnRoutesHolds() async {
        page.opened()
        let limit = Int(modelLimits().maxRouteProfiles)
        for number in 1...limit { await save("socks5://192.0.2.2:\(number)", as: "Route \(number)") }
        page.enter(TestRoute.http)
        await settle()
        page.save(as: "One more")
        await settle()
        XCTAssertEqual(page.message, text(.saveFailed))
        XCTAssertEqual(page.rows.count, limit)
    }

    func testUnreadableRoutesAreReportedAndLeftAlone() async throws {
        try await records.write(Data("not an inventory".utf8), to: .routeInventory)
        page.opened()
        await eventually { page.message == text(.savedRoutesUnreadable) }
        page.enter(TestRoute.http)
        await settle()
        page.save(as: "Office")
        await settle()
        XCTAssertEqual(page.message, text(.saveFailed))
        let left = try await records.read(.routeInventory)
        XCTAssertEqual(left, Data("not an inventory".utf8))
    }

    func testARouteOfAKindThisAppDoesNotRunStaysStoredAndUnlisted() async throws {
        // As a later version that runs more kinds would store it.
        page.opened()
        await save(TestRoute.socks5, as: "Here")
        let saved = String(decoding: try await records.read(.routeInventory) ?? Data(), as: UTF8.self)
        let other = #"{"id":"00000000-0000-4000-8000-000000000001","name":"Later","kind":"laser","configuration":"canary-secret"}"#
        let both = saved.replacingOccurrences(of: #""profiles":["#, with: #""profiles":["# + other + ",")
        XCTAssertNotEqual(both, saved)
        try await records.write(Data(both.utf8), to: .routeInventory)
        page.closed()
        page.opened()
        await save(TestRoute.http, as: "Office")
        XCTAssertEqual(page.rows.map(\.name), ["Here", "Office"])
        let names = routeInventorySummaries(inventory: try await stored()).map(\.name)
        XCTAssertEqual(names, ["Later", "Here", "Office"])
    }

    func testTheSetupPagesAreTheCores() {
        for (service, line) in [(RouteSetupService.proton, RouteSettingsLine.protonUnavailable), (.windscribe, .windscribeUnavailable)] {
            XCTAssertEqual(page.setupPage(service)?.scheme, "https")
            page.setupUnavailable(service)
            XCTAssertEqual(page.message, text(line))
        }
    }
}
