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

    /// Keeps a screenshot of the screen, which is also right in landscape where
    /// the app's own is cut off, with the results and returns its mean brightness,
    /// from 0 to 255.
    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) throws -> UInt8 {
        let screenshot = XCUIScreen.main.screenshot()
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

    /// The darkest and brightest of the screen's pixels above `top`, in
    /// points, from 0 to 255: the status bar's, above the app's safe area.
    @MainActor
    private func statusBar(_ screenshot: XCUIScreenshot, above top: CGFloat) throws -> ClosedRange<UInt8> {
        let image = try XCTUnwrap(screenshot.image.cgImage)
        let scale = CGFloat(image.width) / screenshot.image.size.width
        let strip = try XCTUnwrap(image.cropping(to: CGRect(
            x: 0, y: 0, width: CGFloat(image.width), height: (top * scale).rounded(.down))))
        let context = try XCTUnwrap(CGContext(data: nil, width: strip.width, height: strip.height, bitsPerComponent: 8,
            bytesPerRow: strip.width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
        context.draw(strip, in: CGRect(x: 0, y: 0, width: strip.width, height: strip.height))
        let pixels = UnsafeBufferPointer(
            start: try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self), count: strip.width * strip.height)
        return try XCTUnwrap(pixels.min())...(try XCTUnwrap(pixels.max()))
    }

    /// Where the app's highest button or text starts, in points: below the
    /// status bar.
    @MainActor
    private func contentTop(_ app: XCUIApplication) throws -> CGFloat {
        func tops(_ element: any XCUIElementSnapshot) -> [CGFloat] {
            let own = [XCUIElement.ElementType.button, .staticText, .slider].contains(element.elementType) && !element.frame.isEmpty
            return (own ? [element.frame.minY] : []) + element.children.flatMap(tops)
        }
        return try XCTUnwrap(tops(try app.snapshot()).min())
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
            for (action, enabled) in [("Routes", true), ("Providers", true), ("Watch", false)] {
                XCTAssertTrue(app.buttons[action].exists, action)
                XCTAssertEqual(app.buttons[action].isEnabled, enabled, action)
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
        // The item is listed before the opening menu takes taps (#1638).
        wait(for: [expectation(for: NSPredicate(format: "isHittable == true"), evaluatedWith: licenses)], timeout: 5)
        _ = try capture(app, "Menu")
        licenses.tap()

        // A tap the menu lost leaves it open with the item; it is tapped again then.
        let licensed = app.staticTexts["Tachiai is licensed under MIT OR Apache-2.0, at your option."]
        if !licensed.waitForExistence(timeout: 5), licenses.exists && licenses.isHittable { licenses.tap() }
        XCTAssertTrue(licensed.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["routebridge-licenses"].waitForExistence(timeout: 10))
        for notice in ["WIREGUARD-MIT.txt", "GVISOR-Apache-2.0.txt", "GO-BSD-3-Clause.txt", "BTREE-Apache-2.0.txt"] {
            XCTAssertTrue(app.buttons[notice].exists, notice)
        }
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

    /// As after a viewer whose route's end was not confirmed (`-test-recovery`).
    /// Restart ends the app, so it is opened again at the end.
    @MainActor
    func testARouteThatMayStillRunBlocksPlaybackUntilTheAppIsOpenedAgain() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-recovery", "YES"]
        app.launch()
        let dialog = app.alerts["Playback recovery required"]
        XCTAssertTrue(dialog.waitForExistence(timeout: 30))
        let closes = NSPredicate(format: "label CONTAINS %@", "Restart closes Tachiai; open it again to return to the main menu.")
        XCTAssertTrue(dialog.staticTexts.matching(closes).firstMatch.exists)
        _ = try capture(app, "Recovery, dialog")
        dialog.buttons["Ignore"].tap()
        XCTAssertTrue(dialog.waitForNonExistence(timeout: 5))

        let blocked = app.staticTexts["Playback blocked. Recovery category: ROUTE_CLEANUP_UNCONFIRMED."]
        XCTAssertTrue(blocked.exists)
        XCTAssertFalse(app.buttons["Watch"].isEnabled)
        _ = try capture(app, "Recovery, streams")
        app.buttons["Recovery options"].tap()
        XCTAssertTrue(dialog.waitForExistence(timeout: 5))
        dialog.buttons["Restart"].tap()
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 30))

        let again = launch(dark: true)
        XCTAssertFalse(blocked.exists)
        XCTAssertFalse(again.alerts.firstMatch.exists)
    }

    /// Over the viewer's black the status bar's time and icons are light, as
    /// Android's are, even in light mode; back on the light streams screen
    /// they are dark again (#1956). Before, they were black on black. An iPhone shows the status bar in the
    /// portrait layout only.
    @MainActor
    func testTheStatusBarIsLightOverTheViewer() throws {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "light", "-test-viewer", replay.path]
        app.launch()
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 30))
        app.buttons["More"].tap()
        let portrait = app.buttons["Portrait / stacked layout"]
        XCTAssertTrue(portrait.waitForExistence(timeout: 5))
        portrait.tap()
        let window = app.windows.firstMatch
        for _ in 0..<50 where window.frame.width > window.frame.height { usleep(100_000) }
        let feed = app.buttons["A · Twitch · Test A feed; tap floating feed to swap, drag to move"]
        XCTAssertTrue(feed.waitForExistence(timeout: 5))
        let top = try contentTop(app)
        XCTAssertGreaterThan(top, 10)
        let viewer = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: viewer)
        attachment.name = "Viewer, light mode, status bar"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertGreaterThan(try statusBar(viewer, above: top).upperBound, 180, "No light status bar over the viewer")

        // Leaving the app stops playback and closes the viewer, whether or
        // not its controls show.
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state == .runningBackgroundSuspended)
        app.activate()
        XCTAssertTrue(app.staticTexts["Playback stopped while the app was in the background."].waitForExistence(timeout: 10))
        let below = try contentTop(app)
        XCTAssertGreaterThan(below, 10)
        let streams = XCUIScreen.main.screenshot()
        let again = XCTAttachment(screenshot: streams)
        again.name = "Streams, light mode, status bar"
        again.lifetime = .keepAlways
        add(again)
        XCTAssertLessThan(try statusBar(streams, above: below).lowerBound, 80, "No dark status bar over the streams screen")
    }

    /// Two copies of the test replay, opened without Watch, which stays
    /// disabled without a chosen stream.
    @MainActor
    func testTheViewerPlaysTwoFeeds() throws {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-appearance", "dark", "-test-viewer", replay.path]
        app.launch()

        // Both feeds play by themselves, in landscape. Pausing keeps the
        // controls shown.
        let pause = app.buttons["Pause"]
        XCTAssertTrue(pause.waitForExistence(timeout: 30))
        let window = app.windows.firstMatch
        /// An iPhone turns with the viewer's layout; an iPad window keeps its
        /// shape, and the layout changes inside it (UX-032).
        let turns = UIDevice.current.userInterfaceIdiom == .phone
        func turned(landscape: Bool) -> Bool {
            guard turns else { return true }
            for _ in 0..<50 where (window.frame.width > window.frame.height) != landscape { usleep(100_000) }
            return (window.frame.width > window.frame.height) == landscape
        }
        XCTAssertTrue(turned(landscape: true))
        func until(_ element: XCUIElement, hittable: Bool, timeout: TimeInterval) -> Bool {
            let expectation = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "isHittable == %@", NSNumber(value: hittable)), object: element)
            return XCTWaiter().wait(for: [expectation], timeout: timeout) == .completed
        }
        /// Where Pause shows, found while the controls are up.
        var pausePlace: CGRect?
        /// Pauses the playing feeds. Playing, the controls hide 4 s after the
        /// last press, still listed but not hittable, and a loaded runner can
        /// take longer than that to find Pause and tap it (#1934). Hidden, they
        /// stay so until the video is tapped, so once they are, a tap on the
        /// video shows them and Pause is tapped right away where it shows.
        func pausePlayback() {
            let play = app.buttons["Play"]
            let video = window.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
            for _ in 0..<6 where !play.exists {
                guard let place = pausePlace else {
                    if !pause.isHittable { video.tap() }
                    if until(pause, hittable: true, timeout: 5) {
                        // Null if they hid meanwhile.
                        let place = pause.frame
                        if !place.isEmpty { pausePlace = place }
                    }
                    continue
                }
                XCTAssertTrue(until(pause, hittable: false, timeout: 10))
                video.tap()
                // Past the 300 ms in which a second tap on the video skips.
                usleep(500_000)
                window.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: place.midX, dy: place.midY)).tap()
                _ = play.waitForExistence(timeout: 5)
            }
            XCTAssertTrue(play.exists)
        }
        pausePlayback()
        _ = try capture(app, "Viewer, landscape")

        // The bar follows the feed in front; the pair moves together.
        func bar(_ side: String) -> XCUIElement { app.sliders["Position in \(side) · Twitch · Test \(side)"] }
        /// Its position in seconds, from "0:12 of 1:00".
        func seconds(_ bar: XCUIElement) -> Int? {
            (bar.value as? String)?.split(separator: " ").first?.split(separator: ":").last.flatMap { Int($0) }
        }
        func at(_ range: ClosedRange<Int>, _ bar: XCUIElement) -> Bool {
            for _ in 0..<50 {
                if let now = seconds(bar), range.contains(now) { return true }
                usleep(100_000)
            }
            XCTFail("It is at \(bar.value ?? "nothing")")
            return false
        }
        XCTAssertFalse(app.buttons["Live"].exists)
        // Pausing waits for the controls to hide first, so it is not paused at
        // a set place.
        let paused = try XCTUnwrap(seconds(bar("A")))
        app.buttons["Forward 10 seconds"].tap()
        XCTAssertTrue(at(paused + 8...paused + 12, bar("A")))
        func drag(_ bar: XCUIElement, to place: CGFloat) throws {
            let track = bar.frame.width
            let thumb = 14 + (track - 28) * CGFloat(try XCTUnwrap(seconds(bar))) / 60
            bar.coordinate(withNormalizedOffset: CGVector(dx: thumb / track, dy: 0.5)).press(
                forDuration: 0.1, thenDragTo: bar.coordinate(withNormalizedOffset: CGVector(dx: place, dy: 0.5)))
        }
        try drag(bar("A"), to: 0.5)
        XCTAssertTrue(at(24...36, bar("A")))
        _ = try capture(app, "Viewer, scrubbed")
        // Let go, the bar follows the feed again, and can be taken again.
        let scrubbed = try XCTUnwrap(seconds(bar("A")))
        app.buttons["Play"].tap()
        XCTAssertTrue(at(scrubbed + 2...scrubbed + 10, bar("A")))
        pausePlayback()
        try drag(bar("A"), to: 0.25)
        XCTAssertTrue(at(9...21, bar("A")))
        app.buttons["More"].tap()
        let startOver = app.buttons["Start over"]
        XCTAssertTrue(startOver.waitForExistence(timeout: 5))
        startOver.tap()
        XCTAssertTrue(at(0...3, bar("A")))

        // Timing opens beside the video, and a step moves the feed.
        app.buttons["Timing"].tap()
        let step = app.buttons["Advance A · Twitch · Test A by 5 s relative to B · Twitch · Test B"]
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        step.tap()
        XCTAssertTrue(at(5...8, bar("A")))
        _ = try capture(app, "Viewer, timing")
        app.buttons["Back to playback controls"].tap()

        func feed(_ side: String) -> XCUIElement {
            app.buttons["\(side) · Twitch · Test \(side) feed; tap floating feed to swap, drag to move"]
        }
        XCTAssertGreaterThan(feed("A").frame.width, feed("B").frame.width)
        feed("B").tap()
        XCTAssertGreaterThan(feed("B").frame.width, feed("A").frame.width)
        XCTAssertTrue(bar("B").waitForExistence(timeout: 5))
        let placed = feed("A").frame
        feed("A").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(
            forDuration: 0.1, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.6)))
        XCTAssertLessThan(feed("A").frame.minX, placed.minX)

        app.buttons["Audio"].tap()
        XCTAssertTrue(app.staticTexts["Audio controls"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.sliders["Overall mix volume"].exists)
        app.buttons["Mute B · Twitch · Test B"].tap()
        XCTAssertTrue(app.buttons["Unmute B · Twitch · Test B"].waitForExistence(timeout: 5))
        _ = try capture(app, "Viewer, audio")
        app.buttons["Back to playback controls"].tap()

        // Status opens from the menu, with its Copy button.
        app.buttons["More"].tap()
        let status = app.buttons["Playback status"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        status.tap()
        XCTAssertTrue(app.buttons["Copy playback status"].waitForExistence(timeout: 5))
        _ = try capture(app, "Viewer, status")
        app.buttons["Back to playback controls"].tap()

        app.buttons["More"].tap()
        let quality = app.buttons["Quality"]
        XCTAssertTrue(quality.waitForExistence(timeout: 5))
        quality.tap()
        XCTAssertTrue(app.staticTexts["Quality controls"].waitForExistence(timeout: 5))
        _ = try capture(app, "Viewer, quality")
        app.buttons["Back to playback controls"].tap()

        app.buttons["More"].tap()
        let portrait = app.buttons["Portrait / stacked layout"]
        XCTAssertTrue(portrait.waitForExistence(timeout: 5))
        _ = try capture(app, "Viewer, menu")
        portrait.tap()
        XCTAssertTrue(turned(landscape: false))
        XCTAssertEqual(feed("A").frame.width, feed("B").frame.width, accuracy: 1)
        XCTAssertLessThan(feed("A").frame.minY, feed("B").frame.minY)
        _ = try capture(app, "Viewer, portrait")

        // Stopping asks first.
        app.buttons["Stop playback"].tap()
        let keep = app.alerts.buttons["Keep watching"]
        XCTAssertTrue(keep.waitForExistence(timeout: 5))
        _ = try capture(app, "Viewer, stop")
        keep.tap()

        // Left while it plays in landscape, it stops, says so and comes back
        // upright, as the phone is held.
        app.buttons["More"].tap()
        let landscape = app.buttons["Landscape / PiP layout"]
        XCTAssertTrue(landscape.waitForExistence(timeout: 5))
        landscape.tap()
        XCTAssertTrue(turned(landscape: true))
        app.buttons["Play"].tap()
        XCTAssertTrue(pause.waitForExistence(timeout: 5))
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state == .runningBackgroundSuspended)
        app.activate()
        XCTAssertTrue(app.staticTexts["Playback stopped while the app was in the background."].waitForExistence(timeout: 10))
        XCTAssertTrue(turned(landscape: false))
        XCTAssertFalse(app.buttons["Watch"].isEnabled)
        _ = try capture(app, "Viewer, stopped")
    }
}
#endif
