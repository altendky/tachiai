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
        // Menu leaves the keyboard: Return there starts a new line.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 10))
        print("ENTRY \(configuration.filter(\.isNewline).count) \(configuration.count): \(entry.identifier)")
        XCTAssertTrue(preview.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        capture(app, "Routes, manual entry")
        reach(preview, in: app)
        XCUIRemote.shared.press(.select)
    }

    /// A WireGuard configuration of several lines, with made-up keys.
    private static var wireGuard: String {
        func key(_ byte: UInt8) -> String { Data(repeating: byte, count: 32).base64EncodedString() }
        return """
            [Interface]
            PrivateKey = \(key(1))
            Address = 10.64.0.2/32
            DNS = 10.64.0.1

            [Peer]
            PublicKey = \(key(9))
            AllowedIPs = 0.0.0.0/0
            Endpoint = 192.0.2.1:51820
            """
    }

    /// Focus starts on Set up Proton, which shows how to get the file on
    /// another device, as Set up Windscribe does; there is no Import file.
    /// A WireGuard configuration typed with its line breaks is read whole,
    /// named and saved; Back from a preview discards it and gives the focus
    /// to Paste / enter manually; deleting asks first, with Cancel focused.
    /// Every control is reached with the remote, and Menu returns to Routes
    /// on the streams screen.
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

        // The page's own help, above.
        reach(app.buttons["Info about Routes"], in: app)

        let paste = "choose Paste / enter manually"
        help(proton, "Proton setup", says: ["On another device", "select iOS and", paste], app)
        help(app.buttons["Info about Proton setup"], "Proton setup", says: ["select iOS and", paste], app)
        help(
            app.buttons["Set up Windscribe"], "Windscribe setup", says: ["On another device", "for this Apple TV", paste], app)
        let windscribeHelp = app.buttons["Info about Windscribe setup"]
        help(windscribeHelp, "Windscribe setup", says: ["for this Apple TV", paste], app)

        // Down from the row's far end reaches Paste / enter manually.
        XCUIRemote.shared.press(.down)
        XCTAssertTrue(hasFocus(app.buttons["Paste / enter manually"], app, timeout: 5))

        // One line, then Back from the preview, which discards it and stays
        // on Routes.
        let manual = app.buttons["Paste / enter manually"]
        enter("socks5://192.0.2.2:1080", app)
        let socks = line("Endpoint: 192.0.2.2:1080", app)
        XCTAssertTrue(socks.waitForExistence(timeout: 10), lines(app))
        capture(app, "Routes, one line")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(socks.waitForNonExistence(timeout: 10))
        XCTAssertTrue(hasFocus(manual, app, timeout: 10))

        // A line break typed into a proxy address is kept, so the address is
        // refused, not read as another.
        enter("socks5://192.0.2.2:1\n081", app)
        let refused = app.staticTexts.matching(
            NSPredicate(format: "label BEGINSWITH 'Use ' OR label CONTAINS 'Nothing was saved' OR label CONTAINS 'unsupported'")
        ).firstMatch
        let joined = line("Endpoint: 192.0.2.2:1081", app)
        for _ in 0..<20 where !refused.exists && !joined.exists { usleep(500_000) }
        capture(app, "Routes, a line break")
        XCTAssertTrue(refused.exists, lines(app))
        if joined.exists { XCUIRemote.shared.press(.menu) }
        XCTAssertTrue(hasFocus(manual, app, timeout: 10))

        // Typed with its line breaks, as pasted from another device.
        enter(Self.wireGuard, app)
        XCTAssertTrue(line("Endpoint: 192.0.2.1:51820", app).waitForExistence(timeout: 10), lines(app))
        XCTAssertTrue(line("Private keys and credentials: hidden", app).exists)
        XCTAssertFalse(line(Data(repeating: 1, count: 32).base64EncodedString(), app).exists)
        let name = app.textFields["Route name"]
        XCTAssertTrue(hasFocus(name, app, timeout: 10))
        let save = app.buttons["Save route"]
        XCTAssertFalse(save.isEnabled)
        capture(app, "Routes, preview")
        reach(app.buttons["Info about Saving a route"], in: app)
        reach(app.buttons["Discard import"], in: app)
        reach(name, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        app.typeText("Tokyo\n")
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        reach(save, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Connection saved locally. It is not connected or tested."].waitForExistence(timeout: 10))
        XCTAssertTrue(line("Tokyo · WireGuard", app).waitForExistence(timeout: 10))
        XCTAssertTrue(hasFocus(manual, app, timeout: 10))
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
        XCTAssertTrue(hasFocus(delete, app, timeout: 10))
        XCTAssertTrue(line("Tokyo · WireGuard", app).exists)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(question.waitForExistence(timeout: 10))
        reach(question.buttons["Delete"], in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Local connection deleted."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["No saved routes."].waitForExistence(timeout: 10))
        // The focus goes back to the page's first control.
        XCTAssertTrue(hasFocus(proton, app, timeout: 10))

        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(hasFocus(routes, app, timeout: 10))
    }
}
#endif
