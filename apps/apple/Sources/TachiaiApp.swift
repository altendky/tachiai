import SwiftUI

@main
struct TachiaiApp: App {
    var body: some Scene {
        WindowGroup {
            VStack {
                Text("Tachiai")
                    .font(.largeTitle)
                // A value computed by the Rust core, showing that it loaded.
                Text("Core catalog limit: \(catalogLimits().maxResults)")
                    .accessibilityIdentifier("core-status")
            }
        }
    }
}
