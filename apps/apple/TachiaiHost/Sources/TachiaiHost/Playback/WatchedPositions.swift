import TachiaiCore

/// Where each of a viewer's replays was left, read as it opens and saved while
/// it plays (Android's `ReplayPositionSaver` and the owner around it). What is
/// remembered, resumed and written is the core's.
@MainActor
final class WatchedPositions {
    /// Where each replay is resumed once, after they were read.
    private(set) var saved: [FeedSide: Int64] = [:]

    private let keys: [FeedSide: String]
    private let memory: (any ViewingMemory)?
    private var loading = false
    private var saver: ReplayPositionSaverState
    /// The writes asked for so far, one after the other.
    private(set) var writes: Task<Void, Never>?

    init(_ streams: ChosenStreams, memory: (any ViewingMemory)?, nowMs: Int64) {
        let found = replayPositionKeys(slots: FeedSide.both.map { streams[$0]?.item })
        var keys: [FeedSide: String] = [:]
        for (side, key) in zip(FeedSide.both, found) { keys[side] = key }
        self.keys = keys
        self.memory = memory
        saver = replayPositionSaverStart(startMs: nowMs, intervalMs: timingConstants().replayPositionSaveIntervalMs)
    }

    /// Reads them, which the replays wait for, and then calls `loaded`.
    func load(_ loaded: @escaping @MainActor () -> Void) {
        guard let memory, !keys.isEmpty else { return }
        loading = true
        Task { [weak self] in
            let stored = (try? await memory.replayPositions()) ?? []
            self?.found(stored)
            loaded()
        }
    }

    private func found(_ stored: [StoredPosition]) {
        loading = false
        let own = stored.filter { keys.values.contains($0.item) }
        for (side, key) in keys { saved[side] = own.first { $0.item == key }?.positionMs }
        apply(.seed(positions: own))
    }

    /// The feed's position is still read.
    func loading(_ side: FeedSide) -> Bool { loading && keys[side] != nil }

    /// The feed was prepared: a later retry resumes where it then is.
    func resumed(_ side: FeedSide) { saved[side] = nil }

    /// Writes where the replays are now, when that is due or `force`d.
    func save(_ positions: [FeedSide: Int64], nowMs: Int64, force: Bool) {
        var current: [StoredPosition] = []
        for side in FeedSide.both {
            guard let key = keys[side], let position = positions[side] else { continue }
            current.removeAll { $0.item == key }
            current.append(StoredPosition(item: key, positionMs: position))
        }
        guard !current.isEmpty else { return }
        let due = apply(.due(nowMs: nowMs, current: current, force: force))
        if !due.isEmpty { write { try await $0.save(due) } }
    }

    /// Start over and Play again begin from the start, also the next time.
    func forget(_ sides: [FeedSide]) {
        for side in sides { saved[side] = nil }
        let forgotten = Array(Set(sides.compactMap { keys[$0] }))
        guard !forgotten.isEmpty else { return }
        apply(.forget(items: forgotten))
        write { try await $0.forgetReplayPositions(forgotten) }
    }

    @discardableResult
    private func apply(_ event: ReplayPositionSaverEvent) -> [StoredPosition] {
        let update = replayPositionSaverApply(state: saver, events: [event])
        saver = update.state
        return update.outcomes.first ?? []
    }

    private func write(_ change: @escaping @Sendable (any ViewingMemory) async throws -> Void) {
        guard let memory else { return }
        let earlier = writes
        writes = Task {
            await earlier?.value
            try? await change(memory)
        }
    }
}
