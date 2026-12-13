import XCTest

#if os(tvOS)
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
    }
}
#endif
