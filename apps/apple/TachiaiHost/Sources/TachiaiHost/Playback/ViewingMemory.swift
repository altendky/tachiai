import Foundation
import TachiaiCore

/// What one viewer remembers for the next (Android's `PairOffsetStore`,
/// `ReplayPositionStore` and `ConfiguredSourceStore.saveQuality`): each pair's
/// offset, where each replay was left and each stream's quality.
/// The app's is its `RecordStore`.
public protocol ViewingMemory: Sendable {
    /// The pair's saved offset, for its feeds as A and B.
    func pairOffset(_ pair: PairOffsetIdentity) async throws -> PairOffsetPreference?
    func save(_ offset: PairOffsetPreference, for pair: PairOffsetIdentity) async throws
    /// Where each replay was left, by its key, most recent first.
    func replayPositions() async throws -> [StoredPosition]
    func save(_ positions: [StoredPosition]) async throws
    func forgetReplayPositions(_ keys: [String]) async throws
    /// The stream's saved quality.
    func quality(of stream: ChosenStream) async throws -> QualityDefaults
    /// Saves one kind's, or Auto; gives what is saved then.
    func save(_ request: QualityRequest, _ kind: QualityKind, for stream: ChosenStream) async throws -> QualityDefaults
}

/// The shared model's documents. A saved offset is the user's setting: a
/// record that cannot be read is neither reset nor replaced. Replay positions
/// are a convenience: those that cannot be read are none, and the next save
/// replaces them.
extension RecordStore: ViewingMemory {
    public func pairOffset(_ pair: PairOffsetIdentity) throws -> PairOffsetPreference? {
        guard let record = try read(.pairOffsets) else { return nil }
        return pairOffsetsLookup(offsets: try pairOffsetsFromJson(json: String(decoding: record, as: UTF8.self)), identity: pair)
    }

    public func save(_ offset: PairOffsetPreference, for pair: PairOffsetIdentity) throws {
        try update(.pairOffsets) { stored in
            let saved = try stored.get().map { try pairOffsetsFromJson(json: String(decoding: $0, as: UTF8.self)) }
            let offsets = try pairOffsetsPut(
                offsets: saved ?? PairOffsets(records: [], schemaMinor: 0, extra: []), identity: pair, preference: offset)
            return (Data(try pairOffsetsToJson(offsets: offsets).utf8), ())
        }
    }

    public func replayPositions() -> [StoredPosition] {
        Self.positions(Result { () throws(RecordError) in try read(.replayPositions) }).entries
            .map { StoredPosition(item: $0.key, positionMs: $0.positionMs) }
    }

    public func save(_ positions: [StoredPosition]) throws {
        try change {
            try replayPositionsRecord(
                positions: $0, updates: positions.map { ReplayPositionUpdate(key: $0.item, positionMs: $0.positionMs) })
        }
    }

    public func forgetReplayPositions(_ keys: [String]) throws {
        try change { saved in
            guard saved.entries.contains(where: { keys.contains($0.key) }) else { return nil }
            return try replayPositionsForget(positions: saved, keys: keys)
        }
    }

    private func change(_ change: @Sendable (ReplayPositions) throws -> ReplayPositions?) throws {
        try update(.replayPositions, replacing: true) { stored in
            (try change(Self.positions(stored)).map { Data(try replayPositionsToJson(positions: $0).utf8) }, ())
        }
    }

    private static func positions(_ stored: Result<Data?, RecordError>) -> ReplayPositions {
        replayPositionsRead(json: (try? stored.get()).map { String(decoding: $0, as: UTF8.self) })
    }
}
