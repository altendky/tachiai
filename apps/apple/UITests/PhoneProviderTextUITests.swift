import XCTest

#if os(iOS)
/// A provider's Provider text settings and a translated title, with answers
/// the app makes itself (`-test-accounts`). Its translator is a stand-in that
/// marks what it translated: the shared translator's models are too large to
/// fetch in a test, and the core's own tests cover it.
final class PhoneProviderTextUITests: XCTestCase {
    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Scrolls the page until `element` can be tapped, upward or down.
    @MainActor
    private func reveal(_ element: XCUIElement, _ app: XCUIApplication, up: Bool = false, file: StaticString = #filePath, line: UInt = #line) {
        _ = element.waitForExistence(timeout: 5)
        for _ in 0..<12 where !(element.exists && element.isHittable) {
            if up { app.swipeDown(velocity: .slow) } else { app.swipeUp(velocity: .slow) }
        }
        XCTAssertTrue(element.isHittable, file: file, line: line)
    }

    @MainActor
    func testTranslatingProviderText() {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-accounts", replay.path]
        app.launch()
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.waitForExistence(timeout: 30))
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        providers.tap()
        let abema = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ABEMA'")).firstMatch
        XCTAssertTrue(abema.waitForExistence(timeout: 10))
        abema.tap()

        // Off unless chosen, with ABEMA's Japanese as the Source language.
        let toggle = app.switches["Translate provider text"]
        reveal(toggle, app)
        XCTAssertEqual(toggle.value as? String, "0")
        XCTAssertTrue(app.staticTexts["Off. Provider text is shown as supplied."].exists)
        let language = app.buttons["Source language: Japanese (default)"]
        reveal(language, app)
        capture(app, "Provider text, off")

        // The stand-in reads Latin text as French.
        language.tap()
        let auto = app.buttons["Auto"]
        XCTAssertTrue(auto.waitForExistence(timeout: 5))
        capture(app, "Source language choices")
        auto.tap()
        XCTAssertTrue(app.buttons["Source language: Auto"].waitForExistence(timeout: 10))
        reveal(toggle, app, up: true)
        toggle.switches.firstMatch.tap()
        for _ in 0..<50 where toggle.value as? String != "1" { usleep(200_000) }
        XCTAssertEqual(toggle.value as? String, "1")
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'On.'")).firstMatch.waitForExistence(timeout: 10))
        capture(app, "Provider text, on")

        // A channel's name shows translated, its original until then.
        let field = app.buttons["Add link"]
        reveal(field, app)
        XCTAssertTrue(field.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        field.tap()
        let link = app.textFields["Provider URL or channel"]
        XCTAssertTrue(link.waitForExistence(timeout: 5))
        link.tap()
        // CI's simulator once lost the tap on a field at rest.
        if !app.textFields.matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch.waitForExistence(timeout: 5) {
            link.tap()
        }
        link.typeText("https://abema.tv/channels/test-sumo")
        // Typed keys reach the app apart from taps, and on a busy simulator Add
        // can overtake the last of them (#1928).
        let typed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "https://abema.tv/channels/test-sumo"), object: link)
        XCTAssertEqual(XCTWaiter().wait(for: [typed], timeout: 10), .completed)
        let add = app.navigationBars.buttons["Add"]
        add.tap()
        XCTAssertTrue(app.buttons["Edit link"].waitForExistence(timeout: 30))
        add.tap()
        XCTAssertTrue(link.waitForNonExistence(timeout: 30))
        let translated = app.buttons["Browse Translated: Test news"]
        reveal(translated, app)
        capture(app, "A translated channel")
    }
}
#endif
