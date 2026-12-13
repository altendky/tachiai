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
        let size = CGSize(width: screenshot.image.size.width * 0.8, height: screenshot.image.size.height * 0.8)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let small = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.5) { _ in
            screenshot.image.draw(in: CGRect(origin: .zero, size: size))
        }
        var text = Substring(small.base64EncodedString())
        while !text.isEmpty {
            print("SHOT|\(name)|\(text.prefix(3_000))")
            text = text.dropFirst(3_000)
        }
        return screenshot
    }

    @MainActor
    private func add(_ link: String, _ app: XCUIApplication) {
        let open = app.buttons["Add link"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        XCTAssertTrue(open.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        open.tap()
        let field = app.textFields["Provider URL or channel"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText(link)
        let add = app.navigationBars.buttons["Add"]
        add.tap()
        XCTAssertTrue(app.buttons["Edit link"].waitForExistence(timeout: 10))
        _ = capture(app, "Add by link")
        add.tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 10))
    }

    /// Scrolls the page until `element` can be tapped.
    @MainActor
    private func reveal(_ element: XCUIElement, _ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<12 where !(element.exists && element.isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(element.isHittable, file: file, line: line)
    }

    /// Follows a channel to its videos and back, searches, and adds a video.
    @MainActor
    private func findStreams(_ app: XCUIApplication) {
        let following = app.buttons["Following"]
        reveal(following, app)
        following.tap()
        let channel = app.buttons["Browse MidnightSumo"]
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        XCTAssertTrue(channel.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertTrue(following.isSelected)
        // Added by its link before.
        XCTAssertEqual(app.buttons["Add MidnightSumo"].value as? String, "Already added")
        _ = capture(app, "Find streams, Following")

        channel.tap()
        XCTAssertTrue(app.staticTexts["Videos from MidnightSumo"].waitForExistence(timeout: 10))
        let video = app.buttons["Add Sumo day 1"]
        XCTAssertTrue(video.waitForExistence(timeout: 10))
        _ = capture(app, "Find streams, a channel's videos")
        video.tap()
        let added = app.buttons.matching(NSPredicate(format: "label == 'Add Sumo day 1' AND value == 'Already added'")).firstMatch
        XCTAssertTrue(added.waitForExistence(timeout: 10))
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

        let search = app.textFields["Search streams"]
        for _ in 0..<5 where !search.isHittable { app.swipeDown() }
        search.tap()
        search.typeText("test\n")
        XCTAssertTrue(app.staticTexts["Search results"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Browse Test channel"].waitForExistence(timeout: 10))
        _ = capture(app, "Find streams, search")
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
        connect.tap()
        XCTAssertTrue(app.buttons["Open Twitch activation"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'ABCDWXYZ'")).firstMatch.exists)
        let detector = try XCTUnwrap(CIDetector(ofType: CIDetectorTypeQRCode, context: nil))
        var links: [String?] = []
        for _ in 0..<5 where links.isEmpty {
            let image = try XCTUnwrap(CIImage(image: capture(app, "Twitch, connecting").image))
            links = detector.features(in: image).map { ($0 as? CIQRCodeFeature)?.messageString }
        }
        XCTAssertEqual(links, ["https://www.twitch.tv/activate?public=true&device-code=ABCDWXYZ"])

        // Approved at the second poll, about ten seconds later.
        XCTAssertTrue(app.buttons["Reconnect Twitch"].waitForExistence(timeout: 30))
        XCTAssertFalse(app.buttons["Open Twitch activation"].exists)
        add("https://www.twitch.tv/midnightsumo", app)
        XCTAssertTrue(app.buttons["Browse videos for MidnightSumo"].waitForExistence(timeout: 10))
        _ = capture(app, "Twitch, connected")
        findStreams(app)

        // Back to the streams screen, which chooses and plays it.
        for _ in 0..<2 { app.navigationBars.buttons.firstMatch.tap() }
        let a = app.descendants(matching: .any)["Assign MidnightSumo to feed A"]
        XCTAssertTrue(a.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Watch"].isEnabled)
        a.tap()
        let b = app.descendants(matching: .any)["Assign Sumo day 1 to feed B"]
        reveal(b, app)
        b.tap()
        XCTAssertTrue(app.buttons["Watch"].wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["Twitch: a stream is selected for feed A"].exists)
        _ = capture(app, "Streams, chosen")
        app.buttons["Watch"].tap()
        XCTAssertTrue(app.buttons["Pause"].waitForExistence(timeout: 30))
        _ = capture(app, "Watching")
    }
}
#endif
