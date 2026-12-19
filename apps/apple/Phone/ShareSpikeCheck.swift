#if DEBUG
import UIKit

/// THROWAWAY spike for #1841: each time the app becomes active, run the
/// sharing probe and log its statuses (subsystem TachiaiShareSpike).
extension PhoneDelegate {
    func application(
        _ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
        ) { _ in
            _ = ShareSpikeProbe.run(side: .app)
        }
        return true
    }
}
#endif
