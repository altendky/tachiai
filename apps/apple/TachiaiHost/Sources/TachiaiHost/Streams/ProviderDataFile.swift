import Foundation
import Observation
import TachiaiCore

/// What Tachiai last read from providers, with when each field was read
/// (#1995; Android's `ProviderDataFile`): the shared model's provider-data
/// document in one encrypted record beside the app's other records, in the App
/// Group. The model merges, prunes and encodes; this only loads, saves and
/// publishes. Like replay positions it is a cache: an unreadable record loads
/// as empty and the next save replaces it. The app and its Share extension
/// read providers in separate processes, so each merge holds the records' lock
/// from its read to the streams' write. `state` is this process's latest load
/// or merge, which pages observe; one load or merge runs at a time, in the
/// order asked.
@MainActor
@Observable
final class ProviderDataFile {
    private(set) var state: ProviderDataStore = providerDataNew()

    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    /// The loads and merges asked for so far, one after the other.
    @ObservationIgnored private var queue: Task<Void, Never>?

    init(records: RecordStore, wallMs: @escaping @Sendable () -> Int64) {
        self.records = records
        self.wallMs = wallMs
    }

    /// The stored records without those unread for 30 days, published.
    /// Nothing is written.
    func load() async {
        await queued { [records, wallMs] in
            let stored = try? await records.read(.providerData)
            return providerDataPrune(store: Self.store(stored), nowMs: wallMs())
        }
    }

    /// Merges reads by the model's one rule (which also prunes), saves the
    /// result and then `streams` with the result's newer reads, under the one
    /// lock, so that the stored streams take exactly this store's reads and
    /// never an older one's, and publishes it. The model refuses a batch
    /// holding an invalid read, and a failed read or write changes nothing
    /// shown.
    func merge(_ reads: [ProviderDataRead], into streams: ConfiguredStreamStore) async {
        guard !reads.isEmpty else { return }
        await queued { [records, wallMs] in
            let nowMs = wallMs()
            return try await records.update(
                .providerData, replacing: true,
                { stored -> (Data?, ProviderDataStore) in
                    let merged = try providerDataMerge(store: Self.store(try? stored.get()), reads: reads, nowMs: nowMs)
                    return (Data(try providerDataToJson(store: merged).utf8), merged)
                }, then: .streamList(streams.instance)
            ) { stored, merged -> (Data?, ProviderDataStore) in
                // Streams that cannot be read stay as they are.
                guard let saved = try? streams.withProviderData(stored.get(), merged) else { return (nil, merged) }
                return (try streamListToJson(list: saved), merged)
            }
        }
    }

    /// Runs `work` after the loads and merges before it, and publishes what
    /// it gives. Nothing is published when it fails.
    private func queued(_ work: @escaping @Sendable () async throws -> ProviderDataStore) async {
        let earlier = queue
        let task = Task {
            await earlier?.value
            if let found = try? await work() { state = found }
        }
        queue = task
        await task.value
    }

    private nonisolated static func store(_ stored: Data?) -> ProviderDataStore {
        providerDataLoad(json: stored.map { String(decoding: $0, as: UTF8.self) })
    }
}
