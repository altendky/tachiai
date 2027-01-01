import XCTest

#if os(tvOS)
/// ABEMA's account section on Apple TV, driven with the Siri Remote, with
/// answers the app makes itself (`-test-accounts`): ABEMA's TV sign-in shows
/// a made-up code, its ID and one-time password sign-in is refused as a
/// wrong ID or password, and nothing reaches ABEMA. Apple TV offers the QR
/// code and the ID and one-time password, with no email items (#2039,
/// #2040).
final class TVAbemaAccountUITests: XCTestCase {
    private static let picker = "Choose at least one configured stream before opening the viewer."

    /// The element that has the remote's focus: the smallest that reports
    /// it, since the views around it may report it too.
    @MainActor
    private func focused(_ app: XCUIApplication) -> XCUIElement? {
        let button = app.buttons.matching(NSPredicate(format: "hasFocus == true")).firstMatch
        if button.exists { return button }
        return app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).allElementsBoundByIndex
            .min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    }

    /// Whether `element` has the focus, or holds what has it: a menu's
    /// focus may be reported on a part of it.
    @MainActor
    private func holdsFocus(_ element: XCUIElement, _ app: XCUIApplication) -> Bool {
        if element.wait(for: \.hasFocus, toEqual: true, timeout: 1) { return true }
        guard let now = focused(app), now.exists else { return false }
        return element.frame.contains(CGPoint(x: now.frame.midX, y: now.frame.midY))
    }

    /// Moves the focus to `element` with the remote's arrows, each press
    /// toward it from what has the focus.
    @MainActor
    private func reach(
        _ element: XCUIElement, in app: XCUIApplication, presses: Int = 20, file: StaticString = #filePath, line: UInt = #line
    ) {
        for _ in 0..<presses {
            if holdsFocus(element, app) { return }
            guard let from = focused(app), from.exists else { break }
            let (start, end) = (from.frame, element.frame)
            let (dx, dy) = (end.midX - start.midX, end.midY - start.midY)
            XCUIRemote.shared.press(abs(dy) > start.height / 2 ? (dy > 0 ? .down : .up) : (dx > 0 ? .right : .left))
        }
        let shown = focused(app).map { "\($0.elementType.rawValue) \($0.label) \($0.frame)" } ?? "nothing"
        XCTAssertTrue(holdsFocus(element, app), "focus on \(shown), not \(element.frame)", file: file, line: line)
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Opens ABEMA's provider page, once its account section is shown.
    @MainActor
    private func openAbema(_ app: XCUIApplication) -> XCUIElement {
        XCTAssertTrue(app.staticTexts[Self.picker].waitForExistence(timeout: 30))
        let providers = app.buttons["Providers"]
        XCTAssertTrue(providers.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(providers, in: app)
        XCUIRemote.shared.press(.select)
        let abema = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'ABEMA'")).firstMatch
        XCTAssertTrue(abema.waitForExistence(timeout: 10))
        reach(abema, in: app)
        XCUIRemote.shared.press(.select)
        let signIn = app.buttons["Sign in with QR code"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 30))
        XCTAssertTrue(signIn.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        return signIn
    }

    /// Starts a sign-in from `signIn` and waits for its code and Cancel,
    /// which takes the focus, as on Android TV.
    @MainActor
    private func start(_ signIn: XCUIElement, _ app: XCUIApplication) -> XCUIElement {
        XCTAssertTrue(signIn.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(signIn, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.descendants(matching: .any)["ABEMA sign-in QR code"].waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts["Your activation code: TESTCODE"].exists)
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 10))
        XCTAssertTrue(cancel.wait(for: \.hasFocus, toEqual: true, timeout: 10))
        return cancel
    }

    /// The section offers Sign in with QR code, and its menu Sign in again
    /// with QR code and with ID and one-time password, without ABEMA's email
    /// items. Signing in shows the QR
    /// code, the code, how to use them and the progress, with nothing to open
    /// the link here; Cancel ends it, and so does Back.
    @MainActor
    func testSigningInToAbemaByQRCode() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", "/dev/null"]
        app.launch()
        let signIn = openAbema(app)
        XCTAssertFalse(app.buttons["Connect by email"].exists)
        XCTAssertTrue(app.staticTexts["Not connected"].exists)
        capture(app, "ABEMA account")

        // The menu is above the main button, at the heading's end.
        let actions = app.buttons["ABEMA account actions"]
        reach(signIn, in: app)
        reach(actions, in: app)
        XCUIRemote.shared.press(.select)
        // tvOS's menu items read as cells' elements, not buttons.
        let items = app.descendants(matching: .any)
        let again = items["Sign in again with QR code"]
        XCTAssertTrue(again.waitForExistence(timeout: 10))
        XCTAssertTrue(items["Sign in again with ID and one-time password"].exists)
        XCTAssertTrue(items["Check connection"].exists)
        XCTAssertTrue(items["Forget account…"].exists)
        XCTAssertFalse(items["Sign in again by email"].exists)
        XCTAssertFalse(items["Sign in again"].exists)
        capture(app, "ABEMA account actions")
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(again.waitForNonExistence(timeout: 10))

        let cancel = start(signIn, app)
        let scan = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Scan with your phone'")).firstMatch
        XCTAssertTrue(scan.exists)
        XCTAssertTrue(app.staticTexts["Waiting for approval in the ABEMA app."].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Open'")).firstMatch.exists)
        capture(app, "ABEMA sign-in by QR code")

        // Cancel ends it: the code goes and Sign in with QR code returns.
        XCUIRemote.shared.press(.select)
        let code = app.staticTexts["Your activation code: TESTCODE"]
        XCTAssertTrue(code.waitForNonExistence(timeout: 10))
        XCTAssertTrue(signIn.waitForExistence(timeout: 30))
        XCTAssertFalse(cancel.exists)

        // Back ends it too, and the page stays.
        _ = start(signIn, app)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(code.waitForNonExistence(timeout: 10))
        XCTAssertTrue(signIn.waitForExistence(timeout: 30))
        sleep(2)
        XCTAssertTrue(signIn.exists)
        XCTAssertTrue(actions.exists)
    }

    /// Types `text` into `field` on the keyboard, which Menu then leaves.
    @MainActor
    private func type(_ text: String, into field: XCUIElement, _ app: XCUIApplication) {
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        reach(field, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        app.typeText(text)
        XCUIRemote.shared.press(.menu)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 10))
    }

    /// Sign in with ID and one-time password, beside Sign in with QR code
    /// (#2040), opens a dialog that says where to issue the password, with
    /// the ABEMA ID and the password; Sign in is offered once both are
    /// entered. ABEMA's refusal closes nothing else: the section says the ID
    /// or password is wrong, saves nothing, and offers the sign-ins again.
    @MainActor
    func testSigningInToAbemaByIdAndOneTimePassword() {
        let app = XCUIApplication()
        app.launchArguments = ["-test-accounts", "/dev/null"]
        app.launch()
        let signIn = openAbema(app)
        let oneTime = app.buttons["Sign in with ID and one-time password"]
        XCTAssertTrue(oneTime.waitForExistence(timeout: 10))
        XCTAssertTrue(oneTime.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        reach(oneTime, in: app)
        XCUIRemote.shared.press(.select)

        let instructions = app.staticTexts.matching(
            NSPredicate(format: "label BEGINSWITH 'On a phone or computer signed in to ABEMA'")
        ).firstMatch
        XCTAssertTrue(instructions.waitForExistence(timeout: 10))
        let submit = app.buttons["Sign in"]
        XCTAssertTrue(submit.exists)
        XCTAssertFalse(submit.isEnabled)
        XCTAssertTrue(app.buttons["Cancel"].exists)
        capture(app, "ABEMA sign-in by ID and one-time password")
        type("user_1-A", into: app.textFields["ABEMA ID"], app)
        XCTAssertFalse(submit.isEnabled)
        type("abc123", into: app.secureTextFields["One-time password"], app)
        XCTAssertTrue(submit.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        // The password is not shown.
        XCTAssertFalse(app.staticTexts["abc123"].exists)
        reach(submit, in: app)
        XCUIRemote.shared.press(.select)

        XCTAssertTrue(instructions.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["The ID or one-time password is wrong."].waitForExistence(timeout: 30))
        XCTAssertTrue(signIn.wait(for: \.isEnabled, toEqual: true, timeout: 30))
        XCTAssertTrue(oneTime.exists)
        capture(app, "ABEMA sign-in by ID and one-time password, refused")

        // Cancel closes the dialog without signing in.
        reach(oneTime, in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(instructions.waitForExistence(timeout: 10))
        reach(app.buttons["Cancel"], in: app)
        XCUIRemote.shared.press(.select)
        XCTAssertTrue(instructions.waitForNonExistence(timeout: 10))
        XCTAssertTrue(signIn.exists)
    }
}
#endif
