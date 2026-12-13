import SwiftUI
import TachiaiCore

// The core's bindings declare their own Text. In this module a plain Text is
// SwiftUI's; the core's is TachiaiCore.Text.
typealias Text = SwiftUI.Text

@main
struct TachiaiApp: App {
    var body: some Scene {
        WindowGroup {
            #if os(iOS)
            StreamsScreen()
            #else
            SeedScreen()
            #endif
        }
    }
}

#if !os(iOS)
/// The Apple TV app's only screen: values computed by the Rust core and model
/// libraries, showing that both loaded and passed their binding checks.
private struct SeedScreen: View {
    var body: some View {
        VStack {
            Text("Tachiai")
                .font(.largeTitle)
            Text("Core \(catalogLimits().maxResults), model \(utf16Length(value: "Tachiai"))")
                .accessibilityIdentifier("core-status")
        }
    }
}
#endif
