import TachiaiHost
import UIKit

extension BackgroundTime {
    /// The time iOS gives the app to finish work after it leaves the screen.
    static let phone = BackgroundTime {
        let task = await BackgroundTask()
        return { await task.end() }
    }
}

@MainActor
private final class BackgroundTask {
    private var id = UIBackgroundTaskIdentifier.invalid

    init() {
        // iOS ends an app that does not give its time back when it runs out.
        id = UIApplication.shared.beginBackgroundTask(withName: "Twitch sign-in") { self.end() }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
