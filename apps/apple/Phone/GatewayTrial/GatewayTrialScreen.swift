#if DEBUG
import AVFoundation
import SwiftUI
import TachiaiHost

/// The measurements of #1624 on a phone or Simulator, shown instead of the
/// streams screen when the app is launched with `-gateway-trial <names>`:
/// names of `GatewayTrial.all`, separated by commas.
struct GatewayTrialScreen: View {
    static let asked = UserDefaults.standard.string(forKey: "gateway-trial").map { names in
        GatewayTrialScreen(names: names.split(separator: ",").map(String.init))
    }

    let names: [String]
    @State private var trial = GatewayTrial(
        media: Bundle.main.bundleURL, report: .documentsDirectory.appending(path: "gateway-trial.txt"))
    @State private var lines: [String] = []
    @State private var done = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            TrialVideo(player: trial.player).aspectRatio(16 / 9, contentMode: .fit)
            Text(done ? "Finished" : "Running")
                .font(.headline)
                .accessibilityIdentifier("gateway-trial-state")
                .accessibilityValue(lines.joined(separator: "\n"))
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
            // Silent, and other apps' sound goes on.
            try? AVAudioSession.sharedInstance().setCategory(.ambient, options: .mixWithOthers)
            trial.changed = {
                lines = trial.lines
                done = trial.done
            }
            await trial.run(names)
        }
    }
}

private struct TrialVideo: UIViewRepresentable {
    let player: AVPlayer

    final class Surface: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
    }

    func makeUIView(context: Context) -> Surface {
        let view = Surface()
        (view.layer as? AVPlayerLayer)?.player = player
        return view
    }

    func updateUIView(_ view: Surface, context: Context) {}
}
#endif
