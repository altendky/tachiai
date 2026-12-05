import XCTest

final class TachiaiUITests: XCTestCase {
    @MainActor
    func testLaunchShowsTitle() {
        XCUIDevice.shared.appearance = .dark
        let app = XCUIApplication()
        app.launch()

        XCTAssertTrue(app.staticTexts["Tachiai"].waitForExistence(timeout: 30))
    }
}
