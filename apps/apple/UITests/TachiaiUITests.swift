import XCTest

final class TachiaiUITests: XCTestCase {
    @MainActor
    func testLaunchShowsTitle() {
        XCUIDevice.shared.appearance = .dark
        let app = XCUIApplication()
        app.launch()

        XCTAssertTrue(app.staticTexts["Tachiai"].waitForExistence(timeout: 30))
        let core = app.staticTexts["core-status"]
        XCTAssertTrue(core.waitForExistence(timeout: 5))
        XCTAssertEqual(core.label, "Core 500, model 7")
        #if os(iOS)
        // CI's builds are unsigned, and the Simulator's Keychain refuses those
        // (errSecMissingEntitlement), so this checks that the refusal is
        // reported; TachiaiHostTests covers the records, and a signed build
        // on a phone the Keychain.
        let storage = app.staticTexts["storage-status"]
        let settled = NSPredicate(
            format: "label BEGINSWITH 'Stored' OR label == 'Storage failed: keyUnavailable(status: -34018)'")
        let result = XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: settled, object: storage)], timeout: 10)
        XCTAssertEqual(result, .completed, storage.label)
        #endif
    }
}
