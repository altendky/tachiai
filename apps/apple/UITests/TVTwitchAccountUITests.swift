import CoreImage
import XCTest

#if os(tvOS)
/// Twitch's sign-in on Apple TV, driven with the Siri Remote, with answers
/// the app makes itself (`-test-accounts`), which approve each sign-in after
/// the first at its second poll: nothing reaches Twitch. As on Android TV, it
/// shows the QR code and the code without Open Twitch activation, and Cancel
/// takes the focus (#2039).
final class TVTwitchAccountUITests: XCTestCase {
    private static let picker = "Choose at least one configured stream before opening the viewer."
    private static let code = "Your activation code: ABCDWXYZ"

    /// The element that has the remote's focus: the smallest that reports
    /// it, since the views around it may report it too.
    @MainActor
    private func focused(_ app: XCUIApplication) -> XCUIElement? {
        let button = app.buttons.matching(NSPredicate(format: "hasFocus == true")).firstMatch
        if button.exists { return button }
        return app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).allElementsBoundByIndex
            .min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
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
            if element.wait(for: \.hasFocus, toEqual: true, timeout: 1) { return }
            guard let from = focused(app), from.exists else { break }
            let (start, end) = (from.frame, element.frame)
            let (dx, dy) = (end.midX - start.midX, end.midY - start.midY)
            let sideways = abs(dx) > start.width / 2
            let vertical = abs(dy) > start.height / 2 && !(sideways && stuck == start)
            stuck = vertical ? start : nil
            XCUIRemote.shared.press(vertical ? (dy > 0 ? .down : .up) : (dx > 0 ? .right : .left))
        }
        let shown = focused(app).map { "\($0.elementType.rawValue) \($0.label) \($0.frame)" } ?? "nothing"
        XCTAssertTrue(
            element.wait(for: \.hasFocus, toEqual: true, timeout: 1), "focus on \(shown), not \(element.frame)", file: file,
            line: line)
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String, _ shot: XCUIScreenshot? = nil) {
        let attachment = XCTAttachment(screenshot: shot ?? app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Opens the Twitch provider's page, once its Connect can be chosen.
    @MainActor
    private func openTwitch(_ app: XCUIApplication) -> XCUIElement {
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 30))
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(providers, in: app)
        XCUIRemote.shared.press(.select)
        let twitch = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Twitch'")).firstMatch
        XCTAssertTrue(twitch.waitForExistence(timeout: 10))
        reach(twitch, in: app)
        XCUIRemote.shared.press(.select)
        let connect = app.buttons["Connect Twitch"]
        XCTAssertTrue(connect.waitForExistence(timeout: 30))
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        return connect
    }

    /// Chooses Connect and waits for the code and its Cancel, which takes
    /// the focus.
    @MainActor
    private func connect(_ connect: XCUIElement, _ app: XCUIApplication) -> XCUIElement {
        XCTAssertTrue(connect.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(connect, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.staticTexts[Self.code].waitForExistence(timeout: 30))
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 10))
        XCTAssertTrue(cancel.wait(for: \.hasFocus, toEqual: true, timeout: 10))
        return cancel
    }

    /// The QR code holds the activation link with the code in it, and
    /// nothing offers to open it here. Cancel ends the sign-in; the next one
    /// is approved.
    @MainActor
    func testSigningInToTwitchWithTheRemote() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", "/dev/null"]
        app.launch()
        let connectButton = openTwitch(app)
        capture(app, "Twitch, not connected")

        _ = connect(connectButton, app)
        let help = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Scan with another device'")).firstMatch
        XCTAssertTrue(help.exists)
        let qr = app.descendants(matching: .any)["Twitch activation QR code"]
        XCTAssertTrue(qr.exists)
        // Half the screen's height, as on Android TV.
        XCTAssertEqual(qr.frame.height, app.frame.height / 2, accuracy: 2)
        XCTAssertFalse(app.buttons["Open Twitch activation"].exists)
        // The help, the QR code and the code, in that order.
        let code = app.staticTexts[Self.code]
        XCTAssertLessThan(help.frame.minY, code.frame.minY)

        let detector = try XCTUnwrap(CIDetector(ofType: CIDetectorTypeQRCode, context: nil))
        // The code may be drawn a moment after its text, later still on a busy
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
        capture(app, "Twitch, connecting", shot)
        XCTAssertEqual(links, ["https://www.twitch.tv/activate?public=true&device-code=ABCDWXYZ"])

        // Cancel, which has the focus, ends it: the code goes and Connect
        // returns.
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(code.waitForNonExistence(timeout: 10))
        XCTAssertTrue(connectButton.wait(for: \.isEnabled, toEqual: true, timeout: 30))

        // Approved at the second poll, about ten seconds later.
        _ = connect(connectButton, app)
        XCTAssertTrue(app.buttons["Reconnect Twitch"].waitForExistence(timeout: 30))
        XCTAssertTrue(code.waitForNonExistence(timeout: 10))
        capture(app, "Twitch, connected")
    }
}
#endif
