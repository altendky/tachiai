import XCTest

#if os(iOS)
final class PhoneUITests: XCTestCase {
    @MainActor
    private func launch(dark: Bool) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", dark ? "dark" : "light"]
        app.launch()
        // Shown once the saved setup was read; a fresh install has none.
        XCTAssertTrue(app.staticTexts["Choose at least one configured stream before opening the viewer."]
            .waitForExistence(timeout: 30))
        return app
    }

    /// Keeps a screenshot with the results and returns its mean brightness,
    /// from 0 to 255.
    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) throws -> UInt8 {
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        let context = try XCTUnwrap(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1,
            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
        context.interpolationQuality = .high
        context.draw(try XCTUnwrap(screenshot.image.cgImage), in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return try XCTUnwrap(context.data).load(as: UInt8.self)
    }

    @MainActor
    func testTheEmptyStreamsScreenInLightAndDark() throws {
        for dark in [false, true] {
            let app = launch(dark: dark)
            func count(_ label: String) -> Int {
                app.staticTexts.matching(NSPredicate(format: "label == %@", label)).count
            }
            for line in ["Tachiai", "ABEMA", "Twitch"] { XCTAssertTrue(app.staticTexts[line].exists, line) }
            XCTAssertEqual(count("System network"), 2)
            XCTAssertEqual(count("No configured streams. Add items in Providers."), 2)
            for feed in ["A", "B"] {
                XCTAssertTrue(app.descendants(matching: .any)["Twitch: no stream selected for feed \(feed)"].exists)
            }
            for action in ["Routes", "Providers", "Watch"] {
                XCTAssertTrue(app.buttons[action].exists, action)
                XCTAssertFalse(app.buttons[action].isEnabled, action)
            }
            let brightness = try capture(app, "Streams, \(dark ? "dark" : "light")")
            if dark { XCTAssertLessThan(brightness, 80) } else { XCTAssertGreaterThan(brightness, 180) }
        }
    }

    @MainActor
    func testTheMenuOpensTheLicenses() throws {
        let app = launch(dark: true)
        app.buttons["More options"].tap()
        let licenses = app.buttons["Open-source licenses"]
        XCTAssertTrue(licenses.waitForExistence(timeout: 5))
        _ = try capture(app, "Menu")
        licenses.tap()

        let licensed = app.staticTexts["Tachiai is licensed under MIT OR Apache-2.0, at your option."]
        XCTAssertTrue(licensed.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["tachiai-core-licenses"].waitForExistence(timeout: 10))
        _ = try capture(app, "Licenses")

        app.buttons["LICENSE-MIT"].tap()
        let notice = app.textViews.firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 10))
        XCTAssertTrue((notice.value as? String)?.contains("Permission is hereby granted") ?? false)
        _ = try capture(app, "Notice")

        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(licensed.waitForExistence(timeout: 5))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["Watch"].waitForExistence(timeout: 5))
    }
}
#endif
