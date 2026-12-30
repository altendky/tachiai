import SwiftUI
import TachiaiCore

// The core's bindings declare their own Text. In this module a plain Text is
// SwiftUI's; the core's is TachiaiCore.Text.
typealias Text = SwiftUI.Text

@main
struct TachiaiApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor private var delegate: PhoneDelegate
    #endif

    var body: some Scene {
        WindowGroup {
            #if os(iOS)
            #if DEBUG
            if PairStartTrialScreen.asked {
                PairStartTrialScreen()
            } else if FrameTextSpeedScreen.asked {
                FrameTextSpeedScreen()
            } else {
                StreamsScreen().preferredColorScheme(Self.testAppearance)
            }
            #else
            StreamsScreen()
            #endif
            #elseif DEBUG
            StreamsScreen().preferredColorScheme(Self.testAppearance)
            #else
            StreamsScreen()
            #endif
        }
    }

    #if DEBUG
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
