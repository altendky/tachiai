import SwiftUI

@main
struct TachiaiApp: App {
    var body: some Scene {
        WindowGroup {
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
}
