import SwiftUI

@main
struct TachiaiApp: App {
    var body: some Scene {
        WindowGroup {
            #if os(iOS) && DEBUG
            // Developer-only player spike (#1563), only when launched for it.
            if let spike = PlayerSpikeConfiguration.fromLaunchArguments() {
                if spike.mode == .abemaProbe {
                    AbemaProbeView()
                } else if spike.mode == .abemaReplay {
                    AbemaReplayView(configuration: AbemaReplayConfiguration.fromLaunchArguments())
                } else {
                    PlayerSpikeView(configuration: spike)
                }
            } else {
                seed
            }
            #else
            seed
            #endif
        }
    }

    private var seed: some View {
        // SwiftUI.Text: the core's bindings, compiled into this module,
        // define their own Text.
        VStack {
            SwiftUI.Text("Tachiai")
                .font(.largeTitle)
            // Values computed by the Rust core and model libraries,
            // showing that both loaded and passed their binding checks.
            SwiftUI.Text("Core \(catalogLimits().maxResults), model \(utf16Length(value: "Tachiai"))")
                .accessibilityIdentifier("core-status")
        }
    }
}
