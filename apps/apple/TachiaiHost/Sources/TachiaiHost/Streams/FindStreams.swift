import Foundation
import TachiaiCore

/// Find streams: the tabs, the search and the shown listing, below the
/// configured streams (Android's `StreamManagementScreen`).
extension StreamManagement {
    /// The browse list's tab, as Android names it to the core.
    static let browseTab = "@all"

    /// A list Find streams offers, or a group of one.
    public struct Tab: Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        /// What the account's access to a list is, for VoiceOver.
        public let access: String
        public let available: Bool
    }

    /// An entry of the shown listing. `result` says what its row shows.
    public struct Listed: Equatable, Sendable, Identifiable {
        public let id: String
        let listing: Int64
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

    // MARK: The listings

    /// The listing the last of the page's steps shows.
    public var shown: FindStreamsListing { session.shown }

    /// How many listings Back returns through before it leaves the page.
    public var steps: Int { session.parents.count }

    /// The listing of one of the page's steps: 0 is the page's own, and each
    /// further one was opened from the one before it. A step that Back has
    /// left keeps its listing while it goes off screen.
    public func listing(at step: Int) -> FindStreamsListing {
        if step < steps { return session.parents[step] }
        return step == steps ? shown : left ?? shown
    }

    /// A listing's heading, when it has one.
    public func heading(_ shown: FindStreamsListing) -> String? {
        if let heading = shown.heading {
            // Only the parent's title in it is provider text.
            guard let title = shown.title, let parent = shown.query.parent, heading.hasSuffix(title) else { return heading }
            return String(heading.dropLast(title.count)) + providerTitle(title, of: parent)
        }
        if let parent = shown.query.parent {
            return catalogChildHeadingText(headingPrefix: children(parent)?.headingPrefix, title: parent.identity).render()
        }
        if shown.query.search != nil { return settingsText(line: .searchResults).render() }
        return shown.backLabel == nil ? nil : settingsText(line: .findStreams).render()
    }

    /// The listing was read and has nothing.
    public func empty(_ shown: FindStreamsListing) -> String? {
        guard !session.loading, shown.failure == nil, session.streams != nil, shown.entries.isEmpty else { return nil }
        return catalogNoticeText(notice: .noItems).render()
    }

    public func entries(_ shown: FindStreamsListing) -> [Listed] {
        shown.entries.enumerated().map { index, entry in
            let key = entry.key
            return Listed(
                id: "\(shown.id):\(key.provider):\(key.kind):\(key.identity):\(key.intent)", listing: shown.id, index: index,
                entry: entry)
        }
    }

    public func result(_ listed: Listed) -> Result {
        let entry = listed.entry
        let streams = session.streams ?? []
        let added = streams.contains { $0.entry.key == entry.key }
        let title = providerTitle(entry.title, of: entry.key, in: browsed(listing(listed.listing)))
        return Result(
            title: title, details: entry.details(nowMs: nowWallMs()), action: childAction(entry.key),
            browse: settingsText(line: .browse(title: title)).render(), added: added,
            canAdd: actions && !added && streams.count < Int(session.setup.maxStreams))
    }

    /// The next page is being read; the rows stay usable.
    public var readingPage: Bool { session.shown.requested != nil }

    public func end(_ shown: FindStreamsListing) -> End? {
        switch tail(shown) {
        case .failed(let failure, let retry):
            return End(text: Self.text(pageFailure(shown) ?? FindStreamsFailure(failure: failure, retryAtMs: nil)), failed: true, retry: retry)
        case .ended(let end): return End(text: catalogPageEndText(end: end).render(), failed: false, retry: false)
        default: return nil
        }
    }

    public var canRetryPage: Bool { actions && due(session.shown.failure) }

    /// The next page's failure, with its time to try again.
    func pageFailure(_ shown: FindStreamsListing) -> FindStreamsFailure? {
        shown.failure.flatMap { $0.failure == shown.pageFailure ? $0 : nil }
    }

    /// A parent's provider groups, as tabs. `shown.group` is the selected one.
    public func groups(_ shown: FindStreamsListing) -> [Tab] {
        guard shown.query.parent != nil else { return [] }
        let source = browsed(shown)
        return shown.groups.map { Tab(id: $0.id, title: providerText($0.title, source), access: "", available: true) }
    }

    /// A browsed parent's groups and children are its stream's text (#1771).
    private func browsed(_ shown: FindStreamsListing) -> ProviderTextSource {
        textSource.forStream(shown.title, shown.query.parent?.identity)
    }

    /// The listing an entry is from: the shown one, one of its parents, or
    /// the one Back left.
    private func listing(_ id: Int64) -> FindStreamsListing {
        ([session.shown] + session.parents + [left].compactMap { $0 }).first { $0.id == id } ?? session.shown
    }

    public var canSelectGroup: Bool { !session.saving && !session.streamsUnreadable && session.streams != nil && session.link == nil }

    private func tail(_ shown: FindStreamsListing) -> CatalogPageTail {
        catalogPageTail(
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
        return catalog.labels.children.first { $0.kind == key.kind && $0.intent.key == key.intent }?.label
    }

    // MARK: Actions

    public func select(tab: String) { apply(.selectTab(tab: tab)) }
    public func select(group: String) { if canSelectGroup { apply(.childGroup(group: group)) } }
    public func search(_ text: String) { if canSearch(text) { apply(.search(text: text)) } }
    public func browse(_ listed: Listed) { if actions { apply(.children(key: listed.entry.key)) } }
    /// Lists what a configured stream lists.
    public func browse(_ row: Row) {
        guard actions, let stream = session.streams?.first(where: { $0.id == row.id }) else { return }
        apply(.children(key: stream.entry.key))
    }
    /// Returns to the listing the shown one was opened from.
    public func back() { apply(.back) }
    /// The user left every step after `step`.
    public func back(to step: Int) {
        for _ in 0..<max(0, steps - step) { back() }
    }
    public func add(_ listed: Listed) { apply(.add(entry: listed.entry)) }
    public func retryPage() { apply(.retryPage(nowMs: nowWallMs())) }

    // MARK: The next page

    /// The beginning of a listing came on screen. The next page is read once
    /// the user is near the listing's end.
    public func appeared(_ shown: FindStreamsListing) { appeared(shown.id, -1) }
    /// `listed` came on screen.
    public func appeared(_ listed: Listed) { appeared(listed.listing, listed.index) }

    private func appeared(_ listing: Int64, _ index: Int) {
        if let reached = reached[listing], reached >= index { return }
        reached[listing] = index
        readOn()
    }

    func readOn() {
        guard actions, tail(shown) == .more, let reached = reached[shown.id] else { return }
        let count = shown.entries.count
        let near = count == 0 ? -1 : max(0, count - Int(catalogLimits().nearEndEntries))
        if reached >= near { apply(.nearEnd) }
    }
}
