import XCTest

#if os(tvOS)
/// The Providers page, a provider's page with its Manage streams and Find
/// streams, and the open-source licences on Apple TV, driven with the Siri
/// Remote, with answers the app makes itself (`-test-accounts`): every
/// control can be reached and used with the remote, as on Android TV
/// (#2039).
final class TVProvidersUITests: XCTestCase {
    private static let licenses = "Open-source licenses"

    /// The element that has the remote's focus: the smallest that reports
    /// it, since the views around it may report it too.
    @MainActor
    private func focused(_ app: XCUIApplication) -> XCUIElement? {
        app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).allElementsBoundByIndex
            .min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    }

    /// `element` has the focus. tvOS reports a menu's or a switch's focus on
    /// a view inside it, with the same frame.
    @MainActor
    private func hasFocus(_ element: XCUIElement, _ app: XCUIApplication, timeout: TimeInterval = 1) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if element.hasFocus { return true }
            if let shown = focused(app), shown.frame == element.frame { return true }
            usleep(100_000)
        } while Date() < end
        return false
    }

    /// Moves the focus to `element` with the remote's arrows, each press
    /// toward it from what has the focus: up or down first, and sideways when
    /// that moved nothing, as from a button at the row's far end.
    @MainActor
    private func reach(
        _ element: XCUIElement, in app: XCUIApplication, presses: Int = 30, file: StaticString = #filePath, line: UInt = #line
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

    /// A switch, or the button tvOS may show it as.
    @MainActor
    private func toggle(_ label: String, _ app: XCUIApplication) -> XCUIElement {
        let control = app.switches[label].firstMatch
        return control.exists ? control : app.buttons[label].firstMatch
    }

    /// Opens the Providers page from the streams screen.
    @MainActor
    private func openProviders(_ app: XCUIApplication) {
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.waitForExistence(timeout: 30))
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(providers, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.buttons["Provider actions: Twitch"].waitForExistence(timeout: 10))
    }

    /// The handles' labels, top to bottom.
    @MainActor
    private func order(_ app: XCUIApplication, _ prefix: String) -> [String] {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).allElementsBoundByIndex
            .sorted { $0.frame.minY < $1.frame.minY }.map(\.label)
    }

    /// Moves the row whose handle is `handle` one place with its menu, whose
    /// first item that can be chosen, `choice`, has the focus.
    @MainActor
    private func move(_ handle: XCUIElement, _ choice: String, _ app: XCUIApplication) {
        reach(handle, in: app)
        XCUIRemote.shared.press(.select)
        let item = app.descendants(matching: .any)[choice].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 5))
        capture(app, "Menu, \(choice)")
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(item.waitForNonExistence(timeout: 5))
    }

    /// The page opens on its first control, its heading's ⓘ, with no
    /// on-screen Back (UX-054). The providers move earlier and later with
    /// their handle's menu, each row's ⋯ offers Delete…, the buttons below
    /// the rows are reached, and Menu returns with Providers focused.
    @MainActor
    func testTheProvidersPageWithTheRemote() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", "/dev/null"]
        app.launch()
        openProviders(app)
        capture(app, "Providers")
        XCTAssertTrue(hasFocus(app.buttons["Info about Providers"], app, timeout: 5))
        XCTAssertFalse(app.buttons["Back"].exists)

        let handles = "Reorder provider: "
        let before = order(app, handles)
        XCTAssertEqual(before.count, 2)
        guard before.count == 2 else { return }
        let second = app.buttons[before[1]]
        XCTAssertTrue(second.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        move(second, "Move earlier", app)
        for _ in 0..<25 where order(app, handles) == before { usleep(200_000) }
        XCTAssertEqual(order(app, handles), Array(before.reversed()))
        capture(app, "Providers, moved")
        // The moved row's handle keeps the focus, and moves it back.
        XCTAssertTrue(hasFocus(second, app, timeout: 5))
        move(second, "Move later", app)
        for _ in 0..<25 where order(app, handles) != before { usleep(200_000) }
        XCTAssertEqual(order(app, handles), before)

        let actions = app.buttons["Provider actions: Twitch"]
        reach(actions, in: app)
        XCUIRemote.shared.press(.select)
        let delete = app.descendants(matching: .any)["Delete…"].firstMatch
        XCTAssertTrue(delete.waitForExistence(timeout: 5))
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(delete.waitForNonExistence(timeout: 5))

        reach(app.buttons["Routes · import / setup"], in: app)
        capture(app, "Providers, last button")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(hasFocus(app.buttons["Providers"], app, timeout: 10))
    }

    /// The Twitch provider's page opens on its first control, its name's
    /// button, and every control is reached with the remote, top to bottom:
    /// its routes, Provider text, Source language, the account, the
    /// configured streams, which move with their handle's menu, and Find
    /// streams' tabs and search, which the focus passes without opening the
    /// keyboard. Apple TV has no Text in video yet (UX-055). The heading
    /// scrolls away with the page, and the notice bar leaves the focused
    /// search field in view. Menu returns to the row that opened the page.
    @MainActor
    func testAProviderPageWithTheRemote() {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", replay.path, "-test-streams", "YES"]
        app.launch()
        openProviders(app)
        let twitch = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Twitch'")).firstMatch
        reach(twitch, in: app)
        XCUIRemote.shared.press(.select)
        let first = app.buttons["Reorder Sumo day 1"]
        XCTAssertTrue(first.waitForExistence(timeout: 30))
        capture(app, "Twitch")
        XCTAssertTrue(hasFocus(app.buttons["Edit provider name"], app, timeout: 5))
        XCTAssertFalse(app.staticTexts["Text in video"].exists)
        XCTAssertFalse(toggle("Translate text in video", app).exists)

        let controls: [XCUIElement] = [
            app.buttons["Edit provider name"],
            app.buttons["Info about Connection"],
            app.buttons["Remove route: System network"],
            app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Add'")).matching(NSPredicate(format: "label CONTAINS 'route'"))
                .firstMatch,
            app.buttons["Info about Provider text"],
            toggle("Translate provider text", app),
            app.buttons["source-language"].firstMatch,
            app.buttons["Connect Twitch"],
            app.buttons["Add link"],
            app.buttons["Info about Configured streams"],
            first,
            app.buttons["Refresh metadata for Sumo day 1"],
            app.buttons["Remove Sumo day 1"],
            app.buttons["Info about Find streams"],
        ]
        // With one route, its handle cannot be chosen, as on Android TV.
        XCTAssertFalse(app.buttons["Reorder route: System network"].isEnabled)
        for control in controls {
            XCTAssertTrue(control.waitForExistence(timeout: 10), "\(control)")
            // Refresh needs the account, which the test has not connected.
            if control.isEnabled { reach(control, in: app) }
        }
        capture(app, "Twitch, configured streams")
        // The heading has scrolled away, rather than staying over the page.
        let titles = app.staticTexts.matching(NSPredicate(format: "label == 'Twitch'")).allElementsBoundByIndex
        XCTAssertFalse(titles.contains { $0.isHittable && $0.frame.maxY > 0 })

        let streams = "Reorder Sumo day "
        let before = order(app, streams)
        XCTAssertEqual(before, ["Reorder Sumo day 1", "Reorder Sumo day 2"])
        let second = app.buttons["Reorder Sumo day 2"]
        move(second, "Move Sumo day 2 earlier", app)
        for _ in 0..<25 where order(app, streams) == before { usleep(200_000) }
        XCTAssertEqual(order(app, streams), Array(before.reversed()))
        move(second, "Move Sumo day 2 later", app)
        for _ in 0..<25 where order(app, streams) != before { usleep(200_000) }
        XCTAssertEqual(order(app, streams), before)

        // The tabs are one row: Down from the heading reaches it, and Down
        // from it reaches the search field, without opening the keyboard.
        let following = app.buttons["Following"]
        XCTAssertTrue(following.waitForExistence(timeout: 10))
        reach(following, in: app)
        capture(app, "Twitch, Find streams")
        // Left and Right move along the row.
        let history = app.buttons["History"]
        XCUIRemote.shared.press(.right)
        XCTAssertTrue(hasFocus(history, app, timeout: 5))
        XCUIRemote.shared.press(.left)
        XCTAssertTrue(hasFocus(following, app, timeout: 5))
        let search = app.textFields["Search streams"]
        if search.exists {
            XCUIRemote.shared.press(.down)
            XCTAssertTrue(hasFocus(search, app, timeout: 5))
            XCTAssertFalse(app.keyboards.firstMatch.exists)
            capture(app, "Twitch, search")
            let notice = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Catalog account access is required'"))
                .firstMatch
            if notice.exists { XCTAssertLessThanOrEqual(search.frame.maxY, notice.frame.minY) }
        }

        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(hasFocus(twitch, app, timeout: 10))
    }

    /// The licences open from ⋯ with the first entry focused, Down moves
    /// through the entries, and a notice's text takes the focus and scrolls
    /// with Down and Up, as on Android TV. Menu returns to the entry.
    @MainActor
    func testTheLicencesWithTheRemote() {
        let app = XCUIApplication()
        app.launch()
        let routes = app.buttons["Routes"]
        XCTAssertTrue(routes.wait(for: \.hasFocus, toEqual: true, timeout: 30))
        XCUIRemote.shared.press(.up)
        XCUIRemote.shared.press(.select)
        // ⋯'s only item.
        XCTAssertTrue(app.descendants(matching: .any)[Self.licenses].firstMatch.waitForExistence(timeout: 5))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["Third-party notices"].waitForExistence(timeout: 10))

        // Tachiai's MIT licence first, then its Apache licence, which is long.
        XCTAssertTrue(hasFocus(app.buttons["LICENSE-MIT"], app, timeout: 10))
        capture(app, "Licenses")
        XCUIRemote.shared.press(.down)
        let chosen = "LICENSE-APACHE"
        XCTAssertTrue(hasFocus(app.buttons[chosen], app, timeout: 5))

        XCUIRemote.shared.press(.select)
        let text = app.textViews.firstMatch
        XCTAssertTrue(text.waitForExistence(timeout: 10))
        XCTAssertTrue(hasFocus(text, app, timeout: 5))
        sleep(1)
        let top = app.screenshot()
        capture(app, "Notice")
        XCUIRemote.shared.press(.down)
        sleep(1)
        let scrolled = app.screenshot()
        capture(app, "Notice, Down")
        XCTAssertNotEqual(top.pngRepresentation, scrolled.pngRepresentation)
        XCTAssertTrue(hasFocus(text, app))
        XCUIRemote.shared.press(.up)
        sleep(1)
        capture(app, "Notice, Up")
        XCTAssertNotEqual(app.screenshot().pngRepresentation, scrolled.pngRepresentation)

        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(hasFocus(app.buttons[chosen], app, timeout: 10))
        // Down goes on through the entries, and the page follows the focus.
        for _ in 0..<6 { XCUIRemote.shared.press(.down) }
        let later = focused(app)
        XCTAssertNotEqual(later?.label, chosen)
        XCTAssertTrue(later?.isHittable ?? false)
        capture(app, "Licenses, further down")
    }
}
#endif
