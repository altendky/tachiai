import SwiftUI
import TachiaiCore
#if os(iOS) && DEBUG
import TachiaiHost
#endif

// The core's bindings declare their own Text. In this module a plain Text is
// SwiftUI's; the core's is TachiaiCore.Text.
typealias Text = SwiftUI.Text

@main
struct TachiaiApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor private var delegate: PhoneDelegate
    #endif

    #if os(iOS) && DEBUG
    /// A Debug build lets an ABEMA channel start, only to run its probe (#1733).
    init() { PickerState.probesChannels = true }
    #endif

    var body: some Scene {
        WindowGroup {
            #if os(iOS)
            #if DEBUG
            if PairStartTrialScreen.asked {
                PairStartTrialScreen()
            } else {
                StreamsScreen().preferredColorScheme(Self.testAppearance)
            }
            #else
            StreamsScreen()
            #endif
            #else
            SeedScreen()
            #endif
        }
    }

    #if os(iOS) && DEBUG
    /// The appearance a UI test asks for with `-test-appearance`; otherwise
    /// the system's. `xcodebuild` ignores XCUIDevice's own setting.
    private static var testAppearance: ColorScheme? {
        switch UserDefaults.standard.string(forKey: "test-appearance") {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }
    #endif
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
