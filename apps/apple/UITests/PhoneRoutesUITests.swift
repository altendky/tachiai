import XCTest

#if os(iOS)
/// The Routes page, with records that end with the launch (`-test-accounts`)
/// and configurations of routes that do not exist. Nothing connects.
final class PhoneRoutesUITests: XCTestCase {
    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    private func tap(_ button: String, _ app: XCUIApplication) {
        let button = app.buttons[button]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        XCTAssertTrue(button.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        button.tap()
    }

    /// A line of the page that holds `text`.
    @MainActor
    private func line(_ text: String, _ app: XCUIApplication) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// Types `text` into `field` and waits until the field holds all of it:
    /// typed keys reach the app apart from taps and swipes, and on a busy
    /// simulator the next one can overtake the last of them (#1928).
    @MainActor
    private func fill(_ field: XCUIElement, with text: String) {
        field.typeText(text)
        let typed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", text), object: field)
        XCTAssertEqual(XCTWaiter().wait(for: [typed], timeout: 10), .completed)
    }

    /// Types a configuration in and opens its preview.
    @MainActor
    private func enter(_ configuration: String, _ app: XCUIApplication) {
        tap("Paste / enter manually", app)
        let entry = app.secureTextFields.firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        entry.tap()
        entry.typeText(configuration)
        tap("Preview import", app)
    }

    @MainActor
    private func save(_ name: String, _ app: XCUIApplication) {
        XCTAssertTrue(line("Private keys and credentials: hidden", app).waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Save route"].isEnabled)
        let field = app.textFields["Route name"]
        field.tap()
        fill(field, with: name)
        capture(app, "Routes, preview")
        tap("Save route", app)
        XCTAssertTrue(app.staticTexts["Connection saved locally. It is not connected or tested."].waitForExistence(timeout: 10))
    }

    @MainActor
    func testImportingNamingAndDeletingRoutes() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-accounts", "none"]
        app.launch()
        tap("Routes", app)
        XCTAssertTrue(app.staticTexts["Ready to import. Nothing is connected automatically."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["No saved routes."].exists)
        for action in ["Set up Proton", "Set up Windscribe", "Import file (fallback)"] {
            XCTAssertTrue(app.buttons[action].isEnabled, action)
        }
        capture(app, "Routes")

        // Typed in.
        tap("Paste / enter manually", app)
        let entry = app.secureTextFields.firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Preview import"].isEnabled)
        entry.tap()
        entry.typeText("socks5://viewer:secret@192.0.2.2:1080")
        capture(app, "Routes, manual entry")
        tap("Preview import", app)
        XCTAssertTrue(line("Endpoint: 192.0.2.2:1080", app).waitForExistence(timeout: 10))

        // Back and the edge swipe discard the preview and stay on Routes.
        app.navigationBars.buttons.firstMatch.tap()
        enter("socks5://192.0.2.2:1081", app)
        XCTAssertTrue(line("Endpoint: 192.0.2.2:1081", app).waitForExistence(timeout: 10))
        app.textFields["Route name"].tap()
        fill(app.textFields["Route name"], with: "Discarded")
        // A busy CI simulator sometimes drops the swipe, so it is tried again
        // while the preview is still showing (as in #1759).
        let preview = app.buttons["Discard import"]
        let manual = app.buttons["Paste / enter manually"]
        for attempt in 0..<3 where attempt == 0 || (preview.exists && !manual.waitForExistence(timeout: 5)) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
                .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        }
        enter("socks5://viewer:secret@192.0.2.2:1080", app)
        XCTAssertTrue(line("Endpoint: 192.0.2.2:1080", app).waitForExistence(timeout: 10))
        save("Second", app)
        XCTAssertTrue(line("Second · SOCKS5 proxy", app).exists)

        // Pasted, with its line breaks.
        func key(_ byte: UInt8) -> String { Data(repeating: byte, count: 32).base64EncodedString() }
        UIPasteboard.general.string = """
            [Interface]
            PrivateKey = \(key(1))
            Address = 10.64.0.2/32
            DNS = 10.64.0.1

            [Peer]
            PublicKey = \(key(9))
            AllowedIPs = 0.0.0.0/0
            Endpoint = 192.0.2.1:51820
            """
        tap("Paste / enter manually", app)
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        entry.tap()
        // The edit menu's Paste. An iPad keyboard's shortcut bar also has
        // one, but iOS asks before letting it paste another app's text.
        let paste = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == 'Paste' AND NOT (identifier BEGINSWITH 'assistantPaste')")).firstMatch
        for _ in 0..<3 where !paste.exists {
            entry.press(forDuration: 1.2)
            _ = paste.waitForExistence(timeout: 3)
        }
        paste.tap()
        tap("Preview import", app)
        XCTAssertTrue(line("Endpoint: 192.0.2.1:51820", app).waitForExistence(timeout: 10))
        save("Tokyo", app)
        XCTAssertTrue(line("Tokyo · WireGuard", app).exists)
        capture(app, "Routes, saved")

        // Deleting asks first.
        tap("Delete Second", app)
        XCTAssertTrue(app.alerts["Delete route?"].waitForExistence(timeout: 5))
        capture(app, "Routes, delete")
        app.alerts.buttons["Cancel"].tap()
        XCTAssertTrue(line("Second · SOCKS5 proxy", app).exists)
        tap("Delete Second", app)
        app.alerts.buttons["Delete"].tap()
        XCTAssertTrue(app.staticTexts["Local connection deleted."].waitForExistence(timeout: 10))
        XCTAssertFalse(line("Second · SOCKS5 proxy", app).exists)

        // Kept for the next visit, here from Providers.
        app.navigationBars.buttons.firstMatch.tap()
        tap("Providers", app)
        let routes = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Routes'")).firstMatch
        XCTAssertTrue(routes.waitForExistence(timeout: 10))
        // It is disabled, and higher up, until the providers are read.
        XCTAssertTrue(routes.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        capture(app, "Providers, with Routes")
        routes.tap()
        XCTAssertTrue(line("Tokyo · WireGuard", app).waitForExistence(timeout: 10))

        // Chosen for a provider. Without an account it is only held for the sign-in.
        app.navigationBars.buttons.firstMatch.tap()
        tap("Twitch, System network", app)
        let status = line("Using System network", app)
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        // The heading keeps its place beside it.
        let heading = app.staticTexts["Connection"]
        XCTAssertGreaterThan(heading.frame.width, heading.frame.height)
        XCTAssertGreaterThan(status.frame.minX, heading.frame.maxX)
        tap("Add Twitch route", app)
        tap("Add route: Tokyo", app)
        XCTAssertTrue(line("2. Tokyo", app).waitForExistence(timeout: 10))
        capture(app, "Twitch, with a route")
        tap("Remove route: System network", app)
        XCTAssertTrue(line("1. Tokyo", app).waitForExistence(timeout: 10))
        XCTAssertTrue(line("Using Tokyo", app).waitForExistence(timeout: 10))
        capture(app, "Twitch, on a saved route")
        tap("Add Twitch route", app)
        tap("Setup / import routes", app)
        XCTAssertTrue(line("Tokyo · WireGuard", app).waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(line("1. Tokyo", app).waitForExistence(timeout: 10))
    }

    /// Receive from another device shows its code and QR code, or why it could
    /// not start, and Cancel returns to Routes. Send to another device takes
    /// pasted text and then a code; Back returns to Routes. Nothing is sent
    /// (#2041). The Simulator has no camera, so there is no Scan QR code.
    @MainActor
    func testReceivingAndSendingARoute() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-accounts", "none"]
        app.launch()
        tap("Routes", app)
        XCTAssertTrue(app.staticTexts["Ready to import. Nothing is connected automatically."].waitForExistence(timeout: 10))

        tap("Receive from another device", app)
        let waiting = line("Waiting for a route", app)
        let shown = [waiting, line("Could not start receiving", app), line("needs local network access", app)]
        let end = Date().addingTimeInterval(15)
        while Date() < end, !shown.contains(where: \.exists) { usleep(200_000) }
        XCTAssertTrue(shown.contains(where: \.exists))
        if waiting.exists {
            XCTAssertTrue(line("On the other device, open Routes", app).exists)
            XCTAssertTrue(app.descendants(matching: .any)["QR code"].exists)
        }
        capture(app, "Receive from another device")
        tap("Cancel", app)
        XCTAssertTrue(app.buttons["Send to another device"].waitForExistence(timeout: 10))
        XCTAssertFalse(waiting.exists)

        tap("Send to another device", app)
        XCTAssertTrue(app.buttons["Choose a file"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["No saved routes."].exists)
        capture(app, "Send to another device")
        tap("Paste / enter manually", app)
        let entry = app.secureTextFields.firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Next"].isEnabled)
        entry.tap()
        entry.typeText("socks5://viewer:secret@192.0.2.2:1080")
        tap("Next", app)
        XCTAssertTrue(app.staticTexts["Type the code shown on the other device."].waitForExistence(timeout: 10))
        let send = app.buttons["Send"]
        XCTAssertFalse(send.isEnabled)
        XCTAssertFalse(app.buttons["Scan QR code"].exists)
        let code = app.textFields["Code"]
        code.tap()
        code.typeText("ab3x")
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        capture(app, "Send to another device, code")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["Receive from another device"].waitForExistence(timeout: 10))
        XCTAssertFalse(code.exists)
    }
}
#endif
