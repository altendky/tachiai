import XCTest

#if os(tvOS)
/// The Apple TV app, driven with the Siri Remote.
final class TachiaiUITests: XCTestCase {
    private static let picker = "Choose at least one configured stream before opening the viewer."

    /// Moves the focus to `element`, pressing each of `presses` in turn until
    /// it has it.
    @MainActor
    private func focus(_ element: XCUIElement, by presses: [XCUIRemote.Button]) -> Bool {
        for press in presses {
            if element.wait(for: \.hasFocus, toEqual: true, timeout: 1) { return true }
            XCUIRemote.shared.press(press)
        }
        return element.wait(for: \.hasFocus, toEqual: true, timeout: 1)
    }

    @MainActor
    func testLaunchShowsTheStreamsScreen() {
        let app = XCUIApplication()
        app.launch()
        // Shown once the saved setup was read; a fresh install has none.
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts["Tachiai"].exists)
        XCTAssertTrue(app.buttons["Providers"].exists)

        // Routes starts the row below the heading and its ⋯.
        let routes = app.buttons["Routes"]
        XCTAssertTrue(routes.exists)
        XCTAssertTrue(focus(routes, by: [.up, .up, .down, .left, .left, .left]))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["No saved routes."].waitForExistence(timeout: 10))

        // Back.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 10))
    }
}
#endif
