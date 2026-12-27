#if DEBUG
import SwiftUI
import TachiaiHost

/// Times the shared text recognizer (#1751) on the synthetic frames this
/// Debug build carries, shown instead of the streams screen when the app is
/// launched with `-frame-text-speed-check <rounds>`. It downloads the models
/// first if they are missing. Only numbers are shown and kept, in
/// `Documents/frame-text-speed.txt`, whose last line is "finished".
struct FrameTextSpeedScreen: View {
    private static let rounds = UserDefaults.standard.integer(forKey: "frame-text-speed-check")
    static var asked: Bool { rounds > 0 }

    @State private var lines: [String] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(lines.last == "finished" ? "Finished" : "Running").font(.headline)
            ScrollView {
                Text(lines.joined(separator: "\n"))
                    .font(.system(size: 8, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .defaultScrollAnchor(.bottom)
        }
        .padding(4)
        .task {
            UIApplication.shared.isIdleTimerDisabled = true
            defer { UIApplication.shared.isIdleTimerDisabled = false }
            let check = FrameTextSpeedCheck(report: .documentsDirectory.appending(path: "frame-text-speed.txt")) { lines in
                Task { @MainActor in self.lines = lines }
            }
            await check.run(media: Bundle.main.bundleURL, rounds: Self.rounds)
        }
    }
}
#endif
