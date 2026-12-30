import XCTest

#if os(tvOS)
/// The Apple TV app, driven with the Siri Remote.
final class TachiaiUITests: XCTestCase {
    private static let picker = "Choose at least one configured stream before opening the viewer."

    /// Moves the focus to `element` with the remote's arrows, each press
    /// toward it from what has the focus.
    @MainActor
    private func reach(_ element: XCUIElement, in app: XCUIApplication, presses: Int = 15) -> Bool {
        for _ in 0..<presses {
            if element.wait(for: \.hasFocus, toEqual: true, timeout: 1) { return true }
            // The smallest: what holds the focused control may say it has it too.
            let focused = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true"))
                .allElementsBoundByIndex.min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
            guard let focused else { return false }
            let (from, to) = (focused.frame, element.frame)
            let (dx, dy) = (to.midX - from.midX, to.midY - from.midY)
            XCUIRemote.shared.press(abs(dy) > from.height / 2 ? (dy > 0 ? .down : .up) : (dx > 0 ? .right : .left))
        }
        return element.wait(for: \.hasFocus, toEqual: true, timeout: 1)
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Focus starts on Routes, as on Android TV, and returns to what opened a
    /// page when Back closes it.
    @MainActor
    func testLaunchShowsTheStreamsScreen() {
        let app = XCUIApplication()
        app.launch()
        // Shown once the saved setup was read; a fresh install has none.
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts["Tachiai"].exists)
        for feed in ["A", "B"] {
            XCTAssertTrue(app.descendants(matching: .any)["Twitch: no stream selected for feed \(feed)"].exists)
        }
        XCTAssertFalse(app.buttons["Watch"].isEnabled)
        let routes = app.buttons["Routes"]
        XCTAssertTrue(routes.wait(for: \.hasFocus, toEqual: true, timeout: 10))
        capture(app, "Streams")

        // Up reaches ⋯, whose menu has no Screen sharing, as on Android TV.
        // tvOS reports the focus on a control inside the one named More
        // options, so the menu's opening shows that ⋯ had it.
        XCTAssertTrue(app.descendants(matching: .any)["More options"].firstMatch.exists)
        XCUIRemote.shared.press(.up)
        XCUIRemote.shared.press(.select)
        let licenses = app.descendants(matching: .any)["Open-source licenses"].firstMatch
        XCTAssertTrue(licenses.waitForExistence(timeout: 5))
        XCTAssertFalse(app.descendants(matching: .any)["Screen sharing"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["Developer tools"].exists)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(licenses.waitForNonExistence(timeout: 5))

        // Back from a page, focus is where it was.
        XCTAssertTrue(reach(routes, in: app))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts["No saved routes."].waitForExistence(timeout: 10))
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 10))
        XCTAssertTrue(routes.wait(for: \.hasFocus, toEqual: true, timeout: 5))

        XCUIRemote.shared.press(.right)
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.wait(for: \.hasFocus, toEqual: true, timeout: 5))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.buttons["Provider actions: Twitch"].waitForExistence(timeout: 10))
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 10))
        XCTAssertTrue(providers.wait(for: \.hasFocus, toEqual: true, timeout: 5))
    }

    /// The Feed A/B buttons choose with Select and keep the focus, a series'
    /// episodes open with Back focused and close with Menu onto their
    /// Episodes button, and only Watch opens the viewer, as on Android TV.
    /// The streams are added at launch (`-test-streams`) to records that end
    /// with it (`-test-accounts`).
    @MainActor
    func testAssigningFeedsWithTheRemote() {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", replay.path, "-test-streams", "YES"]
        app.launch()
        let a = app.buttons["Assign Sumo day 1 to feed A"]
        let b = app.buttons["Assign Sumo day 1 to feed B"]
        XCTAssertTrue(a.waitForExistence(timeout: 30))
        let watch = app.buttons["Watch"]
        XCTAssertFalse(watch.isEnabled)
        XCTAssertTrue(app.buttons["Routes"].wait(for: \.hasFocus, toEqual: true, timeout: 10))

        XCTAssertTrue(reach(a, in: app))
        XCTAssertFalse(a.isSelected)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(a.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertTrue(a.hasFocus)
        XCUIRemote.shared.press(.right)
        XCTAssertTrue(b.wait(for: \.hasFocus, toEqual: true, timeout: 5))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(b.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertTrue(watch.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["Twitch: a stream is selected for feed A"].exists)
        capture(app, "Streams, chosen")

        let episodes = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Episodes'")).firstMatch
        XCTAssertTrue(reach(episodes, in: app))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.buttons["‹ Back"].wait(for: \.hasFocus, toEqual: true, timeout: 10))
        let episode = app.buttons["Assign Bouts 1 to feed A"]
        XCTAssertTrue(episode.waitForExistence(timeout: 30))
        XCTAssertTrue(reach(episode, in: app))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(episode.wait(for: \.isSelected, toEqual: true, timeout: 5))
        capture(app, "Episodes")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.staticTexts["A: Bouts 1"].waitForExistence(timeout: 10))
        XCTAssertTrue(episodes.wait(for: \.hasFocus, toEqual: true, timeout: 5))
        XCTAssertFalse(a.isSelected)
        XCTAssertTrue(b.isSelected)

        XCTAssertTrue(reach(watch, in: app))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(watch.waitForNonExistence(timeout: 30))
    }

    /// As after a viewer whose route's end was not confirmed (`-test-recovery`).
    /// Restart closes the app, as on iPhone (UX-037), so it is opened again.
    @MainActor
    func testARouteThatMayStillRunBlocksPlaybackUntilTheAppIsOpenedAgain() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-recovery", "YES"]
        app.launch()
        let dialog = app.alerts["Playback recovery required"]
        XCTAssertTrue(dialog.waitForExistence(timeout: 30))
        let closes = NSPredicate(format: "label CONTAINS %@", "Restart closes Tachiai; open it again to return to the main menu.")
        XCTAssertTrue(dialog.staticTexts.matching(closes).firstMatch.exists)
        capture(app, "Recovery, dialog")
        // Ignore has the focus first and comes before Restart, as on Android TV.
        let ignore = dialog.buttons["Ignore"].firstMatch
        XCTAssertTrue(ignore.wait(for: \.hasFocus, toEqual: true, timeout: 5))
        XCTAssertLessThan(ignore.frame.minX, dialog.buttons["Restart"].firstMatch.frame.minX)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(dialog.waitForNonExistence(timeout: 5))

        let blocked = app.staticTexts["Playback blocked. Recovery category: ROUTE_CLEANUP_UNCONFIRMED."]
        XCTAssertTrue(blocked.exists)
        XCTAssertFalse(app.buttons["Watch"].isEnabled)
        XCTAssertTrue(reach(app.buttons["Recovery options"], in: app))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(dialog.waitForExistence(timeout: 5))
        XCTAssertTrue(ignore.wait(for: \.hasFocus, toEqual: true, timeout: 5))
        XCTAssertTrue(reach(dialog.buttons["Restart"].firstMatch, in: app))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 30))

        app.launchArguments = []
        app.launch()
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 30))
        XCTAssertFalse(blocked.exists)
        XCTAssertFalse(app.alerts.firstMatch.exists)
    }
}
#endif
