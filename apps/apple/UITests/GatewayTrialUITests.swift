import XCTest

#if os(iOS)
/// The measurement of #1624 that needs the app itself: it is left for a while
/// and opened again. It also shows that AVPlayer may load from the gateway
/// under the app's transport security.
final class GatewayTrialUITests: XCTestCase {
    @MainActor
    func testTheAppIsLeftAndOpenedAgain() {
        let app = XCUIApplication()
        app.launchArguments = ["-gateway-trial", "suspend"]
        app.launch()
        let state = app.staticTexts["gateway-trial-state"]
        XCTAssertTrue(state.waitForExistence(timeout: 30))
        func wait(for text: String, _ seconds: Int) -> Bool {
            for _ in 0..<seconds {
                if (state.value as? String)?.contains(text) == true { return true }
                sleep(1)
            }
            return false
        }
        if wait(for: "READY", 60) {
            XCUIDevice.shared.press(.home)
            sleep(40)
            app.activate()
        } else {
            XCTFail("the feed did not play")
        }
        XCTAssertTrue(wait(for: "== done", 60))
        print((state.value as? String ?? "nothing").split(separator: "\n").map { "GATEWAY-APP \($0)" }.joined(separator: "\n"))
    }
}
#endif
