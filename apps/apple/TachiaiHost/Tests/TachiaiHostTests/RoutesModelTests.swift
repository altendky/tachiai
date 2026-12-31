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
            (TestRoute.openVPN, Self.unsupported("OpenVPN")),
            (TestRoute.openVPN + "\nauth-nocache", Self.unsupported("OpenVPN")),
            ("[OpenConnect]", Self.unsupported("OpenConnect")),
            (TestRoute.wireGuard().replacingOccurrences(of: "0.0.0.0/0", with: "192.0.2.0/24"), refused(.value, .wireGuardDnsNotRouted)),
            (String(repeating: "a", count: page.entryLimit + 1), refused(.size)),
        ] {
            page.enter(configuration)
            await settle()
            XCTAssertNil(page.draft)
            XCTAssertEqual(page.message, message)
        }
        let saved = try await records.read(.routeInventory)
        XCTAssertNil(saved)
        for text in [page.help, page.formats, refused(.format)] {
            XCTAssertTrue(text.contains("WireGuard") && text.contains("SOCKS5") || text.contains("socks5://"))
            XCTAssertFalse(text.contains("OpenVPN") || text.contains("OpenConnect"))
        }
    }

    private static func unsupported(_ kind: String, on device: String = "iPhone") -> String {
        "\(kind) isn't supported on \(device) yet. Use a WireGuard file or a proxy address instead."
    }

    func testThePageNamesItsDeviceAndProtonsOptionForIt() async {
        for (platform, device) in [(RouteTextPlatform.iphone, "iPhone"), (.ipad, "iPad")] {
            page.platform = platform
            page.enter(TestRoute.openVPN)
            await settle()
            XCTAssertEqual(page.message, Self.unsupported("OpenVPN", on: device))
            XCTAssertTrue(page.text(.protonSetupHelp).contains("select iOS and"))
            XCTAssertEqual(page.text(.windscribeSetupHelp), text(.windscribeSetupHelp))
        }
    }

    func testTheAppleTVPageSaysToPasteFromAnotherDevice() async {
        let shared = page.help
        XCTAssertTrue(page.setupOffered)
        page.platform = .appleTv
        // No Set up buttons: the page's help has their steps.
        XCTAssertFalse(page.setupOffered)
        XCTAssertTrue(page.help.hasPrefix(shared + "\n\n"), page.help)
        XCTAssertTrue(page.help.contains(text(.protonSetup) + "\n" + page.text(.protonSetupHelp)), page.help)
        XCTAssertTrue(page.help.hasSuffix(text(.windscribeSetup) + "\n" + page.text(.windscribeSetupHelp)), page.help)
        page.enter(TestRoute.openVPN)
        await settle()
        XCTAssertEqual(page.message, Self.unsupported("OpenVPN", on: "Apple TV"))
        XCTAssertTrue(page.text(.protonSetupHelp).contains("select iOS and"))
        for line in [RouteSettingsLine.protonSetupHelp, .windscribeSetupHelp] {
            let help = page.text(line)
            XCTAssertTrue(help.contains("1. On another device"), help)
            XCTAssertTrue(help.contains("choose Paste / enter manually"), help)
            XCTAssertFalse(help.contains("Import file") || help.contains("Open/Share"), help)
        }
        XCTAssertEqual(page.text(.enterManually), text(.enterManually))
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
        page = RoutesModel(records: records, files: RouteFiles(inboxes: [], load: Self.stuck), importMs: 20)
        page.opened()
        page.open(directory)
        XCTAssertTrue(page.busy)
        await settle()
        XCTAssertEqual(page.message, text(.fileImportTimedOut))
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(page.draft)
        XCTAssertEqual(page.message, text(.fileImportTimedOut))
    }

    /// Reads until it is cancelled.
    private nonisolated static func stuck(_ file: URL) async throws -> Data {
        while !Task.isCancelled { await Task.yield() }
        throw CancellationError()
    }

    private final class Logged: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    /// Both places iOS may leave a copy in, and a page that reads there.
    private func inboxes(
        importMs: Int64 = 10_000, load: (@Sendable (URL) async throws -> Data)? = nil,
        log: @escaping @Sendable (String) -> Void = { _ in }
    ) throws -> [URL] {
        let inboxes = ["Inbox", "app-Inbox"].map { directory.appendingPathComponent($0) }
        for inbox in inboxes { try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true) }
        let files = load.map { RouteFiles(inboxes: inboxes, load: $0, log: log) } ?? RouteFiles(inboxes: inboxes, log: log)
        page = RoutesModel(records: records, files: files, importMs: importMs)
        return inboxes
    }

    private func copy(_ configuration: String, in folder: URL, as name: String = "tunnel.conf") throws -> URL {
        let file = folder.appendingPathComponent(name)
        try Data(configuration.utf8).write(to: file)
        return file
    }

    private func exists(_ file: URL) -> Bool { FileManager.default.fileExists(atPath: file.path) }

    func testACopyInAnInboxIsDeletedHoweverItsImportEnds() async throws {
        for inbox in try inboxes() {
            for (configuration, imported) in [(TestRoute.wireGuard(), true), ("a web page", false), (TestRoute.openVPN, false)] {
                let file = try copy(configuration, in: inbox)
                page.open(file)
                // The page opens for the file, which is still to be read.
                page.opened()
                await settle()
                XCTAssertEqual(page.draft != nil, imported)
                XCTAssertEqual(page.message == Self.unsupported("OpenVPN"), configuration == TestRoute.openVPN)
                XCTAssertFalse(exists(file))
                page.closed()
            }
        }
        for inbox in try inboxes(load: Self.stuck) {
            let file = try copy(TestRoute.socks5, in: inbox)
            page.open(file)
            page.opened()
            try await Task.sleep(for: .milliseconds(50))
            XCTAssertTrue(exists(file), "it is being read")
            page.discard()
            await eventually { !exists(file) }
            page.closed()
        }
    }

    func testOnlyCopiesAreDeleted() async throws {
        let inbox = try inboxes()[0]
        let beside = try copy(TestRoute.socks5, in: directory)
        let below = inbox.appendingPathComponent("folder")
        try FileManager.default.createDirectory(at: below, withIntermediateDirectories: true)
        // A link in the inbox goes; the file it names stays.
        let link = inbox.appendingPathComponent("link.conf")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: beside)
        for file in [beside, try copy(TestRoute.socks5, in: below), link] {
            page.open(file)
            await settle()
            XCTAssertNotNil(page.draft)
        }
        XCTAssertTrue(exists(beside))
        XCTAssertNil(try? FileManager.default.destinationOfSymbolicLink(atPath: link.path))
    }

    func testCopiesAnEarlierLaunchLeftAreDeletedAtLaunchAndWhenThePageOpens() async throws {
        let inboxes = try inboxes(importMs: 1)
        let outside = try copy(TestRoute.socks5, in: directory)
        for launch in [true, false] {
            let left = try inboxes.map { try copy(TestRoute.socks5, in: $0, as: "left.conf") }
            if launch { await page.launched() } else { page.opened() }
            XCTAssertEqual(left.map(exists), [false, false])
        }
        XCTAssertTrue(exists(outside))
    }

    func testACopyThatCannotBeDeletedIsReportedAndDeletedLater() async throws {
        let logged = Logged()
        let inbox = try inboxes(log: logged.add)[0]
        let file = try copy(TestRoute.wireGuard(), in: inbox)
        let manager = FileManager.default
        guard geteuid() != 0 else { throw XCTSkip("Root may delete anything") }
        try manager.setAttributes([.posixPermissions: 0o500], ofItemAtPath: inbox.path)
        page.open(file)
        await settle()
        XCTAssertNotNil(page.draft)
        await eventually { logged.all.count == 1 }
        XCTAssertTrue(logged.all[0].contains("IMPORT_COPY_LEFT"))
        XCTAssertFalse(logged.all[0].contains("tunnel"))
        try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: inbox.path)
        page.opened()
        XCTAssertFalse(exists(file))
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
