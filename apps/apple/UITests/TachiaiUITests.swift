import XCTest

final class TachiaiUITests: XCTestCase {
    @MainActor
    func testLaunchShowsTitle() {
        XCUIDevice.shared.appearance = .dark
        let app = XCUIApplication()
        app.launch()

        XCTAssertTrue(app.staticTexts["Tachiai"].waitForExistence(timeout: 30))
        let core = app.staticTexts["core-status"]
        XCTAssertTrue(core.waitForExistence(timeout: 5))
        XCTAssertEqual(core.label, "Core 500, model 7")
    }

    #if os(iOS)
    /// Developer-only sign-in spike (#1563): its steps on the app's own pages,
    /// each in a new process. Its provider steps never run here. The results
    /// are evidence to read in the log. A failing step is recorded as an
    /// expected failure, so it does not keep CI from building the iPhone app.
    @MainActor
    func testSigninSpikeLocalSteps() {
        continueAfterFailure = true
        let options = XCTExpectedFailure.Options()
        options.isStrict = false
        XCTExpectFailure("sign-in spike evidence (#1563)", options: options)
        for step in ["write", "verify", "after", "rules", "extension", "cleanup"] {
            let app = XCUIApplication()
            app.launchArguments = ["-tachiaiSpike", "signin", "-tachiaiSpikeStep", step]
            app.launch()
            let finished = app.staticTexts["done"].waitForExistence(timeout: 120)
            for line in app.staticTexts["signin-lines"].label.components(separatedBy: "\n") {
                XCTContext.runActivity(named: "signin \(step): \(line)") { _ in }
            }
            XCTAssertTrue(finished, "sign-in spike step \(step)")
            app.terminate()
        }
    }
    #endif
}
