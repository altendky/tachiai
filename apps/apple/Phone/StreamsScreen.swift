import SwiftUI
import TachiaiCore
import TachiaiHost

/// A page opened from the streams screen.
enum Page: Hashable {
    case licenses
    case notice(path: String, label: String)
}

/// The streams screen: Android's `PrototypeSourcePicker` before any stream is
/// configured, and the viewer in its place while playing. Routes and Providers
/// have no pages yet (#1607).
struct StreamsScreen: View {
    private static let records = RecordStore(
        directory: .applicationSupportDirectory.appending(path: "records"), keys: KeychainRecordKeys())

    @Environment(\.scenePhase) private var scenePhase
    @State private var picker = PickerState.loading
    @State private var pages: [Page] = []
    @State private var viewer: ViewerModel?
    /// What playback returned with.
    @State private var returned: String?

    var body: some View {
        ZStack {
            if let viewer { ViewerScreen(model: viewer) } else { picking }
        }
        // Read again each time the app returns, as Android does.
        .task(id: scenePhase) {
            if scenePhase == .active { picker = await PickerState.read(from: Self.records) }
        }
        #if DEBUG
        .onAppear { if let viewing = Viewing.test { watch(viewing) } }
        #endif
    }

    private func watch(_ viewing: Viewing) {
        returned = nil
        viewer = viewing.viewer { line in
            returned = line
            viewer = nil
        }
    }

    private var picking: some View {
        NavigationStack(path: $pages) {
            streams
                .navigationDestination(for: Page.self) { page in
                    switch page {
                    case .licenses: LicensesPage()
                    case .notice(let path, let label): NoticePage(path: path, label: label)
                    }
                }
        }
        .tint(Palette.primary)
    }

    private var streams: some View {
        VStack(alignment: .leading, spacing: 8) {
            heading
            actions
            ForEach(picker.messages(playback: returned), id: \.self) { Text($0) }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(picker.providers) { ProviderStreams(provider: $0) }
                }
            }
            ForEach(picker.status, id: \.self) { Text($0) }
        }
        .padding(16)
        .screen()
        .navigationTitle(pickerText(line: .tachiai).render())
        // The screen's own heading row takes the bar's place.
        .toolbar(.hidden, for: .navigationBar)
    }

    private var heading: some View {
        HStack(spacing: 8) {
            Text(pickerText(line: .tachiai).render())
                .font(.title2)
                .foregroundStyle(Palette.primary)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Menu {
                Button(pickerText(line: .openSourceLicenses).render()) { pages.append(.licenses) }
            } label: {
                Image(systemName: "ellipsis")
                    .frame(width: 48, height: 48)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(pickerText(line: .moreOptions).render())
        }
    }

    private var actions: some View {
        HStack(spacing: 8) {
            ActionButton(title: settingsText(line: .routes).render()) {}
                .disabled(true)
            ActionButton(title: settingsText(line: .providers).render()) {}
                .disabled(true)
            Spacer(minLength: 0)
            // Opens a Viewing once accounts are connected and streams chosen
            // here (#1604); until then no stream is, which disables it.
            ActionButton(title: pickerText(line: .watch).render()) {}
                .disabled(!picker.watch)
        }
    }
}

/// A provider instance's heading row and, until streams can be configured, the
/// line that says there are none.
private struct ProviderStreams: View {
    let provider: PickerState.Provider

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 0) {
                Text(provider.name)
                    .font(.headline)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                if let route = provider.route {
                    Text(route)
                        .font(.caption)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                // Above each feed's column of choices; marked once a feed has
                // one of the instance's streams.
                ForEach(provider.feeds, id: \.self) { feed in
                    Color.clear
                        .frame(width: 48, height: 48)
                        .accessibilityElement()
                        .accessibilityLabel(feed)
                }
            }
            .padding(.leading, 12)
            Text(pickerText(line: .noConfiguredStreams).render())
                .font(.caption)
                .padding(.leading, 24)
        }
    }
}
