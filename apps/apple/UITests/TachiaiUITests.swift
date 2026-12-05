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
        XCTAssertEqual(core.label, "Core catalog limit: 500")
    }
}
