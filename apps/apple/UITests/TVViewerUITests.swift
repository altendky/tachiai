import XCTest

#if os(tvOS)
/// The viewer on Apple TV, driven with the Siri Remote as Android TV's is
/// with its remote (#2039): two copies of the test replay, opened without
/// Watch (`-test-viewer`).
final class TVViewerUITests: XCTestCase {
    private static let bar = "Position in A · Twitch · Test A"

    /// The element that has the remote's focus: the smallest that reports
    /// it, since the views around it may report it too.
    @MainActor
    private func focused(_ app: XCUIApplication) -> XCUIElement? {
        app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).allElementsBoundByIndex
            .min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    }

    /// `element` has the focus, or a view inside it with the same frame, or
    /// the menu's cell it is in.
    @MainActor
    private func hasFocus(_ element: XCUIElement, _ app: XCUIApplication, timeout: TimeInterval = 5) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if element.exists, element.hasFocus { return true }
            if element.exists, let shown = focused(app), shown.frame == element.frame { return true }
            if element.exists, let shown = focused(app), shown.elementType == .cell,
                shown.frame.contains(CGPoint(x: element.frame.midX, y: element.frame.midY))
            {
                return true
            }
            usleep(100_000)
        } while Date() < end
        return false
    }

    /// Moves the focus to `element` with the remote's arrows, each press
    /// toward it from what has the focus.
    @MainActor
    private func reach(
        _ element: XCUIElement, in app: XCUIApplication, presses: Int = 15, file: StaticString = #filePath,
        line: UInt = #line
    ) {
        for _ in 0..<presses {
            if hasFocus(element, app, timeout: 1) { return }
            guard let from = focused(app) else { break }
            let (start, end) = (from.frame, element.frame)
            let (dx, dy) = (end.midX - start.midX, end.midY - start.midY)
            XCUIRemote.shared.press(abs(dy) > start.height / 2 ? (dy > 0 ? .down : .up) : (dx > 0 ? .right : .left))
        }
        let shown = focused(app).map { "\($0.elementType.rawValue) \($0.label) \($0.frame)" } ?? "nothing"
        XCTAssertTrue(
            hasFocus(element, app, timeout: 1), "focus on \(shown), not \(element.label)", file: file, line: line)
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// The scrub bar's position in seconds, from its value, "0:12 of 1:00".
    @MainActor
    private func seconds(_ bar: XCUIElement) -> Int? {
        guard let value = bar.value as? String, let time = value.split(separator: " ").first else { return nil }
        let parts = time.split(separator: ":").compactMap { Int($0) }
        return parts.reduce(0) { $0 * 60 + $1 }
    }

    /// Waits until the bar is within `range`.
    @MainActor
    private func at(
        _ range: ClosedRange<Int>, _ bar: XCUIElement, timeout: TimeInterval = 5, file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if let now = seconds(bar), range.contains(now) { return }
            usleep(100_000)
        } while Date() < end
        XCTFail("It is at \(String(describing: bar.value)), not \(range)", file: file, line: line)
    }

    /// Waits until the controls are shown or hidden, as `element` of them
    /// is enabled or not: hidden, they are still listed.
    @MainActor
    private func shown(_ element: XCUIElement, _ shown: Bool, timeout: TimeInterval = 5) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if element.isEnabled == shown { return true }
            usleep(100_000)
        } while Date() < end
        return false
    }

    /// A brief notice whose text starts with `start`.
    @MainActor
    private func notice(_ start: String, _ app: XCUIApplication) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", start)).firstMatch
    }

    /// The controls are shown with Play/Pause focused, and stay while a
    /// control has the focus. Hidden, Left and Right skip and flash the
    /// position, Select shows them on Play/Pause and Up on the last control.
    /// The scrub bar steps with Left and Right, faster while held, and
    /// commits on Select or once the focus leaves; Menu abandons it. Menu
    /// closes the bar's choice, then the controls, then asks "Stop
    /// playback?" with Keep watching focused, which leaves them hidden.
    /// Play/Pause plays and pauses, once a press. ⋯ has no layout item,
    /// and Stop returns to the streams screen. The video fills the screen,
    /// the controls tvOS's safe area.
    @MainActor
    func testTheViewerWithTheRemote() throws {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-viewer", replay.path]
        app.launch()

        // Both feeds play by themselves; Play/Pause takes the focus once it
        // can, and the controls stay while it has it.
        let pause = app.buttons["Pause"]
        let play = app.buttons["Play"]
        let bar = app.descendants(matching: .any)[Self.bar].firstMatch
        XCTAssertTrue(pause.waitForExistence(timeout: 30))
        XCTAssertTrue(hasFocus(pause, app, timeout: 10))
        capture(app, "Viewer")
        sleep(6)
        XCTAssertTrue(shown(bar, true, timeout: 0))
        XCTAssertTrue(hasFocus(pause, app, timeout: 1))

        // Android TV's controls, in its order.
        let top = ["Stop playback", "Audio", "Timing", "More"].map { app.descendants(matching: .any)[$0].firstMatch }
        let transport = ["Back 1 minute", "Back 10 seconds", "Pause", "Forward 10 seconds", "Forward 1 minute"]
            .map { app.buttons[$0] }
        for row in [top, transport] {
            XCTAssertTrue(row.allSatisfy(\.exists), row.map(\.label).description)
            let places = row.map(\.frame.minX)
            XCTAssertEqual(places, places.sorted())
        }
        XCTAssertLessThan(top[0].frame.maxY, transport[0].frame.minY)

        // The video fills the screen, as on Android TV: the primary feed
        // all of it, the floating one to its right edge, below the top bar
        // while the controls show and to the top once they hide. The controls
        // keep within tvOS's safe area, 80 points from the sides and 60
        // from the top and bottom.
        let screen = app.windows.firstMatch.frame
        func feed(_ label: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "\(label) feed")).firstMatch
        }
        XCTAssertEqual(feed("A · Twitch · Test A").frame, screen)
        let floating = feed("B · Twitch · Test B")
        XCTAssertEqual(floating.frame.maxX, screen.maxX)
        XCTAssertEqual(floating.frame.minY, top[0].frame.maxY + 8, accuracy: 1)
        let safe = screen.insetBy(dx: 80, dy: 60)
        for control in top + transport + [bar] {
            XCTAssertTrue(safe.contains(control.frame), "\(control.label) \(control.frame)")
        }

        // Menu hides them; hidden, Left and Right skip and leave them hidden.
        // Once they have hidden, the test runner no longer reads which
        // control has the focus, so what has it is shown by what the
        // remote's keys do.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(shown(bar, false))
        XCTAssertEqual(floating.frame.minY, screen.minY)
        XCTAssertEqual(floating.frame.maxX, screen.maxX)
        XCUIRemote.shared.press(.right)
        XCTAssertTrue(notice("+10 s · ", app).waitForExistence(timeout: 5))
        XCTAssertTrue(shown(bar, false, timeout: 0))
        capture(app, "Viewer, hidden skip")
        // Once the pair's skip has settled.
        sleep(2)
        XCUIRemote.shared.press(.left)
        XCTAssertTrue(notice("−10 s · ", app).waitForExistence(timeout: 5))
        XCTAssertTrue(shown(bar, false, timeout: 0))

        // Select shows them on Play/Pause: Select again pauses.
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(shown(bar, true))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(play.waitForExistence(timeout: 5))

        // Up reaches the scrub bar, where Right chooses and Menu abandons
        // the choice, leaving the controls shown and the bar the focus.
        // A choice commits after a second without a change, so each is
        // pressed at once.
        XCUIRemote.shared.press(.up)
        let start = try XCTUnwrap(seconds(bar))
        XCTAssertLessThan(start, 45)
        XCUIRemote.shared.press(.right)
        XCUIRemote.shared.press(.menu)
        sleep(2)
        at(start - 1...start + 1, bar)
        XCTAssertTrue(shown(bar, true, timeout: 0))
        XCTAssertTrue(play.exists)

        // Select commits.
        XCUIRemote.shared.press(.right)
        XCUIRemote.shared.press(.select)
        at(start + 9...start + 11, bar)
        capture(app, "Viewer, scrubbed")
        sleep(2)
        at(start + 9...start + 11, bar)

        // Held, Left steps again and again, to the start, which commits
        // once it rests.
        XCUIRemote.shared.press(.left, forDuration: 2)
        at(0...0, bar)
        sleep(2)
        at(0...1, bar)

        // Down leaves the bar, which commits its choice.
        XCUIRemote.shared.press(.right)
        XCUIRemote.shared.press(.down)
        sleep(2)
        at(9...11, bar)

        // Hidden, Up shows them on the control that had the focus last:
        // the bar, where Right chooses and Menu abandons again.
        XCUIRemote.shared.press(.up)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(shown(bar, false))
        XCUIRemote.shared.press(.up)
        XCTAssertTrue(shown(bar, true))
        XCUIRemote.shared.press(.right)
        XCUIRemote.shared.press(.menu)
        sleep(2)
        at(9...11, bar)
        XCTAssertTrue(shown(bar, true, timeout: 0))

        // Then Menu asks to stop; Keep watching has the focus, and leaves
        // the controls hidden.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(shown(bar, false))
        XCUIRemote.shared.press(.menu)
        let dialog = app.alerts["Stop playback?"]
        XCTAssertTrue(dialog.waitForExistence(timeout: 5))
        let keep = dialog.buttons["Keep watching"].firstMatch
        XCTAssertTrue(keep.wait(for: \.hasFocus, toEqual: true, timeout: 5))
        capture(app, "Viewer, stop")
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(dialog.waitForNonExistence(timeout: 5))
        sleep(1)
        XCTAssertTrue(shown(bar, false, timeout: 0))

        // Play/Pause plays, and shows the controls. The viewer takes the
        // system's remote commands too (#2043), but a press the viewer took
        // is not also a command: each press acts once.
        XCUIRemote.shared.press(.playPause)
        XCTAssertTrue(pause.waitForExistence(timeout: 5))
        XCTAssertTrue(shown(bar, true))
        sleep(1)
        XCTAssertTrue(pause.exists)
        XCUIRemote.shared.press(.playPause)
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        sleep(1)
        XCTAssertTrue(play.exists)

        // ⋯, last in the top bar above, has Android TV's items, without a
        // layout item.
        XCUIRemote.shared.press(.up)
        for _ in 0..<4 { XCUIRemote.shared.press(.right) }
        XCUIRemote.shared.press(.select)
        let swap = app.descendants(matching: .any)["Swap primary feed"].firstMatch
        XCTAssertTrue(swap.waitForExistence(timeout: 5))
        for item in ["Start over", "Playback status", "Quality", "Stop both"] {
            XCTAssertTrue(app.descendants(matching: .any)[item].firstMatch.exists, item)
        }
        XCTAssertFalse(app.descendants(matching: .any)["Portrait / stacked layout"].exists)
        capture(app, "Viewer, more")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(swap.waitForNonExistence(timeout: 5))
        XCTAssertTrue(shown(bar, true, timeout: 0))

        // Stop returns to the streams screen.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(shown(bar, false))
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(dialog.waitForExistence(timeout: 5))
        reach(dialog.buttons["Stop"].firstMatch, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.buttons["Watch"].waitForExistence(timeout: 10))
    }

    /// Waits until `element`'s value is `value`.
    @MainActor
    private func valued(
        _ element: XCUIElement, _ value: String, timeout: TimeInterval = 5, file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if element.value as? String == value { return }
            usleep(100_000)
        } while Date() < end
        XCTFail("It is \(String(describing: element.value)), not \(value)", file: file, line: line)
    }

    /// The balance's share toward B, from its value, "Mix A ↔ B · 45% toward
    /// B (50% = equal)".
    @MainActor
    private func shareTowardB(_ balance: XCUIElement) -> Int? {
        guard let value = balance.value as? String, let share = value.split(separator: "·").last?.split(separator: "%").first
        else { return nil }
        return Int(share.trimmingCharacters(in: .whitespaces))
    }

    /// The panels as on Android TV: a panel's focus starts on its Back, or
    /// on its control that had it last, and Menu closes it, giving the focus
    /// back to Audio, Timing or ⋯ More that opened it. Left and Right step
    /// the volume and the balance by 5, faster while held, and the balance's
    /// nudges take the focus from it only at its end; a held Select nudges
    /// again. ⋯ More keeps the controls shown while it is open, and its
    /// submenus place and size the floating feed. Status has no Copy. Each
    /// panel keeps within tvOS's safe area.
    @MainActor
    func testThePanelsWithTheRemote() throws {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-viewer", replay.path]
        app.launch()
        func any(_ label: String) -> XCUIElement { app.descendants(matching: .any)[label].firstMatch }
        func starting(_ start: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", start)).firstMatch
        }
        let pause = app.buttons["Pause"]
        let bar = any(Self.bar)
        XCTAssertTrue(pause.waitForExistence(timeout: 30))
        XCTAssertTrue(hasFocus(pause, app, timeout: 10))
        let screen = app.windows.firstMatch.frame
        let safe = screen.insetBy(dx: 80, dy: 60)
        let audio = app.buttons["Audio"]
        let timing = app.buttons["Timing"]
        let more = any("More")
        let back = app.buttons["Back to playback controls"]

        // ⋯ More, open while playing, keeps the controls shown; Menu closes
        // it onto ⋯.
        reach(more, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(any("Swap primary feed").waitForExistence(timeout: 5))
        sleep(6)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(any("Swap primary feed").waitForNonExistence(timeout: 5))
        XCTAssertTrue(shown(bar, true, timeout: 0))
        XCTAssertTrue(hasFocus(more, app))

        // Its submenus put the floating feed in a corner and size it.
        let floating = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "B · Twitch · Test B feed"))
            .firstMatch
        let medium = floating.frame
        XCTAssertEqual(medium.maxX, screen.maxX)
        func chooseInMore(_ submenu: String, _ item: String) {
            reach(more, in: app)
            XCUIRemote.shared.press(.select)
            XCTAssertTrue(any(submenu).waitForExistence(timeout: 5))
            reach(any(submenu), in: app)
            XCUIRemote.shared.press(.select)
            XCTAssertTrue(any(item).waitForExistence(timeout: 5))
            capture(app, "Viewer, \(submenu)")
            reach(any(item), in: app)
            XCUIRemote.shared.press(.select)
            XCTAssertTrue(any(item).waitForNonExistence(timeout: 5))
            XCTAssertTrue(hasFocus(more, app))
        }
        chooseInMore("Floating feed position", "Bottom left")
        XCTAssertEqual(floating.frame.minX, screen.minX)
        XCTAssertEqual(floating.frame.width, medium.width, accuracy: 1)
        XCTAssertGreaterThan(floating.frame.minY, medium.minY)
        chooseInMore("Floating feed size", "Large")
        XCTAssertEqual(floating.frame.minX, screen.minX)
        XCTAssertGreaterThan(floating.frame.width, medium.width)
        capture(app, "Viewer, floating large")

        // Audio opens on its Back, within the safe area.
        reach(audio, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(hasFocus(back, app))
        let volume = app.buttons["Overall mix volume"]
        let balance = starting("Mix: A · Twitch · Test A")
        let towardA = starting("Mix one percent toward A")
        let towardB = starting("Mix one percent toward B")
        let muteA = app.buttons["Mute A · Twitch · Test A"]
        let muteB = app.buttons["Mute B · Twitch · Test B"]
        capture(app, "Viewer, audio")
        for control in [back, volume, balance, towardA, towardB, muteA, muteB, app.buttons["Centre mix"]] {
            XCTAssertTrue(control.exists, control.description)
            XCTAssertTrue(safe.contains(control.frame), "\(control.label) \(control.frame)")
        }

        // Down reaches the volume, where Left and Right step by 5, faster
        // while held.
        XCUIRemote.shared.press(.down)
        XCTAssertTrue(hasFocus(volume, app))
        valued(volume, "Overall · 50%")
        XCUIRemote.shared.press(.left)
        valued(volume, "Overall · 45%")
        XCUIRemote.shared.press(.right, forDuration: 2)
        valued(volume, "Overall · 100%")
        XCTAssertTrue(hasFocus(volume, app, timeout: 1))

        // The balance keeps the focus while Left steps it, and gives it to
        // its nudge once it is at its end.
        XCUIRemote.shared.press(.down)
        XCTAssertTrue(hasFocus(balance, app))
        XCUIRemote.shared.press(.left)
        XCTAssertEqual(shareTowardB(balance).map { 40...45 ~= $0 }, true, String(describing: balance.value))
        XCTAssertTrue(hasFocus(balance, app, timeout: 1))
        for _ in 0..<12 where shareTowardB(balance) != 0 {
            XCUIRemote.shared.press(.left)
            usleep(300_000)
        }
        XCTAssertEqual(shareTowardB(balance), 0)
        XCTAssertTrue(hasFocus(balance, app, timeout: 1))
        XCUIRemote.shared.press(.left)
        XCTAssertTrue(hasFocus(towardA, app))

        // Menu closes the panel onto Audio; Audio opens it again on the
        // control that had the focus last.
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(hasFocus(audio, app))
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(hasFocus(towardA, app))

        // Up from a feed's Mute goes to its side's nudge, and Select nudges
        // once, and held nudges again until it is released.
        XCUIRemote.shared.press(.down)
        XCTAssertTrue(hasFocus(muteA, app))
        XCUIRemote.shared.press(.up)
        XCTAssertTrue(hasFocus(towardA, app))
        XCUIRemote.shared.press(.down)
        reach(muteB, in: app)
        XCUIRemote.shared.press(.up)
        XCTAssertTrue(hasFocus(towardB, app))
        XCUIRemote.shared.press(.select)
        sleep(1)
        XCTAssertEqual(shareTowardB(balance), 1)
        XCUIRemote.shared.press(.select, forDuration: 2)
        sleep(1)
        let nudged = try XCTUnwrap(shareTowardB(balance))
        XCTAssertTrue(6...16 ~= nudged, "\(nudged)")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(hasFocus(audio, app))

        // Timing opens on its Back, within the safe area, and closes onto
        // Timing.
        reach(timing, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(hasFocus(back, app))
        capture(app, "Viewer, timing")
        let mark = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Mark")).allElementsBoundByIndex
        XCTAssertEqual(mark.count, 2)
        for control in [back, any("Fit video beside visible controls; toggle without restarting playback")] + mark {
            XCTAssertTrue(safe.contains(control.frame), "\(control.label) \(control.frame)")
        }
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(hasFocus(timing, app))

        // Playback status from ⋯ opens on its Back, without Copy, and closes
        // onto ⋯.
        reach(more, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(any("Playback status").waitForExistence(timeout: 5))
        reach(any("Playback status"), in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(hasFocus(back, app))
        XCTAssertFalse(app.buttons["Copy playback status"].exists)
        XCTAssertTrue(safe.contains(back.frame), "\(back.frame)")
        capture(app, "Viewer, status")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(hasFocus(more, app))

        // So does Quality.
        reach(more, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(any("Quality").waitForExistence(timeout: 5))
        reach(any("Quality"), in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(hasFocus(back, app))
        XCTAssertTrue(safe.contains(back.frame), "\(back.frame)")
        capture(app, "Viewer, quality")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(hasFocus(more, app))
    }

    /// Status text longer than its panel scrolls as Android TV's
    /// `ScrollView.arrowScroll` does: Down moves it by half of what shows,
    /// to its end, Up moves it back as many times to its Back, and Menu
    /// closes it onto ⋯ More that opened it, wherever it has scrolled.
    @MainActor
    func testTheStatusPanelScrollsWithTheRemote() throws {
        let replay = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../TestMedia/replay.mp4").standardizedFileURL
        let app = XCUIApplication()
        app.launchArguments = ["-test-viewer", replay.path, "-test-status-lines", "60"]
        app.launch()
        func any(_ label: String) -> XCUIElement { app.descendants(matching: .any)[label].firstMatch }
        let pause = app.buttons["Pause"]
        XCTAssertTrue(pause.waitForExistence(timeout: 30))
        XCTAssertTrue(hasFocus(pause, app, timeout: 10))
        let more = any("More")
        let back = app.buttons["Back to playback controls"]
        reach(more, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(any("Playback status").waitForExistence(timeout: 5))
        reach(any("Playback status"), in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(hasFocus(back, app))

        let first = app.staticTexts["Test line 1"]
        let last = app.staticTexts["Test line 60"]
        let panel = app.scrollViews.containing(NSPredicate(format: "label == %@", "Test line 1")).firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 5))
        func shows(_ text: XCUIElement) -> Bool { panel.frame.insetBy(dx: 0, dy: -1).contains(text.frame) }
        XCTAssertTrue(shows(back), "\(back.frame) in \(panel.frame)")
        XCTAssertFalse(shows(last), "\(last.frame) in \(panel.frame)")

        // Down scrolls by half of what shows, until the end shows.
        let top = first.frame.minY
        XCUIRemote.shared.press(.down)
        sleep(1)
        XCTAssertEqual(top - first.frame.minY, panel.frame.height / 2, accuracy: panel.frame.height / 10)
        var downs = 1
        while !shows(last), downs < 20 {
            XCUIRemote.shared.press(.down)
            usleep(700_000)
            downs += 1
        }
        XCTAssertTrue(shows(last), "\(last.frame) in \(panel.frame)")
        XCTAssertTrue(app.buttons["Audio"].exists)
        capture(app, "Viewer, status scrolled")

        // Up scrolls back as many times, the last onto Back.
        var ups = 0
        while !hasFocus(back, app, timeout: 0.7), ups < 20 {
            XCUIRemote.shared.press(.up)
            ups += 1
        }
        XCTAssertTrue(hasFocus(back, app))
        XCTAssertEqual(ups, downs)
        XCTAssertTrue(shows(back), "\(back.frame) in \(panel.frame)")
        XCTAssertEqual(first.frame.minY, top, accuracy: panel.frame.height / 10)

        // Menu closes it onto ⋯ More while it is scrolled.
        XCUIRemote.shared.press(.down)
        sleep(1)
        XCTAssertEqual(top - first.frame.minY, panel.frame.height / 2, accuracy: panel.frame.height / 10)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(back.waitForNonExistence(timeout: 5))
        XCTAssertTrue(hasFocus(more, app))
    }
}
#endif
