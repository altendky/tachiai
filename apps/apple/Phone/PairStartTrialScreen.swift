#if DEBUG
import AVFoundation
import SwiftUI
import TachiaiHost

/// Measures how evenly two feeds start (#1637), shown instead of the streams
/// screen when the app is launched with `-pair-start-trial <rounds>`. Nobody
/// needs to watch: it is silent and dims the screen while it runs, and leaves
/// its numbers in `Documents/pair-start-trial.txt`, whose last line is
/// "finished".
struct PairStartTrialScreen: View {
    private static let rounds = UserDefaults.standard.integer(forKey: "pair-start-trial")
    static var asked: Bool { rounds > 0 }

    @State private var trial = PairStartTrial(report: .documentsDirectory.appending(path: "pair-start-trial.txt"))
    @State private var players: [AVPlayer] = []
    @State private var lines: [String] = []
    @State private var done = false
    /// The user's brightness, while the screen is dimmed.
    @State private var brightness: CGFloat?
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                ForEach(players, id: \.self) { PlayerPicture(player: $0).aspectRatio(16 / 9, contentMode: .fit) }
            }
            Text(done ? "Finished" : "Running").font(.headline)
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
            // Silent, and other apps' sound goes on.
            try? AVAudioSession.sharedInstance().setCategory(.ambient, options: .mixWithOthers)
            trial.changed = {
                players = trial.videos
                lines = trial.lines
                done = trial.done
            }
            if let replay = Bundle.main.url(forResource: "replay", withExtension: "mp4") {
                await trial.run("replay", FeedMedia(address: replay, kind: .replay), rounds: Self.rounds)
            }
            trial.finish()
        }
        .onChange(of: phase == .active && !done, initial: true) { _, dims in dim(dims) }
    }

    /// iOS also drops an app's brightness once the phone is locked, should the
    /// trial be killed before it gives the user's back.
    private func dim(_ dims: Bool) {
        if dims {
            if brightness == nil { brightness = UIScreen.main.brightness }
            UIScreen.main.brightness = 0.05
        } else if let before = brightness {
            UIScreen.main.brightness = before
            brightness = nil
        }
    }
}
#endif
