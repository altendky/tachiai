import Foundation
import TachiaiCore

extension RecordStore {
    /// The saved provider setup. The model's default instances, which are not
    /// written, stand in for one that was never saved.
    func providers() throws -> ProviderRegistry {
        guard let record = try read(.providerRegistry) else { return providerRegistryUncommittedDefault() }
        return try providerRegistryFromJson(json: record)
    }

    /// The streams chosen for the feeds, or nil when none were saved.
    func selection() throws -> ViewerSelection? {
        try read(.viewerSelection).map { try viewerSelectionFromJson(json: $0) }
    }

    /// Saves the feeds' choices; what a newer version added to the document
    /// is kept.
    func save(_ assignments: PickerAssignments) throws {
        try update(.viewerSelection) { stored in
            let previous = try stored.get().map { try viewerSelectionFromJson(json: $0) }
            let saved = viewerSelectionAssignBoth(
                previous: previous, a: assignments.a.map(FeedChoice.init), b: assignments.b.map(FeedChoice.init))
            return (try viewerSelectionToJson(selection: saved), ())
        }
    }
}

/// One provider instance's configured streams: the shared model's document in
/// its encrypted record, changed only by the model's functions (Android's
/// `ConfiguredSourceStore`).
struct ConfiguredStreamStore: Sendable {
    let instance: String
    let service: Service
    let records: RecordStore

    init(_ instance: ProviderInstance, records: RecordStore) {
        self.init(instance: instance.id, service: instance.service, records: records)
    }

    init(instance: String, service: Service, records: RecordStore) {
        self.instance = instance
        self.service = service
        self.records = records
    }

    func read() async throws -> StreamList {
        try Self.list(try await records.read(.streamList(instance)), instance: instance, service: service)
    }

    /// Makes one change the streams session asked for, and returns the saved
    /// list. `replayLength` is the broadcast's that it adds or refreshes.
    func write(_ write: FindStreamsWrite, replayLength: Int64? = nil) async throws -> StreamList {
        try await update { list in
            let changed = try Self.change(list, write, replayLength)
            return (changed, changed)
        }
    }

    /// Saves real replay lengths with the broadcasts that lack one.
    func record(_ lengths: [ReplayLength]) async throws -> StreamList {
        try await update { list in
            let changed = streamListRecordReplayLengths(
                list: list, lengths: lengths.map { StreamReplayLength(resource: Resource($0.key), seconds: $0.seconds) }) ?? list
            return (changed, changed)
        }
    }

    /// The stored streams with the provider-data store's newer reads, by the
    /// shared model's rule (#1995), to save; nil when none changes, and for a
    /// list never stored, which stays unwritten.
    func withProviderData(_ stored: Data?, _ data: ProviderDataStore) throws -> StreamList? {
        guard let stored else { return nil }
        return streamListMergeProviderData(list: try Self.list(stored, instance: instance, service: service), store: data)
    }

    /// The shown streams with the store's newer reads by the same rule, for
    /// rows already on screen; nil when none changes. Nothing is read or
    /// written.
    func withProviderData(_ shown: [FindStreamsStream], _ data: ProviderDataStore) -> [FindStreamsStream]? {
        let streams = shown.map {
            ConfiguredStream(
                id: $0.id, $0.entry, $0.replayLengthSeconds, quality: QualityPreference(video: nil, audio: nil), extra: [])
        }
        return streamListMergeProviderData(
            list: StreamList(instance: instance, provider: service, streams: streams, schemaMinor: 0, extra: []), store: data
        )?.shown
    }

    /// Saves what `change` makes of the list, with what else it gives.
    func update<Given: Sendable>(_ change: @Sendable (StreamList) throws -> (StreamList, Given)) async throws -> Given {
        try await records.update(.streamList(instance)) { [instance, service] stored in
            let (changed, given) = try change(Self.list(stored.get(), instance: instance, service: service))
            return (try streamListToJson(list: changed), given)
        }
    }

    private static func list(_ content: Data?, instance: String, service: Service) throws -> StreamList {
        guard let content else { return try streamListNew(instance: instance, provider: service) }
        return try streamListFromJson(json: content, instance: instance, provider: service)
    }

    private static func change(_ list: StreamList, _ write: FindStreamsWrite, _ replayLength: Int64?) throws -> StreamList {
        switch write {
        case .add(let entry):
            let added = ConfiguredStream(
                id: UUID().uuidString.lowercased(), entry, replayLength, quality: QualityPreference(video: nil, audio: nil), extra: [])
            return try streamListAdd(list: list, stream: added)
        case .remove(let id): return try streamListRemove(list: list, id: id)
        case .move(let id, let delta): return try streamListMove(list: list, id: id, delta: Int64(delta))
        case .reorder(let ids): return try streamListReorderShown(list: list, order: ids)
        case .refresh(let id, let entry, let unread):
            guard let stored = list.streams.first(where: { $0.id == id }) else { return list }
            return try streamListRefresh(
                list: list, entry: ConfiguredStream(id: id, entry, replayLength, quality: stored.quality, extra: stored.extra),
                unread: unread.map(StreamField.init))
        }
    }
}

extension StreamList {
    /// The streams this version can show; the document keeps the others.
    var shown: [FindStreamsStream] {
        guard let provider = serviceKey(provider) else { return [] }
        return streams.compactMap { stream in
            guard let intent = stream.resource.intent.key else { return nil }
            return FindStreamsStream(
                id: stream.id, instance: instance,
                entry: FindStreamsEntry(
                    key: CatalogResourceKey(
                        provider: provider, kind: stream.resource.kind, identity: stream.resource.identity, intent: intent),
                    title: stream.title, availability: StreamAvailability(stream.availability),
                    scheduledStartMs: stream.scheduledStartMs, durationSeconds: stream.durationSeconds, broadcastTimes: nil),
                replayLengthSeconds: stream.replayLengthSeconds)
        }
    }
}

extension FindStreamsEntry {
    /// The entry as the model's provider-data entry of `instance` (#1995);
    /// the model decides what a listing or a refresh read of it. Nil for a
    /// provider the model does not know.
    func providerData(_ instance: String) -> ProviderDataEntry? {
        guard let service = serviceFromToken(token: key.provider) else { return nil }
        return ProviderDataEntry(
            instance: instance, service: service, resource: Resource(key), title: title,
            availability: Availability(availability), scheduledStartMs: scheduledStartMs, durationSeconds: durationSeconds,
            broadcastTimes: broadcastTimes)
    }
}

extension FindStreamsStream {
    /// Its title on every page, the core's for one Tachiai made itself.
    var displayTitle: String { configuredStreamDisplayTitle(resource: entry.key, title: entry.title) }

    var picker: PickerStream {
        PickerStream(id: id, instance: instance, resource: entry.key, availability: entry.availability)
    }
}

/// The provider as the core's catalog names it; nil for one this version does
/// not support.
func serviceKey(_ service: Service) -> String? {
    switch service {
    case .abema: "abema"
    case .twitch: "twitch"
    case .unsupported: nil
    }
}

// MARK: The core's catalog records and the model's documents

extension Intent {
    fileprivate var key: String? {
        switch self {
        case .channel: "CHANNEL"
        case .broadcast: "BROADCAST"
        case .video: "VIDEO"
        case .collection: "COLLECTION"
        case .unsupported: nil
        }
    }

    fileprivate init(key: String) {
        switch key {
        case "CHANNEL": self = .channel
        case "BROADCAST": self = .broadcast
        case "VIDEO": self = .video
        case "COLLECTION": self = .collection
        default: self = .unsupported(token: key)
        }
    }
}

extension Resource {
    init(_ key: CatalogResourceKey) {
        self.init(kind: key.kind, identity: key.identity, intent: Intent(key: key.intent))
    }

    func key(provider: String) -> CatalogResourceKey? {
        intent.key.map { CatalogResourceKey(provider: provider, kind: kind, identity: identity, intent: $0) }
    }
}

extension ConfiguredStream {
    fileprivate init(id: String, _ entry: FindStreamsEntry, _ replayLength: Int64?, quality: QualityPreference, extra: [ExtraField]) {
        self.init(
            id: id, resource: Resource(entry.key), title: entry.title, availability: Availability(entry.availability),
            scheduledStartMs: entry.scheduledStartMs, durationSeconds: entry.durationSeconds, replayLengthSeconds: replayLength,
            quality: quality, extra: extra)
    }
}

extension Availability {
    fileprivate init(_ availability: StreamAvailability) {
        self = switch availability {
        case .unknown: .unknown
        case .upcoming: .upcoming
        case .live: .live
        case .offline: .offline
        case .available: .available
        case .expired: .expired
        case .unavailable: .unavailable
        }
    }
}

extension StreamAvailability {
    fileprivate init(_ availability: Availability) {
        self = switch availability {
        case .unknown: .unknown
        case .upcoming: .upcoming
        case .live: .live
        case .offline: .offline
        case .available: .available
        case .expired: .expired
        case .unavailable: .unavailable
        }
    }
}

// MARK: The feeds' choices

extension FeedChoice {
    fileprivate init(_ slot: PickerSlot) {
        self.init(
            stream: slot.choice.stream, instance: slot.choice.instance,
            episode: slot.episode.map(EpisodeChoice.init))
    }
}

extension EpisodeChoice {
    init(_ episode: PickerEpisode) {
        self.init(
            provider: episode.collection.provider, collection: Resource(episode.collection), episode: Resource(episode.episode),
            title: episode.title)
    }
}

extension PickerAssignments {
    init(_ selection: ViewerSelection) {
        self.init(a: selection.a.map(PickerSlot.init), b: selection.b.map(PickerSlot.init))
    }
}

extension PickerSlot {
    fileprivate init(_ choice: FeedChoice) {
        let episode = choice.episode.flatMap { chosen -> PickerEpisode? in
            guard let collection = chosen.collection.key(provider: chosen.provider),
                let episode = chosen.episode.key(provider: chosen.provider)
            else { return nil }
            return PickerEpisode(collection: collection, episode: episode, title: chosen.title)
        }
        self.init(choice: PickerChoice(stream: choice.stream, instance: choice.instance), episode: episode)
    }
}

extension StreamField {
    /// The model's name for a field a refresh did not read (#1990).
    init(_ field: FindStreamsField) {
        switch field {
        case .availability: self = .availability
        case .scheduledStart: self = .scheduledStart
        case .duration: self = .duration
        }
    }
}
