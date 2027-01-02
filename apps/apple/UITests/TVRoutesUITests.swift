import XCTest

#if os(tvOS)
/// The Routes page on Apple TV, driven with the Siri Remote, with records
/// that end with the launch (`-test-accounts`) and configurations of routes
/// that do not exist. Nothing connects. Apple TV has no file picker or
/// browser: there is no Import file, Set up Proton or Set up Windscribe, and
/// the page's help says how to paste their file from another device into
/// manual entry (#2039, UX-053).
final class TVRoutesUITests: XCTestCase {
    /// The element that has the remote's focus: the smallest that reports
    /// it, since the views around it may report it too.
    @MainActor
    private func focused(_ app: XCUIApplication) -> XCUIElement? {
        app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).allElementsBoundByIndex
            .min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    }

    /// `element` has the focus, or a view inside it with the same frame.
    @MainActor
    private func hasFocus(_ element: XCUIElement, _ app: XCUIApplication, timeout: TimeInterval = 1) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if element.exists, element.hasFocus { return true }
            if element.exists, let shown = focused(app), shown.frame == element.frame { return true }
            usleep(100_000)
        } while Date() < end
        return false
    }

    /// Moves the focus to `element` with the remote's arrows, each press
    /// toward it from what has the focus: up or down first, and sideways when
    /// that moved nothing, as from a button at the row's far end.
    @MainActor
    private func reach(
        _ element: XCUIElement, in app: XCUIApplication, presses: Int = 20, file: StaticString = #filePath, line: UInt = #line
    ) {
        var stuck: CGRect?
        for _ in 0..<presses {
            if hasFocus(element, app) { return }
            guard let from = focused(app), from.exists else { break }
            let (start, end) = (from.frame, element.frame)
            let (dx, dy) = (end.midX - start.midX, end.midY - start.midY)
            let sideways = abs(dx) > start.width / 2
            let vertical = abs(dy) > start.height / 2 && !(sideways && stuck == start)
            stuck = vertical ? start : nil
            XCUIRemote.shared.press(vertical ? (dy > 0 ? .down : .up) : (dx > 0 ? .right : .left))
        }
        let shown = focused(app).map { "\($0.elementType.rawValue) \($0.label) \($0.frame)" } ?? "nothing"
        XCTAssertTrue(hasFocus(element, app), "focus on \(shown), not \(element.frame)", file: file, line: line)
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// The page's lines, for a failure's message: the test's configurations
    /// are made up.
    @MainActor
    private func lines(_ app: XCUIApplication) -> String {
        app.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " | ")
    }

    /// What reports the focus, for a failure's message.
    @MainActor
    private func everyFocused(_ app: XCUIApplication) -> String {
        app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).allElementsBoundByIndex
            .map { "\($0.elementType.rawValue) \($0.label) \($0.frame)" }.joined(separator: " | ")
    }

    /// A line of the page that holds `text`.
    @MainActor
    private func line(_ text: String, _ app: XCUIApplication) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// Shows an ⓘ's help, checks that it says `says`,
    /// and closes it, which gives the focus back to `button`.
    @MainActor
    private func help(
        _ button: XCUIElement, _ title: String, says: [String], _ app: XCUIApplication, file: StaticString = #filePath,
        line: UInt = #line
    ) {
        reach(button, in: app, file: file, line: line)
        XCUIRemote.shared.press(.select)
        let alert = app.alerts[title]
        XCTAssertTrue(alert.waitForExistence(timeout: 10), title, file: file, line: line)
        for text in says {
            let shown = alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
            XCTAssertTrue(shown.exists, text, file: file, line: line)
        }
        XCTAssertFalse(
            alert.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Import file'")).firstMatch.exists, file: file,
            line: line)
        capture(app, title)
        // Close, its only button.
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(alert.waitForNonExistence(timeout: 10), file: file, line: line)
        XCTAssertTrue(hasFocus(button, app, timeout: 10), file: file, line: line)
    }

    /// Opens manual entry with Paste / enter manually, types `configuration`
    /// on the keyboard and previews it.
    @MainActor
    private func enter(_ configuration: String, _ app: XCUIApplication) {
        let manual = app.buttons["Paste / enter manually"]
        reach(manual, in: app)
        XCUIRemote.shared.press(.select)
        // The same button closes it, and keeps the focus.
        let close = app.buttons["Close manual entry"]
        XCTAssertTrue(close.waitForExistence(timeout: 10))
        XCTAssertTrue(hasFocus(close, app, timeout: 5))
        let entry = app.secureTextFields.firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 10))
        let preview = app.buttons["Preview import"]
        XCTAssertFalse(preview.isEnabled)
        reach(entry, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        app.typeText(configuration)
        capture(app, "Routes, keyboard")
        // Menu leaves the keyboard.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(preview.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        capture(app, "Routes, manual entry")
        reach(preview, in: app)
        XCUIRemote.shared.press(.select)
    }

    /// Focus starts on the heading's ⓘ (UX-054), whose help shows how to get
    /// Proton's and Windscribe's file on another device; there is no Import
    /// file and no Set up button. A configuration typed on the keyboard is previewed; Back from the
    /// preview discards it and gives the focus to Paste / enter manually, as
    /// saving it does; deleting asks first, with Cancel focused. Every control
    /// is reached with the remote, and Menu returns to Routes on the streams
    /// screen. tvOS's keyboard has no Return, and a typed line break never
    /// reaches the field, so a WireGuard file cannot be typed here.
    @MainActor
    func testAddingARouteWithTheRemote() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", "none"]
        app.launch()
        let routes = app.buttons["Routes"]
        XCTAssertTrue(routes.waitForExistence(timeout: 30))
        XCTAssertTrue(hasFocus(routes, app, timeout: 30))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Ready to import. Nothing is connected automatically."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["No saved routes."].exists)
        let routesHelp = app.buttons["Info about Routes"]
        XCTAssertTrue(hasFocus(routesHelp, app, timeout: 10), everyFocused(app))
        XCTAssertTrue(app.buttons["Paste / enter manually"].exists)
        for gone in ["Set up Proton", "Set up Windscribe", "Info about Proton setup", "Import file (fallback)"] {
            XCTAssertFalse(app.buttons[gone].exists, gone)
        }
        capture(app, "Routes")

        // The page's help names the kinds this app runs, then Proton's and
        // Windscribe's steps.
        help(
            routesHelp, "Routes",
            says: [
                "Import and save WireGuard or HTTP CONNECT proxy or SOCKS5 proxy route configurations",
                "Proton setup", "On another device", "select iOS and", "Windscribe setup", "for this Apple TV",
                "choose Paste / enter manually",
            ], app)

        // Down from the heading's far end reaches Paste / enter manually.
        XCUIRemote.shared.press(.down)
        let manual = app.buttons["Paste / enter manually"]
        XCTAssertTrue(hasFocus(manual, app, timeout: 5))

        // Back from the preview discards it, stays on Routes and gives the
        // focus to Paste / enter manually.
        let address = "socks5://viewer:secret@192.0.2.2:1080"
        enter(address, app)
        let endpoint = line("Endpoint: 192.0.2.2:1080", app)
        XCTAssertTrue(endpoint.waitForExistence(timeout: 10), lines(app))
        XCTAssertFalse(line("secret", app).exists)
        let name = app.textFields["Route name"]
        // The preview's own heading, with its ⓘ focused; the page below has
        // its own.
        let previewHelp = app.buttons.matching(NSPredicate(format: "label == 'Info about Routes' AND hasFocus == true"))
            .firstMatch
        XCTAssertTrue(previewHelp.waitForExistence(timeout: 10), everyFocused(app))
        let save = app.buttons["Save route"]
        XCTAssertFalse(save.isEnabled)
        capture(app, "Routes, preview")
        reach(app.buttons["Info about Saving a route"], in: app)
        reach(app.buttons["Discard import"], in: app)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(endpoint.waitForNonExistence(timeout: 10))
        XCTAssertTrue(hasFocus(manual, app, timeout: 10), everyFocused(app))

        // Named and saved.
        enter(address, app)
        XCTAssertTrue(endpoint.waitForExistence(timeout: 10), lines(app))
        reach(name, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        app.typeText("Tokyo")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        reach(save, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Connection saved locally. It is not connected or tested."].waitForExistence(timeout: 10))
        XCTAssertTrue(line("Tokyo · SOCKS5 proxy", app).waitForExistence(timeout: 10))
        XCTAssertTrue(hasFocus(manual, app, timeout: 10), everyFocused(app))
        capture(app, "Routes, saved")

        // Deleting asks first, with Cancel focused, which keeps the route.
        let delete = app.buttons["Delete Tokyo"]
        reach(delete, in: app)
        XCUIRemote.shared.press(.select)
        let question = app.alerts["Delete route?"]
        XCTAssertTrue(question.waitForExistence(timeout: 10))
        // tvOS reports each of its buttons twice.
        let cancel = question.buttons.matching(NSPredicate(format: "label == 'Cancel' AND hasFocus == true")).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 5), everyFocused(app))
        capture(app, "Routes, delete")
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(question.waitForNonExistence(timeout: 10))
        XCTAssertTrue(hasFocus(delete, app, timeout: 10), everyFocused(app))
        XCTAssertTrue(line("Tokyo · SOCKS5 proxy", app).exists)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(question.waitForExistence(timeout: 10))
        reach(question.buttons["Delete"].firstMatch, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Local connection deleted."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["No saved routes."].waitForExistence(timeout: 10))
        // The focus goes back to the page's first control.
        XCTAssertTrue(hasFocus(routesHelp, app, timeout: 10), everyFocused(app))

        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(hasFocus(routes, app, timeout: 10))
    }

    /// Receive from another device shows its code and QR code, or why it could
    /// not start, with Cancel focused; Send to another device offers pasted
    /// text and the saved routes, with no Choose a file, since tvOS has no file
    /// picker. Menu closes each and gives the focus back to its button (#2041).
    @MainActor
    func testReceivingAndSendingARouteWithTheRemote() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", "none"]
        app.launch()
        let routes = app.buttons["Routes"]
        XCTAssertTrue(routes.waitForExistence(timeout: 30))
        XCTAssertTrue(hasFocus(routes, app, timeout: 30))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Ready to import. Nothing is connected automatically."].waitForExistence(timeout: 10))

        let receive = app.buttons["Receive from another device"]
        reach(receive, in: app)
        XCUIRemote.shared.press(.select)
        let shown = [line("Waiting for a route", app), line("Could not start receiving", app), line("needs local network access", app)]
        let end = Date().addingTimeInterval(15)
        while Date() < end, !shown.contains(where: \.exists) { usleep(200_000) }
        XCTAssertTrue(shown.contains(where: \.exists), lines(app))
        // Cancel, the page's only control, has the focus.
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(hasFocus(cancel, app, timeout: 10), everyFocused(app))
        capture(app, "Receive from another device")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 10))
        XCTAssertTrue(hasFocus(receive, app, timeout: 10), everyFocused(app))

        let send = app.buttons["Send to another device"]
        reach(send, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(cancel.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Choose a file"].exists)
        capture(app, "Send to another device")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 10))
        XCTAssertTrue(hasFocus(send, app, timeout: 10), everyFocused(app))
    }
}
#endif
