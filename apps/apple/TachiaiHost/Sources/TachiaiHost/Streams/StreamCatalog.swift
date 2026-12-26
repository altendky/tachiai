import Foundation
import TachiaiCore

/// What one provider instance finds, as its page's Find streams session asks
/// for it: its lists, and a link's or configured stream's metadata.
protocol StreamCatalog: Sendable {
    /// Its tabs, and what its entries list.
    nonisolated var labels: CatalogLabels { get }
    /// Its part of the configured streams' help.
    nonisolated var help: SettingsLine { get }

    /// What may be listed now.
    func capabilities() async -> FindStreamsCapabilities
    /// One page of the list `query` asks for; `cursor` is an earlier page's
    /// `nextCursor`.
    func browse(_ query: FindStreamsQuery, cursor: String?) async throws(CatalogRefusal) -> ListingPage
    /// The entry a link names. `connected` is whether metadata can be read.
    func lookup(_ link: String, connected: Bool) async throws(CatalogRefusal) -> FindStreamsEntry
    /// A configured stream's metadata again.
    func refresh(_ key: CatalogResourceKey) async throws(CatalogRefusal) -> RefreshedEntry
    /// How long finished broadcasts' replays are, as far as that can be read.
    func replayLengths(_ keys: [CatalogResourceKey]) async throws(CatalogRefusal) -> [ReplayLength]
}

struct ListingPage: Sendable {
    var entries: [FindStreamsEntry]
    var nextCursor: String?
    /// A parent's provider groups and the one listed.
    var groups: [FindStreamsGroup] = []
    var group: String?
}

/// Why a catalog request gave nothing, as the streams session reads it.
struct CatalogRefusal: Error, Equatable {
    let failure: CatalogPageFailure
    var retryAtMs: Int64?
}

/// The replay lengths read since the app started, the most recently used
/// (Android's `ReplayLengthCache`).
@MainActor
final class ReplayLengths {
    private var known: [CatalogResourceKey: Int64] = [:]
    /// Least recently used first.
    private var order: [CatalogResourceKey] = []

    subscript(_ key: CatalogResourceKey) -> Int64? {
        guard let seconds = known[key] else { return nil }
        use(key)
        return seconds
    }

    func record(_ lengths: [ReplayLength]) {
        for length in lengths {
            known[length.key] = length.seconds
            use(length.key)
        }
        while order.count > Int(replayLengthLimits().cachedLengths) { known[order.removeFirst()] = nil }
    }

    private func use(_ key: CatalogResourceKey) {
        order.removeAll { $0 == key }
        order.append(key)
    }
}

/// A refresh's entry and the fields it did not read, which saving keeps
/// (#1990).
struct RefreshedEntry: Sendable {
    let entry: FindStreamsEntry
    let unread: [FindStreamsField]
}
