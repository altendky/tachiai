import CoreImage
import XCTest

#if os(iOS)
/// Connecting an account, adding streams and watching them, with answers the
/// app makes itself (`-test-accounts`): nothing reaches a provider.
final class PhoneAccountUITests: XCTestCase {
    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) -> XCUIScreenshot {
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        return screenshot
    }

    /// Types into `field` once it has the keyboard's focus. CI's simulator once
    /// lost the tap on a field at rest, so a second one is tried, and named in the log.
    ///
    /// Typed keys reach the app apart from taps, and on a busy simulator the
    /// next tap can overtake the last of them (#1928), so this waits until the
    /// field holds all of the text. Text that the keyboard's Return ends needs
    /// no wait: Return comes after the keys it follows.
    @MainActor
    private func enter(_ text: String, into field: XCUIElement, _ app: XCUIApplication) {
        field.tap()
        let focused = app.textFields.matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
        if !focused.waitForExistence(timeout: 5) {
            XCTContext.runActivity(named: "The first tap gave no focus") { _ in field.tap() }
        }
        field.typeText(text)
        if !text.hasSuffix("\n") {
            let typed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", text), object: field)
            XCTAssertEqual(XCTWaiter().wait(for: [typed], timeout: 10), .completed)
        }
    }

    /// Taps `button` until `shown` appears. A busy CI simulator may lose a tap
    /// made just after a page closed (#1967), so a second one is tried, and
    /// named in the log.
    @MainActor
    private func reach(
        _ shown: XCUIElement, by button: XCUIElement, file: StaticString = #filePath, line: UInt = #line
    ) {
        button.tap()
        if !shown.waitForExistence(timeout: 15), button.exists, button.isHittable {
            XCTContext.runActivity(named: "The first tap opened nothing") { _ in button.tap() }
        }
        XCTAssertTrue(shown.waitForExistence(timeout: 30), file: file, line: line)
    }

    @MainActor
    private func add(_ link: String, _ app: XCUIApplication) {
        let open = app.buttons["Add link"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        XCTAssertTrue(open.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        // Below the provider's settings.
        reveal(open, app)
        open.tap()
        let field = app.textFields["Provider URL or channel"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        enter(link, into: field, app)
        let add = app.navigationBars.buttons["Add"]
        add.tap()
        // A freshly booted CI simulator can take well over 10 seconds here.
        XCTAssertTrue(app.buttons["Edit link"].waitForExistence(timeout: 30))
        _ = capture(app, "Add by link")
        add.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 30))
    }

    /// Scrolls the page until `element` can be tapped.
    @MainActor
    private func reveal(_ element: XCUIElement, _ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<12 where !(element.exists && element.isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(element.isHittable, file: file, line: line)
    }

    /// Waits for `element`, which is made only once the page is scrolled to it.
    @MainActor
    private func find(_ element: XCUIElement, _ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        _ = element.waitForExistence(timeout: 5)
        reveal(element, app, file: file, line: line)
    }

    /// `element` comes to rest where it was.
    @MainActor
    private func stays(
        _ element: XCUIElement, at place: CGFloat, _ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line
    ) {
        for _ in 0..<10 where abs(element.frame.minY - place) > 2 { usleep(200_000) }
        XCTAssertEqual(element.frame.minY, place, accuracy: 2, file: file, line: line)
    }

    /// Follows a channel to its videos and back, searches, and adds a video.
    @MainActor
    private func findStreams(_ app: XCUIApplication) {
        let following = app.buttons["Following"]
        reveal(following, app)
        following.tap()
        XCTAssertTrue(following.wait(for: \.isSelected, toEqual: true, timeout: 10))
        let channel = app.buttons["Browse MidnightSumo"]
        find(channel, app)
        XCTAssertTrue(channel.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        // Added by its link before.
        XCTAssertEqual(app.buttons["Add MidnightSumo"].value as? String, "Already added")
        _ = capture(app, "Find streams, Following")
        // Well inside the screen, so that it stays there on the way back,
        // when the video added below moves it down.
        for _ in 0..<4 where channel.frame.midY > app.frame.height * 0.6 {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
                .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)))
        }
        XCTAssertTrue(channel.isHittable)

        channel.tap()
        XCTAssertTrue(app.staticTexts["Videos from MidnightSumo"].waitForExistence(timeout: 10))
        let video = app.buttons["Add Sumo day 1"]
        XCTAssertTrue(video.waitForExistence(timeout: 10))
        _ = capture(app, "Find streams, a channel's videos")
        // Adding one makes the page above longer, and the rows stay in place.
        let next = app.buttons["Add Sumo day 2"]
        let before = next.frame.minY
        video.tap()
        let added = app.buttons.matching(NSPredicate(format: "label == 'Add Sumo day 1' AND value == 'Already added'")).firstMatch
        XCTAssertTrue(added.waitForExistence(timeout: 10))
        stays(next, at: before, app)
        // The second page is read on the way to the end.
        reveal(app.buttons["Add Sumo day 25"], app)
        XCTAssertTrue(app.staticTexts["No more items."].waitForExistence(timeout: 5))
        _ = capture(app, "Find streams, the end")
        let back = app.buttons["Back to Following"]
        for _ in 0..<12 where !(back.exists && back.isHittable) { app.swipeDown() }
        back.tap()
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        XCTAssertTrue(channel.isHittable)
        _ = capture(app, "Find streams, back")

        // Back returns to the same place further down, too.
        let last = app.buttons["Browse Test channel 9"]
        reveal(last, app)
        let place = last.frame.minY
        last.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Add Sumo day 3"].waitForExistence(timeout: 10))
        // The bar's Back and the edge swipe return to the list, too.
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(last.waitForExistence(timeout: 10))
        stays(last, at: place, app)
        _ = capture(app, "Find streams, back further down")
        last.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Add Sumo day 3"].waitForExistence(timeout: 10))
        // A busy CI simulator sometimes drops the swipe, so it is tried again
        // while the channel's page is still showing.
        for attempt in 0..<3 where attempt == 0 || (back.exists && !last.waitForExistence(timeout: 5)) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        }
        XCTAssertTrue(last.waitForExistence(timeout: 10))
        stays(last, at: place, app)
        XCTAssertFalse(back.exists)

        let search = app.textFields["Search streams"]
        for _ in 0..<8 where !(search.exists && search.isHittable) { app.swipeDown() }
        enter("test\n", into: search, app)
        find(app.staticTexts["Search results"], app)
        find(app.buttons["Browse Test channel"], app)
        _ = capture(app, "Find streams, search")
    }

    /// Drags a stream by its handle above the one before it, and moves it back
    /// with a tap.
    @MainActor
    private func reorder(_ title: String, before other: String, _ app: XCUIApplication) {
        let first = app.buttons["Reorder \(other)"]
        let second = app.buttons["Reorder \(title)"]
        for _ in 0..<8 where !(first.exists && first.isHittable) { app.swipeDown() }
        XCTAssertTrue(second.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertLessThan(first.frame.minY, second.frame.minY)
        second.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(
            forDuration: 1, thenDragTo: first.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)), withVelocity: .slow,
            thenHoldForDuration: 0.5)
        for _ in 0..<25 where second.frame.minY > first.frame.minY { usleep(200_000) }
        _ = capture(app, "\(title), dragged")
        XCTAssertLessThan(second.frame.minY, first.frame.minY)
        XCTAssertTrue(second.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        second.tap()
        let later = app.buttons["Move \(title) later"]
        XCTAssertTrue(later.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Move \(title) earlier"].isEnabled)
        later.tap()
        XCTAssertTrue(later.waitForNonExistence(timeout: 5))
        for _ in 0..<25 where first.frame.minY > second.frame.minY { usleep(200_000) }
        XCTAssertLessThan(first.frame.minY, second.frame.minY)
    }

    /// ABEMA's sign-in page opens over the app with the instance's own website
    /// data and, from iOS 18.4, the app's extension, and Return to Tachiai
    /// closes it (#1777). In UI tests it opens on a blank page, which its
    /// rules refuse: nothing reaches ABEMA.
    @MainActor
    func testOpeningAndReturningFromAbemaSignIn() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-accounts", "/dev/null"]
        app.launch()
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.waitForExistence(timeout: 30))
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        providers.tap()
        let abema = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ABEMA'")).firstMatch
        XCTAssertTrue(abema.waitForExistence(timeout: 10))
        abema.tap()
        let connect = app.buttons["Connect by email"]
        XCTAssertTrue(connect.waitForExistence(timeout: 30))
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reveal(connect, app)
        let back = app.buttons["Return to Tachiai"]
        reach(back, by: connect)
        XCTAssertTrue(app.staticTexts["ABEMA sign-in"].exists)
        _ = capture(app, "ABEMA, sign-in")
        back.tap()
        XCTAssertTrue(back.waitForNonExistence(timeout: 10))
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 30))
    }

    /// The sign-in header's Translate checkbox (#1936) is off the first time,
    /// draws translations over the page while checked, and is remembered.
    /// The page is blank here and a stand-in reads one line on it: no model
    /// is fetched and nothing reaches ABEMA.
    @MainActor
    func testTranslatingTheAbemaSignInPage() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-accounts", "/dev/null"]
        app.launch()
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.waitForExistence(timeout: 30))
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        providers.tap()
        let abema = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ABEMA'")).firstMatch
        XCTAssertTrue(abema.waitForExistence(timeout: 10))
        abema.tap()
        let connect = app.buttons["Connect by email"]
        XCTAssertTrue(connect.waitForExistence(timeout: 30))
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reveal(connect, app)
        let back = app.buttons["Return to Tachiai"]
        reach(back, by: connect)
        // A checkbox reads to accessibility as a switch.
        let translate = app.switches["Translate"]
        XCTAssertTrue(translate.waitForExistence(timeout: 10))
        XCTAssertEqual(translate.value as? String, "0")
        translate.tap()
        for _ in 0..<25 where translate.value as? String != "1" { usleep(200_000) }
        XCTAssertEqual(translate.value as? String, "1")
        // The chips are drawn once the page settles; they are hidden from
        // accessibility, so the picture shows them.
        sleep(3)
        _ = capture(app, "ABEMA, sign-in translated")
        back.tap()
        XCTAssertTrue(back.waitForNonExistence(timeout: 10))

        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(back, by: connect)
        XCTAssertTrue(translate.waitForExistence(timeout: 10))
        for _ in 0..<25 where translate.value as? String != "1" { usleep(200_000) }
        XCTAssertEqual(translate.value as? String, "1")
        translate.tap()
        for _ in 0..<25 where translate.value as? String != "0" { usleep(200_000) }
        XCTAssertEqual(translate.value as? String, "0")
        back.tap()
        XCTAssertTrue(back.waitForNonExistence(timeout: 10))
    }

    /// ABEMA's lists, and the preparation of an episode, come through real web
    /// views, whose code and answers the app makes itself.
    @MainActor
    func testFindingAndPreparingAbemaEpisodes() {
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
        add("https://abema.tv/channels/test-sumo", app)
        find(app.buttons["Browse Test news"], app)
        _ = capture(app, "ABEMA, channels")

        let search = app.textFields["Search streams"]
        reveal(search, app)
        enter("sumo\n", into: search, app)
        find(app.staticTexts["Search results"], app)
        let series = app.buttons["Browse Test series"]
        find(series, app)
        _ = capture(app, "ABEMA, search")
        let addSeries = app.buttons["Add Test series"]
        XCTAssertTrue(addSeries.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        addSeries.tap()
        let addedSeries = app.buttons.matching(
            NSPredicate(format: "label == 'Add Test series' AND value == 'Already added'")).firstMatch
        XCTAssertTrue(addedSeries.waitForExistence(timeout: 10))
        find(series, app)
        series.tap()
        XCTAssertTrue(app.buttons["Add Bouts 1"].waitForExistence(timeout: 30))
        let highlights = app.buttons["Highlights"]
        XCTAssertTrue(app.buttons["Bouts"].isSelected)
        _ = capture(app, "ABEMA, a series' episodes")
        highlights.tap()
        let episode = app.buttons["Add Highlights 1"]
        XCTAssertTrue(episode.waitForExistence(timeout: 30))
        XCTAssertTrue(highlights.isSelected)
        episode.tap()
        let added = app.buttons.matching(
            NSPredicate(format: "label == 'Add Highlights 1' AND value == 'Already added'")).firstMatch
        XCTAssertTrue(added.waitForExistence(timeout: 10))
        _ = capture(app, "ABEMA, another group")
        reorder("Highlights 1", before: "Test sumo", app)

        // Its picture comes only once its page has chosen the stream.
        let chosen = app.descendants(matching: .any)["Assign Highlights 1 to feed A"]
        for _ in 0..<5 where !chosen.exists {
            app.navigationBars.buttons.firstMatch.tap()
            _ = chosen.waitForExistence(timeout: 3)
        }
        reveal(chosen, app)
        chosen.tap()
        XCTAssertTrue(app.buttons["Watch"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        pickASeriesEpisode(app)
        app.buttons["Watch"].tap()
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 60))
        _ = capture(app, "ABEMA, watching")
    }

    /// Chooses an episode for the configured series in feed A's other choice's
    /// place.
    @MainActor
    private func pickASeriesEpisode(_ app: XCUIApplication) {
        let episodes = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Episodes'")).firstMatch
        reveal(episodes, app)
        episodes.tap()
        let highlights = app.buttons["Highlights"]
        XCTAssertTrue(highlights.waitForExistence(timeout: 30))
        highlights.tap()
        let episode = app.descendants(matching: .any)["Assign Highlights 2 to feed A"]
        XCTAssertTrue(episode.waitForExistence(timeout: 30))
        find(episode, app)
        episode.tap()
        _ = capture(app, "A series' episodes on the streams screen")
        app.buttons["‹ Back"].tap()
        find(app.staticTexts["A: Highlights 2"], app)
        _ = capture(app, "A series' chosen episode")
        XCTAssertTrue(app.buttons["Watch"].isEnabled)
    }

    /// Names the provider, adds another, moves it up and deletes it.
    @MainActor
    private func manageProviders(_ app: XCUIApplication) {
        let edit = app.buttons["Edit provider name"]
        XCTAssertTrue(edit.waitForExistence(timeout: 10))
        edit.tap()
        let name = app.textFields.matching(NSPredicate(format: "label == 'Name' OR placeholderValue == 'Twitch'")).firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        enter("Sumo", into: name, app)
        XCTAssertTrue(app.staticTexts["Changes save automatically."].waitForExistence(timeout: 10))
        _ = capture(app, "Provider name")
        app.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(name.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.navigationBars.staticTexts["Sumo"].waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()

        let other = app.buttons["Provider actions: Sumo"]
        XCTAssertTrue(other.waitForExistence(timeout: 10))
        let add = app.buttons["Add Twitch instance"]
        XCTAssertTrue(add.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        add.tap()
        let actions = app.buttons["Provider actions: Twitch 2"]
        XCTAssertTrue(actions.waitForExistence(timeout: 10))
        // Tapping the handle at the row's start opens the moves.
        let handle = app.buttons["Reorder provider: Twitch 2"]
        XCTAssertLessThan(handle.frame.maxX, actions.frame.minX)
        XCTAssertTrue(handle.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        handle.tap()
        let earlier = app.buttons["Move earlier"]
        XCTAssertTrue(earlier.waitForExistence(timeout: 5))
        XCTAssertTrue(earlier.isEnabled)
        XCTAssertFalse(app.buttons["Move later"].isEnabled)
        _ = capture(app, "Providers, moving")
        earlier.tap()
        XCTAssertTrue(earlier.waitForNonExistence(timeout: 5))
        for _ in 0..<25 where actions.frame.minY > other.frame.minY { usleep(200_000) }
        XCTAssertLessThan(actions.frame.minY, other.frame.minY)
        _ = capture(app, "Providers, two accounts")
        // Dragging it past the other row's middle changes their places.
        XCTAssertTrue(handle.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        let target = app.buttons["Reorder provider: Sumo"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1))
        handle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(
            forDuration: 1, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 0.5)
        XCTAssertFalse(app.buttons["Move earlier"].exists)
        for _ in 0..<25 where actions.frame.minY < other.frame.minY { usleep(200_000) }
        _ = capture(app, "Providers, dragged")
        XCTAssertGreaterThan(actions.frame.minY, other.frame.minY)
        actions.tap()
        XCTAssertTrue(app.buttons["Delete…"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Move earlier"].exists)
        app.buttons["Delete…"].tap()
        XCTAssertTrue(app.alerts["Delete Twitch 2?"].waitForExistence(timeout: 10))
        _ = capture(app, "Provider, deleting")
        app.alerts.buttons["Delete"].tap()
        XCTAssertTrue(actions.waitForNonExistence(timeout: 10))
    }

    @MainActor
    func testConnectingAddingAndWatching() throws {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-accounts", replay.path]
        app.launch()
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.waitForExistence(timeout: 30))
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        providers.tap()

        let twitch = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Twitch'")).firstMatch
        XCTAssertTrue(twitch.waitForExistence(timeout: 10))
        _ = capture(app, "Providers")
        twitch.tap()

        // The code, the link's button and a QR code that holds the link.
        let connect = app.buttons["Connect Twitch"]
        XCTAssertTrue(connect.waitForExistence(timeout: 10))
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        _ = capture(app, "Twitch, not connected")
        reach(app.buttons["Open Twitch activation"], by: connect)
        let code = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'ABCDWXYZ'")).firstMatch
        XCTAssertTrue(code.exists)
        let detector = try XCTUnwrap(CIDetector(ofType: CIDetectorTypeQRCode, context: nil))
        // The code may be drawn a moment after the button, later still on a busy
        // CI simulator, so the screen is read for up to about 10 seconds.
        var links: [String?] = []
        var shot = app.screenshot()
        for attempt in 0..<20 where links.isEmpty {
            if attempt > 0 {
                usleep(500_000)
                shot = app.screenshot()
            }
            let image = try XCTUnwrap(CIImage(image: shot.image))
            links = detector.features(in: image).map { ($0 as? CIQRCodeFeature)?.messageString }
        }
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = "Twitch, connecting"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertEqual(links, ["https://www.twitch.tv/activate?public=true&device-code=ABCDWXYZ"])

        // The first sign-in is never approved, so the code stayed to be read.
        // Cancel ends it; the next is approved at its second poll, about ten
        // seconds later.
        let cancel = app.buttons["Cancel"]
        for _ in 0..<4 where !(cancel.exists && cancel.isHittable) { app.swipeDown() }
        cancel.tap()
        XCTAssertTrue(code.waitForNonExistence(timeout: 10))
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(app.buttons["Reconnect Twitch"], by: connect)
        XCTAssertFalse(app.buttons["Open Twitch activation"].exists)
        add("https://www.twitch.tv/midnightsumo", app)
        XCTAssertTrue(app.buttons["Browse videos for MidnightSumo"].waitForExistence(timeout: 10))
        _ = capture(app, "Twitch, connected")
        findStreams(app)
        reorder("Sumo day 1", before: "MidnightSumo", app)

        // Back leaves the page from a search, as on Android: to the providers,
        // and then to the streams screen, which chooses and plays it.
        manageProviders(app)
        app.navigationBars.buttons.firstMatch.tap()
        let a = app.descendants(matching: .any)["Assign MidnightSumo using Sumo · Twitch to feed A"]
        XCTAssertTrue(a.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Watch"].isEnabled)
        a.tap()
        let b = app.descendants(matching: .any)["Assign Sumo day 1 using Sumo · Twitch to feed B"]
        reveal(b, app)
        b.tap()
        XCTAssertTrue(app.buttons["Watch"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["Sumo · Twitch: a stream is selected for feed A"].exists)
        _ = capture(app, "Streams, chosen")
        app.buttons["Watch"].tap()
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 30))
        _ = capture(app, "Watching")
    }
}
#endif
