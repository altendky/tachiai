import Foundation
import TachiaiCore

/// What the streams screen (Android's `PrototypeSourcePicker`) shows, worked
/// out by the shared core and model.
public struct PickerState: Equatable, Sendable {
    #if DEBUG
    /// The Debug app turns it on to run the channel probe of #1733; tests
    /// leave it off.
    nonisolated(unsafe) public static var probesChannels = false
    #else
    static let probesChannels = false
    #endif

    /// One feed's indicator beside a provider's name, or its checkbox beside
    /// a stream.
    public struct Feed: Equatable, Sendable, Identifiable {
        public let side: FeedSide
        public let selected: Bool
        /// As VoiceOver reads it.
        public let label: String

        public var id: String { side.letter }
    }

    /// A configured stream.
    public struct Stream: Equatable, Sendable, Identifiable {
        let choice: PickerChoice
        public let title: String
        /// The lines below its title.
        public let lines: [String]
        /// It is a series, whose episodes are listed on a page of their own.
        public let episodes: Bool
        /// Each feed's checkbox, A before B.
        public let feeds: [Feed]

        public var id: String { pickerChoiceEncode(choice: choice) }
    }

    /// A provider instance and its streams.
    public struct Provider: Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        /// Its first route's title; nil when the setup could not be read.
        public let route: String?
        /// Each feed's indicator, A before B.
        public let feeds: [Feed]
        public let streams: [Stream]
    }

    /// The saved provider setup, as far as it was read.
    struct Setup {
        /// Nil until it is first read.
        var registry: ProviderRegistry?
        var streams: [FindStreamsStream] = []
        /// The last read succeeded.
        var ready = false
    }

    /// Empty until the saved setup is first read.
    public let providers: [Provider]
    /// The setup was read, which Watch and Providers wait for.
    public let setupReady: Bool
    /// Why the saved setup could not be read.
    private let problem: String?
    /// Why the feeds' choices could not be read or saved.
    private let choices: String?
    /// What holds playback, if something does.
    public let blocked: String?
    /// Recovery options is offered beside it.
    public let recoveryOptions: Bool
    /// The lines below the providers.
    public let status: [String]
    /// Watch is enabled.
    public let watch: Bool
    /// The streams Watch plays, when they are chosen.
    public let chosen: ChosenStreams?

    init(
        _ setup: Setup, assignments: PickerAssignments = PickerAssignments(a: nil, b: nil), choices: String? = nil,
        block: PickerPlaybackBlock = pickerPlaybackBlock(recoveryCode: nil, stopping: false, saving: false),
        live: (FindStreamsStream) -> PickerLiveStatus? = { _ in nil }
    ) {
        setupReady = setup.ready
        self.choices = choices
        blocked = block.line?.render()
        recoveryOptions = block.recoveryOptions
        let instances = setup.registry?.instances ?? []
        providers = instances.compactMap {
            Provider($0, streams: setup.streams, assignments: assignments, showingRoute: setup.ready, live: live)
        }
        problem = setup.registry != nil && !setup.ready ? playbackNoticeText(notice: .setupUnreadable).render() : nil

        let selection = pickerSelection(
            assignments: assignments, streams: setup.streams.map(\.picker),
            instances: instances.compactMap { instance in
                serviceKey(instance.service).map {
                    PickerInstance(id: instance.id, provider: $0, routeChosen: !instance.routes.isEmpty)
                }
            },
            // ABEMA's channels and broadcasts do not play here yet (#1646).
            // A Debug build lets a channel start, to run its probe (#1733).
            capabilities: PickerCapabilities(
                collectionEpisodes: true, abemaEpisodes: true, abemaChannels: Self.probesChannels, abemaSlots: false))
        let failure: PickerSelectionFailure?
        switch selection {
        case .failed(let reason): (failure, chosen) = (reason, nil)
        case .ready(let a, let b):
            func stream(_ feed: PickerFeed?) -> ChosenStream? {
                guard let feed, setup.streams.indices.contains(Int(feed.stream)) else { return nil }
                let stream = setup.streams[Int(feed.stream)]
                guard let instance = instances.first(where: { $0.id == stream.instance }) else { return nil }
                let title = feed.episodeTitle.map { configuredStreamDisplayTitle(resource: feed.resource, title: $0) }
                return ChosenStream(
                    instance: instance.id, provider: instance.names, title: title ?? stream.displayTitle, feed: feed,
                    id: stream.id)
            }
            (failure, chosen) = (nil, ChosenStreams(a: stream(a), b: stream(b)))
        }
        let shown = pickerStatus(
            failure: failure, setupLoaded: setup.registry != nil, setupReady: setup.ready, playbackAvailable: block.playbackAvailable)
        status = pickerStatusLines(status: shown).map { $0.render() }
        watch = shown.watch
    }

    /// The lines below the actions, with the one playback returned with.
    public func messages(playback: String? = nil) -> [String] {
        pickerMessages(setup: problem, playback: playback, choices: choices).map { $0.render() }
    }
}

extension ProviderInstance {
    var names: ProviderDisplayNames { providerDisplayNames(name: customName ?? defaultName, service: service) }

    /// Its names on one line.
    var inlineName: String {
        let names = names
        return providerInlineName(primary: names.primary, provider: names.service)
    }

    /// Its first route's title.
    var routeTitle: String {
        switch routes.first {
        case .system: routeDisplayName(choice: .systemNetwork, savedName: nil)
        case .saved(let route, let nameSnapshot): routeDisplayName(choice: .saved(routeId: route), savedName: nameSnapshot)
        case nil: settingsText(line: .routeChoiceRequired).render()
        }
    }
}

extension PickerAssignments {
    func slot(_ side: FeedSide) -> PickerSlot? { side == .a ? a : b }

    fileprivate func choice(_ side: FeedSide) -> PickerChoice? { slot(side)?.choice }
}

extension PickerState.Provider {
    /// Nil for a service this version does not support, as on Android.
    fileprivate init?(
        _ instance: ProviderInstance, streams all: [FindStreamsStream], assignments: PickerAssignments, showingRoute: Bool,
        live: (FindStreamsStream) -> PickerLiveStatus?
    ) {
        guard serviceTitle(service: instance.service) != nil else { return nil }
        let name = instance.inlineName
        let isDefault = providerIsServiceDefault(id: instance.id, service: instance.service, customName: instance.customName)
        let own = all.filter { $0.instance == instance.id }
        id = instance.id
        self.name = name
        route = showingRoute ? instance.routeTitle : nil
        feeds = FeedSide.both.map { side in
            let chosen = assignments.choice(side)
            let selected = chosen?.instance == instance.id && own.contains { $0.id == chosen?.stream }
            let line: PickerLine = selected
                ? .feedSelected(provider: name, feed: side.letter) : .feedNotSelected(provider: name, feed: side.letter)
            return PickerState.Feed(side: side, selected: selected, label: pickerText(line: line).render())
        }
        streams = own.map { stream in
            let choice = stream.choice
            let title = stream.displayTitle
            let chosen = FeedSide.both.compactMap { side -> PickerChosenEpisode? in
                guard let slot = assignments.slot(side), slot.choice == choice, let episode = slot.episode else { return nil }
                return PickerChosenEpisode(feed: side.letter, title: episode.displayTitle)
            }
            let row = pickerStreamRow(
                resource: stream.entry.key, episodesListed: true, chosen: chosen, live: live(stream),
                availability: stream.entry.availability)
            return PickerState.Stream(
                choice: choice, title: title, lines: row.lines.map { $0.render() }, episodes: row.episodes,
                feeds: FeedSide.both.map { side in
                    let line: PickerLine = isDefault
                        ? .assign(title: title, feed: side.letter) : .assignUsing(title: title, provider: name, feed: side.letter)
                    return PickerState.Feed(
                        side: side, selected: assignments.choice(side) == choice, label: pickerText(line: line).render())
                })
        }
    }
}
