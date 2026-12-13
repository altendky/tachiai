import Foundation
import SwiftUI
import TachiaiCore
import TachiaiHost

// The core's bindings declare their own Text. In this module a plain Text is
// SwiftUI's; the core's is TachiaiCore.Text.
typealias Text = SwiftUI.Text

@main
struct TachiaiApp: App {
    var body: some Scene {
        WindowGroup {
            VStack {
                Text("Tachiai")
                    .font(.largeTitle)
                // Values computed by the Rust core and model libraries,
                // showing that both loaded and passed their binding checks.
                Text("Core \(catalogLimits().maxResults), model \(utf16Length(value: "Tachiai"))")
                    .accessibilityIdentifier("core-status")
                #if os(iOS)
                StorageStatus()
                #endif
            }
        }
    }
}

#if os(iOS)
/// When this app first stored its check record, read back from the encrypted
/// file: the same time after a restart or an updated build shows that stored
/// records survive both. Part of the seed screen, not of the product.
private struct StorageStatus: View {
    @State private var status = "Checking storage"

    var body: some View {
        Text(status)
            .accessibilityIdentifier("storage-status")
            .task { status = await Self.check() }
    }

    private static func check() async -> String {
        let store = RecordStore(directory: .applicationSupportDirectory.appending(path: "records"), keys: KeychainRecordKeys())
        do {
            if let stored = try await store.read(.storageCheck) {
                guard let epochMs = Int64(String(decoding: stored, as: UTF8.self)) else { return "Storage unreadable" }
                return TachiaiCore.Text(parts: [.literal(text: "Stored since "), .dateTime(epochMs: epochMs)]).render()
            }
            let now = Int64(Date.now.timeIntervalSince1970 * 1000)
            try await store.write(Data(String(now).utf8), to: .storageCheck)
            return "Stored for the first time"
        } catch {
            // Closed categories only; see RecordError.
            return "Storage failed: \(error)"
        }
    }
}
#endif
