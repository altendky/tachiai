import Foundation
import TachiaiCore

/// Find streams: the tabs, the search and the shown listing, below the
/// configured streams (Android's `StreamManagementScreen`).
extension StreamManagement {
    /// The browse list's tab, as Android names it to the core.
    static let browseTab = "@all"

    /// A list Find streams offers.
    public struct Tab: Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        /// What the account's access to it is, for VoiceOver.
        public let access: String
        public let available: Bool
    }

    /// An entry of the shown listing. `result` says what its row shows.
    public struct Listed: Equatable, Sendable, Identifiable {
        public let id: String
        let index: Int
        let entry: FindStreamsEntry
    }

    /// A listed entry's row.
    public struct Result: Equatable, Sendable {
        public let title: String
        public let details: String
        /// Browses what the entry lists, when it lists anything: what that
        /// is, and the row's label for VoiceOver.
        public let action: String?
        public let browse: String
        public let added: Bool
        public let canAdd: Bool
    }

    /// What the end of the shown listing says.
    public struct End: Equatable, Sendable {
        public let text: String
        /// The next page failed; `retry` is offered when that may help.
        public let failed: Bool
        public let retry: Bool
    }

    // MARK: The tabs and the search

    public var tabs: [Tab] {
        let known = session.capabilities != nil
        func tab(_ id: String, _ title: String, _ access: CatalogAccess?) -> Tab {
            let access = known ? access ?? .notVerified : .notVerified
            return Tab(id: id, title: title, access: catalogAccessText(access: access).render(), available: access == .available)
        }
        guard let labels = tabLabels else { return [tab(Self.browseTab, settingsText(line: .browseAll).render(), nil)] }
        return [tab(Self.browseTab, labels.browseTitle, labels.browse)]
            + labels.collections.map { tab($0.id, $0.title, $0.access) }
    }

    /// Nil while search or link results are shown.
    public var selectedTab: String? { session.tab }

    public var canSelectTab: Bool {
        !session.saving && !session.streamsUnreadable && session.streams != nil && session.capabilities != nil
            && session.link == nil
    }

    public var findHelp: String {
        var lines = [settingsText(line: .findStreamsHelp).render()]
        if let capabilities = session.capabilities {
            let lists = [(capabilities.browseTitle, capabilities.browse)] + capabilities.collections.map { ($0.title, $0.access) }
            lines += lists.filter { $0.1 != .available }.map { "\($0.0): \(catalogAccessText(access: $0.1).render())" }
        }
        return lines.joined(separator: "\n\n")
    }

    public var offersSearch: Bool { tabLabels.map { $0.search != .unsupported } ?? false }
    /// The search may be typed.
    public var canTypeSearch: Bool { actions && session.capabilities != nil }
    public func canSearch(_ text: String) -> Bool { canTypeSearch && catalogSearchInput(text: text) != .blank }

    /// Changes whenever a typed search has to be forgotten.
    public var privacy: Int64 { session.privacy }

    // MARK: The listing

    /// Which listing is shown: the page keeps its scroll position under this.
    public var listing: Int64 { session.shown.id }

    /// The listing's heading, when it has one.
    public var heading: String? {
        let shown = session.shown
        if let heading = shown.heading { return heading }
        if let parent = shown.query.parent {
            return catalogChildHeadingText(headingPrefix: children(parent)?.headingPrefix, title: parent.identity).render()
        }
        if shown.query.search != nil { return settingsText(line: .searchResults).render() }
        return shown.backLabel == nil ? nil : settingsText(line: .findStreams).render()
    }

    /// Goes back to the listing this one was opened from.
    public var backLabel: SettingsLine? { session.shown.backLabel }

    /// The listing was read and has nothing.
    public var empty: String? {
        guard !session.loading, session.shown.failure == nil, session.streams != nil, session.shown.entries.isEmpty else { return nil }
        return catalogNoticeText(notice: .noItems).render()
    }

    public var entries: [Listed] {
        session.shown.entries.enumerated().map { index, entry in
            let key = entry.key
            return Listed(
                id: "\(session.shown.id):\(key.provider):\(key.kind):\(key.identity):\(key.intent)", index: index, entry: entry)
        }
    }

    public func result(_ listed: Listed) -> Result {
        let entry = listed.entry
        let streams = session.streams ?? []
        let added = streams.contains { $0.entry.key == entry.key }
        return Result(
            title: entry.title, details: entry.details(), action: childAction(entry.key),
            browse: settingsText(line: .browse(title: entry.title)).render(), added: added,
            canAdd: actions && !added && streams.count < Int(session.setup.maxStreams))
    }

    /// The next page is being read; the rows stay usable.
    public var readingPage: Bool { session.shown.requested != nil }

    public var end: End? {
        switch tail {
        case .failed(let failure, let retry):
            return End(text: Self.text(pageFailure ?? FindStreamsFailure(failure: failure, retryAtMs: nil)), failed: true, retry: retry)
        case .ended(let end): return End(text: catalogPageEndText(end: end).render(), failed: false, retry: false)
        default: return nil
        }
    }

    public var canRetryPage: Bool { actions && due(session.shown.failure) }

    /// The next page's failure, with its time to try again.
    var pageFailure: FindStreamsFailure? {
        session.shown.failure.flatMap { $0.failure == session.shown.pageFailure ? $0 : nil }
    }

    private var tail: CatalogPageTail {
        let shown = session.shown
        return catalogPageTail(
            state: CatalogPageState(
                keys: shown.entries.map(\.key), nextCursor: shown.nextCursor, truncated: shown.truncated, rebuild: nil,
                requested: shown.requested, failed: shown.pageFailure))
    }

    // MARK: What an entry lists

    func children(_ key: CatalogResourceKey) -> FindStreamsChildren? {
        guard key.provider == session.setup.provider else { return nil }
        return session.capabilities?.children.first { $0.kind == key.kind && $0.intent == key.intent }
    }

    /// "Browse videos", for a channel whose videos the account may list.
    func childAction(_ key: CatalogResourceKey) -> String? {
        guard children(key)?.access == .available else { return nil }
        return twitchCatalogLabels().children.first { $0.kind == key.kind && $0.intent.key == key.intent }?.label
    }

    // MARK: Actions

    public func select(tab: String) { apply(.selectTab(tab: tab)) }
    public func search(_ text: String) { if canSearch(text) { apply(.search(text: text)) } }
    public func browse(_ listed: Listed) { if actions { apply(.children(key: listed.entry.key)) } }
    /// Lists what a configured stream lists.
    public func browse(_ row: Row) {
        guard actions, let stream = session.streams?.first(where: { $0.id == row.id }) else { return }
        apply(.children(key: stream.entry.key))
    }
    public func back() { apply(.back) }
    public func add(_ listed: Listed) { apply(.add(entry: listed.entry)) }
    public func retryPage() { apply(.retryPage(nowMs: nowWallMs())) }

    // MARK: The next page

    /// `listed` came on screen; nil is the listing's beginning. The next page
    /// is read once the user is near the listing's end.
    public func appeared(_ listed: Listed?) {
        let index = listed?.index ?? -1
        if let reached, reached.listing == listing, reached.index >= index { return }
        reached = (listing, index)
        readOn()
    }

    func readOn() {
        guard actions, tail == .more, let reached, reached.listing == listing else { return }
        let count = session.shown.entries.count
        let near = count == 0 ? -1 : max(0, count - Int(catalogLimits().nearEndEntries))
        if reached.index >= near { apply(.nearEnd) }
    }
}
