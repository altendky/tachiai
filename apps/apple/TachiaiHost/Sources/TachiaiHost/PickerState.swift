import Foundation
import TachiaiCore

/// What the streams screen (Android's `PrototypeSourcePicker`) shows, worked
/// out by the shared core and model. Configured streams and the feeds' choices
/// are not read yet (#1604), so no feed has a stream.
public struct PickerState: Equatable, Sendable {
    /// A provider instance and its streams' heading row.
    public struct Provider: Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        /// Its first route's title; nil when the setup could not be read.
        public let route: String?
        /// Each feed's indicator, A before B, as VoiceOver reads it.
        public let feeds: [String]
    }

    /// The saved provider setup, as far as it was read.
    enum Setup {
        case loading
        case ready(ProviderRegistry)
        case unreadable
    }

    /// Empty until the saved setup is first read.
    public let providers: [Provider]
    /// The setup was read, which Watch waits for.
    let setupReady: Bool
    /// Why the saved setup could not be read.
    private let problem: String?
    /// The lines below the providers.
    public let status: [String]
    /// Watch is enabled.
    public let watch: Bool

    /// Before the saved setup is first read.
    public static let loading = PickerState(.loading)

    /// Reads the saved setup. The model's default instances, which are not
    /// written, stand in for one that was never saved.
    public static func read(from store: RecordStore) async -> PickerState {
        do {
            guard let record = try await store.read(.providerRegistry) else {
                return PickerState(.ready(providerRegistryUncommittedDefault()))
            }
            return PickerState(.ready(try providerRegistryFromJson(json: record)))
        } catch {
            return PickerState(.unreadable)
        }
    }

    init(_ setup: Setup) {
        let registry: ProviderRegistry?
        switch setup {
        case .loading: (registry, setupReady) = (nil, false)
        case .ready(let saved): (registry, setupReady) = (saved, true)
        // Android lists the default instances below the message too.
        case .unreadable: (registry, setupReady) = (providerRegistryUncommittedDefault(), false)
        }
        let routes = setupReady
        providers = (registry?.instances ?? []).compactMap { Provider($0, showingRoute: routes) }

        let unreadable = registry != nil && !setupReady
        problem = unreadable ? playbackNoticeText(notice: .setupUnreadable).render() : nil

        let selection = pickerSelection(
            assignments: PickerAssignments(a: nil, b: nil), streams: [], instances: [],
            capabilities: PickerCapabilities(collectionEpisodes: false, abemaEpisodes: false, abemaChannels: false, abemaSlots: false))
        let failure: PickerSelectionFailure? = if case .failed(let reason) = selection { reason } else { nil }
        let shown = pickerStatus(failure: failure, setupLoaded: registry != nil, setupReady: setupReady, playbackAvailable: true)
        status = pickerStatusLines(status: shown).map { $0.render() }
        watch = shown.watch
    }

    /// The lines below the actions, with the one playback returned with.
    public func messages(playback: String? = nil) -> [String] {
        pickerMessages(setup: problem, playback: playback, choices: nil).map { $0.render() }
    }
}

extension PickerState.Provider {
    /// Nil for a service this version does not support, as on Android.
    fileprivate init?(_ instance: ProviderInstance, showingRoute: Bool) {
        guard serviceTitle(service: instance.service) != nil else { return nil }
        let names = providerDisplayNames(name: instance.customName ?? instance.defaultName, service: instance.service)
        let name = providerInlineName(primary: names.primary, provider: names.service)
        id = instance.id
        self.name = name
        route = if !showingRoute {
            nil
        } else if let first = instance.routes.first {
            switch first {
            case .system: routeDisplayName(choice: .systemNetwork, savedName: nil)
            case .saved(let route, let nameSnapshot): routeDisplayName(choice: .saved(routeId: route), savedName: nameSnapshot)
            }
        } else {
            settingsText(line: .routeChoiceRequired).render()
        }
        feeds = ["A", "B"].map { pickerText(line: .feedNotSelected(provider: name, feed: $0)).render() }
    }
}
