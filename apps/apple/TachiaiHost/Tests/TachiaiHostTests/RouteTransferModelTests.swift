import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Send to another device on the Routes page (#2041), up to the code: what it
/// takes and the steps, with records in a temporary directory. Nothing
/// connects.
@MainActor
final class RouteTransferModelTests: XCTestCase {
    private let keys = FakeKeys()
    private var directory: URL!
    private var page: RoutesModel!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        page = RoutesModel(records: RecordStore(directory: directory, keys: keys))
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: directory) }

    private func text(_ line: RouteSettingsLine) -> String { routeSettingsText(line: line).render() }

    private func save(_ configuration: String, as name: String) async {
        page.enter(configuration)
        await eventually { !page.busy }
        page.save(as: name)
        await eventually { !page.busy }
        XCTAssertEqual(page.message, text(.saved))
    }

    func testSendTakesPastedTextAsAnImportDoes() async {
        page.opened()
        let transfer = page.transfer
        page.openTransfer(.send)
        XCTAssertEqual(transfer.panel, .send)
        XCTAssertNil(page.message)
        XCTAssertEqual(transfer.sendStep, .choose)

        // Refused with the import's message.
        transfer.sendPasted("not a route")
        await eventually { !transfer.sendBusy }
        XCTAssertEqual(transfer.sendStep, .choose)
        XCTAssertNotNil(transfer.sendMessage)
        XCTAssertFalse(transfer.scanOffered)

        transfer.sendPasted(TestRoute.socks5)
        await eventually { !transfer.sendBusy }
        XCTAssertEqual(transfer.sendStep, .code)
        XCTAssertNil(transfer.sendMessage)
        XCTAssertFalse(transfer.codeValid("AB3"))
        XCTAssertFalse(transfer.codeValid("AB3O"))
        XCTAssertTrue(transfer.codeValid("ab-3x"))

        // Scanning: only a route transfer QR code is taken.
        transfer.scan(allowed: false)
        XCTAssertEqual(transfer.sendMessage, text(.cameraDenied))
        XCTAssertEqual(transfer.sendStep, .code)
        transfer.scan(allowed: true)
        XCTAssertNil(transfer.sendMessage)
        XCTAssertEqual(transfer.sendStep, .scan)
        XCTAssertFalse(transfer.scanned("https://example.com/"))
        XCTAssertEqual(transfer.sendStep, .scan)
        transfer.closeScanner()
        XCTAssertEqual(transfer.sendStep, .code)

        // Cancel drops it.
        transfer.closePanel()
        XCTAssertNil(transfer.panel)
        XCTAssertEqual(transfer.sendStep, .choose)
        XCTAssertFalse(transfer.scanOffered)
        // No route was saved or previewed.
        XCTAssertNil(page.draft)
        XCTAssertTrue(page.rows.isEmpty)
    }

    func testASavedWireGuardRouteAsksFirst() async throws {
        page.opened()
        await save(TestRoute.wireGuard(), as: "Tokyo")
        await save(TestRoute.socks5, as: "Proxy")
        let tokyo = try XCTUnwrap(page.rows.first { $0.name == "Tokyo" })
        let proxy = try XCTUnwrap(page.rows.first { $0.name == "Proxy" })
        XCTAssertEqual(tokyo.sendDetails, "Tokyo · WireGuard\n192.0.2.1:51820")
        let transfer = page.transfer
        page.openTransfer(.send)

        transfer.chooseSaved(tokyo)
        XCTAssertEqual(transfer.warning?.id, tokyo.id)
        XCTAssertFalse(transfer.sendBusy)
        transfer.dismissWarning()
        XCTAssertNil(transfer.warning)
        XCTAssertEqual(transfer.sendStep, .choose)

        transfer.chooseSaved(proxy)
        XCTAssertNil(transfer.warning)
        await eventually { !transfer.sendBusy }
        XCTAssertEqual(transfer.sendStep, .code)

        transfer.openSend()
        XCTAssertEqual(transfer.sendStep, .choose)
        transfer.chooseSaved(tokyo)
        transfer.sendSaved(tokyo)
        XCTAssertNil(transfer.warning)
        await eventually { !transfer.sendBusy }
        XCTAssertEqual(transfer.sendStep, .code)

        // Leaving the Routes page closes it.
        page.closed()
        XCTAssertNil(transfer.panel)
    }
}
