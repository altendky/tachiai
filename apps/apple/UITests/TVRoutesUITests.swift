import XCTest

#if os(tvOS)
/// The Routes page on Apple TV, driven with the Siri Remote, with records
/// that end with the launch (`-test-accounts`) and configurations of routes
/// that do not exist. Nothing connects. Apple TV has no file picker or
/// browser: there is no Import file, and Set up Proton and Set up Windscribe
/// show their help, which says to paste the file from another device into
/// manual entry (#2039).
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

    /// Shows a Set up button's or an ⓘ's help, checks that it says `says`,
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

    /// Focus starts on Set up Proton, which shows how to get the file on
    /// another device, as Set up Windscribe does; there is no Import file.
    /// A configuration typed on the keyboard is previewed; Back from the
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
        let proton = app.buttons["Set up Proton"]
        XCTAssertTrue(hasFocus(proton, app, timeout: 10))
        XCTAssertTrue(app.buttons["Set up Windscribe"].exists)
        XCTAssertTrue(app.buttons["Paste / enter manually"].exists)
        XCTAssertFalse(app.buttons["Import file (fallback)"].exists)
        capture(app, "Routes")

        // The page's own help, above, and back down.
        let routesHelp = app.buttons["Info about Routes"]
        reach(routesHelp, in: app)
        XCUIRemote.shared.press(.down)
        sleep(1)
        print("TOPBAR down: \(everyFocused(app))")
        XCTAssertFalse(routesHelp.hasFocus, everyFocused(app))

        let paste = "choose Paste / enter manually"
        help(proton, "Proton setup", says: ["On another device", "select iOS and", paste], app)
        help(app.buttons["Info about Proton setup"], "Proton setup", says: ["select iOS and", paste], app)
        help(
            app.buttons["Set up Windscribe"], "Windscribe setup", says: ["On another device", "for this Apple TV", paste], app)
        let windscribeHelp = app.buttons["Info about Windscribe setup"]
        help(windscribeHelp, "Windscribe setup", says: ["for this Apple TV", paste], app)

        // Down from the row's far end reaches Paste / enter manually.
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
        XCTAssertTrue(hasFocus(name, app, timeout: 10))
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
        app.typeText("Tokyo\n")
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
        XCTAssertTrue(hasFocus(question.buttons["Cancel"], app, timeout: 5))
        capture(app, "Routes, delete")
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(question.waitForNonExistence(timeout: 10))
        XCTAssertTrue(hasFocus(delete, app, timeout: 10), everyFocused(app))
        XCTAssertTrue(line("Tokyo · SOCKS5 proxy", app).exists)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(question.waitForExistence(timeout: 10))
        reach(question.buttons["Delete"], in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Local connection deleted."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["No saved routes."].waitForExistence(timeout: 10))
        // The focus goes back to the page's first control.
        XCTAssertTrue(hasFocus(proton, app, timeout: 10), everyFocused(app))

        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(hasFocus(routes, app, timeout: 10))
    }
}
#endif

#if os(tvOS)
/// TEMPORARY (#2039): whether Down leaves the Providers page's top bar.
final class TVTopBarProbeUITests: XCTestCase {
    @MainActor
    func testDownFromTheProvidersTopBar() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", "none"]
        app.launch()
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        XCUIRemote.shared.press(.right)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.buttons["Provider actions: Twitch"].waitForExistence(timeout: 10))
        for _ in 0..<6 { XCUIRemote.shared.press(.up) }
        let focused = { app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).allElementsBoundByIndex
            .map { "\($0.elementType.rawValue) \($0.label) \($0.frame)" }.joined(separator: " | ") }
        print("PROBE up: \(focused())")
        XCUIRemote.shared.press(.down)
        sleep(1)
        print("PROBE down: \(focused())")
    }
}
#endif
