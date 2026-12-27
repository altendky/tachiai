import Foundation
import TachiaiCore

/// What a guest finds on ABEMA: its channels, their programs, the schedule, a
/// search and a series' episodes (Android's ABEMA catalogs), and the saved
/// account's My List and History (#1838). The core builds every request,
/// reads every answer and says when a list goes on; this keeps the shown
/// list's continuation in memory.
actor AbemaListings: StreamCatalog {
    private enum Step {
        /// A list that was read whole, and where its next page begins.
        case channels([FindStreamsEntry], from: Int32)
        case schedule([FindStreamsEntry], from: Int32)
        case search(AbemaSearchPosition)
        case series(AbemaSeriesRequest, seen: [CatalogResourceKey], groups: [FindStreamsGroup])
        /// ABEMA's own continuation of the account's list.
        case account(AbemaCollection, next: String)
    }

    /// Used once, by the list it continues. Another list replaces it, as the
    /// session expects.
    private struct Continuation {
        let handle: String
        let query: FindStreamsQuery
        let step: Step
    }

    private static let schedule = "schedule"

    nonisolated let labels = abemaCatalogLabels()
    nonisolated let help = SettingsLine.abemaCatalogHelp

    private let guests: AbemaGuests
    private let channels: AbemaChannels
    /// No route of the provider works.
    private let refused: Bool
    /// The account's own lists; without them they are not verified.
    private let lists: AbemaAccountLists?
    private var continuation: Continuation?

    init(guests: AbemaGuests, channels: AbemaChannels, refused: Bool, lists: AbemaAccountLists? = nil) {
        self.guests = guests
        self.channels = channels
        self.refused = refused
        self.lists = lists
    }

    /// Everything, and the account's own lists as far as the saved account
    /// allows them (#1838). Nothing while no route works.
    func capabilities() async -> FindStreamsCapabilities {
        let access = refused ? CatalogAccess.notVerified : .available
        var collections: [FindStreamsCollection] = []
        for tab in labels.collections {
            var listed = tab.id == Self.schedule ? access : .notVerified
            if !refused, let lists, let collection = abemaCollectionOf(collectionId: tab.id) {
                listed = await lists.access(collection)
            }
            collections.append(FindStreamsCollection(id: tab.id, title: tab.title, access: listed))
        }
        return FindStreamsCapabilities(
            browse: access, search: access, lookup: access, refresh: access,
            collections: collections,
            children: labels.children.map {
                FindStreamsChildren(kind: $0.kind, intent: $0.intent.key, access: access, headingPrefix: $0.headingPrefix)
            },
            browseTitle: labels.browseTitle, initialCollection: labels.initialCollection)
    }

    // MARK: Lists

    func browse(_ query: FindStreamsQuery, cursor: String?) async throws(CatalogRefusal) -> ListingPage {
        let previous = continuation
        continuation = nil
        var step: Step?
        if let cursor {
            guard let previous, previous.handle == cursor, previous.query == query else { throw CatalogRefusal(failure: .invalidInput) }
            step = previous.step
        }
        if let collection = query.collection.flatMap({ abemaCollectionOf(collectionId: $0) }) {
            try allowed(.accessRequired)
            return try await accountList(collection, query, step)
        }
        let started = await channels.take()
        try allowed(.accessRequired)
        if let parent = query.parent {
            if parent.kind == "channel", parent.intent == CatalogEntryIntent.channel.key { return try await schedule(query, step) }
            if abemaSeriesParent(resource: parent) != nil { return try await series(parent, query, step) }
        } else if let text = query.search {
            return try await search(text, query, step)
        } else if query.collection == Self.schedule {
            return try await schedule(query, step)
        }
        if let refused = abemaChannelBrowseRefusal(collectionId: query.collection, parent: query.parent != nil) {
            throw CatalogRefusal(failure: refused)
        }
        return try await channels(query, step, started)
    }

    private func page(
        _ entries: [FindStreamsEntry], _ query: FindStreamsQuery, next: Step?, groups: [FindStreamsGroup] = [], group: String? = nil
    ) -> ListingPage {
        // A read that was stopped has no reader, and a newer one's place to keep.
        if !Task.isCancelled { continuation = next.map { Continuation(handle: UUID().uuidString, query: query, step: $0) } }
        return ListingPage(entries: entries, nextCursor: continuation?.handle, groups: groups, group: group)
    }

    private func channels(
        _ query: FindStreamsQuery, _ step: Step?, _ started: [AbemaChannel]?
    ) async throws(CatalogRefusal) -> ListingPage {
        let (all, from): ([FindStreamsEntry], Int32)
        if case .channels(let read, let next)? = step {
            (all, from) = (read, next)
        } else if let started {
            (all, from) = (started.map(Self.entry), 0)
        } else {
            (all, from) = (try await channelList(), 0)
        }
        guard let page = abemaChannelPage(offset: from, total: Int32(all.count)) else { throw CatalogRefusal(failure: .temporary) }
        return self.page(Array(all[Int(from)..<Int(page.end)]), query, next: page.more ? .channels(all, from: page.end) : nil)
    }

    /// The account's My List or History, a page at a time (#1838).
    private func accountList(
        _ collection: AbemaCollection, _ query: FindStreamsQuery, _ step: Step?
    ) async throws(CatalogRefusal) -> ListingPage {
        if let refusal = abemaCollectionBrowseRefusal(search: query.search != nil, parent: query.parent != nil) {
            throw CatalogRefusal(failure: refusal)
        }
        guard let lists else { throw CatalogRefusal(failure: .notVerified) }
        var next: String?
        if let step {
            guard case .account(collection, let saved) = step else { throw CatalogRefusal(failure: .invalidInput) }
            next = saved
        }
        let read = try await lists.page(collection, next: next)
        let entries = read.entries.map { Self.entry($0.kind, $0.identity, CatalogEntryIntent($0.intent), title: $0.title) }
        return page(entries, query, next: read.next.map { .account(collection, next: $0) })
    }

    /// Every channel's programs, or one channel's.
    private func schedule(_ query: FindStreamsQuery, _ step: Step?) async throws(CatalogRefusal) -> ListingPage {
        let (slots, from): ([FindStreamsEntry], Int32)
        if case .schedule(let read, let next)? = step {
            (slots, from) = (read, next)
        } else {
            let channel = query.parent?.identity
            if let channel, !abemaIdentityValid(kind: .channel, id: channel) { throw CatalogRefusal(failure: .invalidInput) }
            let read = try await guests.read(AbemaMetadataScope(.fetchSchedule)) { run in
                try await run.get(.timetable) { try abemaTimetable(bodyText: $0, channelId: channel) }
            }
            slots = read.slots.map {
                Self.slot($0.channelId, $0.slotId, title: $0.title, seconds: $0.durationSeconds, startAt: $0.startAt, endAt: $0.endAt)
            }
            from = 0
        }
        guard let page = abemaSchedulePage(offset: from, total: Int32(slots.count)) else { throw CatalogRefusal(failure: .temporary) }
        return self.page(Array(slots[Int(from)..<Int(page.end)]), query, next: page.more ? .schedule(slots, from: page.end) : nil)
    }

    private func search(_ text: String, _ query: FindStreamsQuery, _ step: Step?) async throws(CatalogRefusal) -> ListingPage {
        var position: AbemaSearchPosition?
        if case .search(let next)? = step { position = next }
        let module: String?
        let offset: Int32
        switch abemaSearchRequest(position: position) {
        case .summary: (module, offset) = (nil, 0)
        case .group(let id, let from): (module, offset) = (id, from)
        case .refused: throw CatalogRefusal(failure: .temporary)
        }
        let scope = AbemaMetadataScope(
            .fetchSearch, search: AbemaMetadataSearch(query: text, moduleId: module, offset: offset))
        let modules = try await guests.read(scope) { run in
            try await run.get(.search(query: text, moduleId: module, offset: offset)) {
                try abemaSearchModules(bodyText: $0, moduleId: module)
            }
        }
        var found: [FindStreamsEntry] = []
        var groups: [AbemaSearchGroup] = []
        for module in modules {
            var rows: [CatalogResourceKey] = []
            for entry in module.entries {
                guard let intent = abemaSearchIntent(kind: entry.kind, identity: entry.id) else {
                    throw CatalogRefusal(failure: .temporary)
                }
                let listed = Self.entry(entry.kind, entry.id, CatalogEntryIntent(intent), title: entry.title)
                found.append(listed)
                rows.append(listed.key)
            }
            groups.append(AbemaSearchGroup(id: module.id, total: module.total, rows: rows))
        }
        guard case .listed(let rows, let next) = abemaSearchStep(position: position, groups: groups) else {
            throw CatalogRefusal(failure: .temporary)
        }
        return page(rows.map { found[Int($0)] }, query, next: next.map { .search($0) })
    }

    /// A series' or season's episodes, newest first, in one of its groups.
    private func series(
        _ parent: CatalogResourceKey, _ query: FindStreamsQuery, _ step: Step?
    ) async throws(CatalogRefusal) -> ListingPage {
        var saved: AbemaSeriesRequest?
        var seen: [CatalogResourceKey] = []
        var groups: [FindStreamsGroup] = []
        if case .series(let next, let listed, let known)? = step { (saved, seen, groups) = (next, listed, known) }
        guard let request = abemaSeriesRequest(parent: parent, group: query.group, saved: saved) else {
            throw CatalogRefusal(failure: .invalidInput)
        }
        let scope = AbemaMetadataScope(
            .fetchSeries,
            series: AbemaMetadataSeries(
                seriesId: request.seriesId, offset: request.offset, seasonId: request.seasonId, groupId: request.groupId,
                viewingTypes: request.viewingTypes, newest: true))
        let read = try await guests.read(scope) { try await $0.series(request) }
        let entries = read.contents.map { content in
            switch content.kind {
            case .slot: Self.slot(content.channelId ?? "", content.id, title: content.title, seconds: content.durationSeconds)
            case .episode: Self.entry("episode", content.id, .video, title: content.title, seconds: content.durationSeconds)
            }
        }
        if let named = read.groups { groups = named.map { FindStreamsGroup(id: $0.id, title: $0.name) } }
        let answer = AbemaSeriesAnswer(
            seriesId: request.seriesId, seasonId: read.chain.seasonId, groupId: read.chain.groupId, hasGroups: read.groups != nil,
            viewingTypes: read.chain.viewingTypes ?? [], rows: entries.map(\.key), more: read.more)
        switch abemaSeriesStep(request: request, answer: answer, seen: seen) {
        case .refused(let failure): throw CatalogRefusal(failure: failure)
        case .listed(let fresh, let next, let seen):
            return page(
                fresh.map { entries[Int($0)] }, query, next: next.map { .series($0, seen: seen, groups: groups) }, groups: groups,
                group: read.chain.groupId)
        }
    }

    // MARK: A link and a configured stream

    func lookup(_ link: String, connected: Bool) async throws(CatalogRefusal) -> FindStreamsEntry {
        let named = (try? parseAbemaLink(input: link)).flatMap { Self.entry($0) }
        let isChannel = named.map { $0.key.intent == CatalogEntryIntent.channel.key }
        switch abemaLookupRoute(input: link, importedChannel: isChannel, metadataAvailable: true) {
        case .local: if let named { return named }
        case .metadata:
            let imported = isChannel == true ? named?.key.identity : nil
            guard let id = abemaChannelLookupId(input: link, importedChannelId: imported) else { break }
            _ = await channels.take()
            guard let found = try await channelList().first(where: { $0.key.identity == id }) ?? named else {
                throw CatalogRefusal(failure: .notFound)
            }
            return found
        case .invalid: break
        }
        throw CatalogRefusal(failure: .invalidInput)
    }

    func refresh(_ key: CatalogResourceKey) async throws(CatalogRefusal) -> RefreshedEntry {
        _ = await channels.take()
        switch pickerPlayback(resource: key) {
        case .abemaEpisode:
            let id = key.identity
            return try await refreshed(key, AbemaMetadataScope(.fetchEpisode, episode: id), .program(episodeId: id)) {
                try abemaProgramMetadata(bodyText: $0, episodeId: id)
            }
        case .abemaSlot:
            guard let slot = AbemaMetadataSlot(key) else { throw CatalogRefusal(failure: .invalidInput) }
            return try await refreshed(key, AbemaMetadataScope(.fetchSlot, slot: slot), .slot(slotId: slot.slotId)) {
                try abemaSlotMetadata(bodyText: $0, channelId: slot.channelId, slotId: slot.slotId)
            }
        case .abemaChannel:
            guard let found = try await channelList().first(where: { $0.key == key }) else { throw CatalogRefusal(failure: .notFound) }
            return RefreshedEntry(entry: found, unread: [])
        default: throw CatalogRefusal(failure: .notVerified)
        }
    }

    /// An episode's or slot's title and length; the core names what it did
    /// not read (#1990).
    private func refreshed(
        _ key: CatalogResourceKey, _ scope: AbemaMetadataScope, _ request: AbemaRequest,
        _ read: @escaping @Sendable (String) throws -> AbemaRefreshedMetadata
    ) async throws(CatalogRefusal) -> RefreshedEntry {
        try allowed(.temporary)
        do {
            let metadata = try await guests.read(scope) { try await $0.get(request, read) }
            return RefreshedEntry(
                entry: Self.entry(key, title: metadata.title, seconds: metadata.durationSeconds),
                unread: abemaRefreshedUnread(metadata: metadata))
        } catch {
            throw CatalogRefusal(failure: abemaMetadataCatalogFailure(failure: error.failure), retryAtMs: error.retryAtMs)
        }
    }

    // MARK: Replay lengths

    func replayLengths(_ keys: [CatalogResourceKey]) async throws(CatalogRefusal) -> [ReplayLength] {
        try allowed(.temporary)
        guard var runs = abemaReplayLengthRunsStart(resources: keys) else { throw CatalogRefusal(failure: .invalidInput) }
        var refusal: CatalogRefusal?
        while true {
            switch runs.result {
            case .lengths(let read)?: return read.map { ReplayLength(key: keys[Int($0.index)], seconds: $0.seconds) }
            case .failed(let failure)?: throw refusal ?? CatalogRefusal(failure: failure)
            case nil: break
            }
            let slots = runs.pending.map { runs.slots[Int($0)] }
            let scope = AbemaMetadataScope(
                .fetchReplayLengths, replay: slots.map { AbemaMetadataSlot(channelId: $0.channelId, slotId: $0.slotId) })
            do {
                let read = try await guests.read(scope) { try await $0.replayLengths(slots) }
                runs = abemaReplayLengthRunsApply(runs: runs, event: .read(lengths: read.lengths, unread: Int32(read.unread)))
            } catch {
                refusal = error
                runs = abemaReplayLengthRunsApply(runs: runs, event: .failed(failure: error.failure))
            }
        }
    }

    // MARK: The channel list

    private func channelList() async throws(CatalogRefusal) -> [FindStreamsEntry] {
        try allowed(.accessRequired)
        return try await channels.read().map(Self.entry)
    }

    /// Nothing is asked of ABEMA while no route works.
    private func allowed(_ failure: CatalogPageFailure) throws(CatalogRefusal) {
        if refused { throw CatalogRefusal(failure: failure) }
    }

    // MARK: Entries

    private static func entry(
        _ key: CatalogResourceKey, title: String, seconds: Int64? = nil, times: CatalogBroadcastTimes? = nil
    ) -> FindStreamsEntry {
        FindStreamsEntry(
            key: key, title: title, availability: .unknown, scheduledStartMs: nil, durationSeconds: seconds, broadcastTimes: times)
    }

    private static func entry(
        _ kind: String, _ identity: String, _ intent: CatalogEntryIntent, title: String, seconds: Int64? = nil,
        times: CatalogBroadcastTimes? = nil
    ) -> FindStreamsEntry {
        entry(
            CatalogResourceKey(provider: "abema", kind: kind, identity: identity, intent: intent.key), title: title, seconds: seconds,
            times: times)
    }

    /// A broadcast, with its schedule's times (epoch seconds) when they are
    /// known (#1754).
    private static func slot(
        _ channel: String, _ slot: String, title: String, seconds: Int64?, startAt: Int64? = nil, endAt: Int64? = nil
    ) -> FindStreamsEntry {
        let times = startAt.flatMap { start in endAt.map { CatalogBroadcastTimes(startEpochMs: start * 1000, endEpochMs: $0 * 1000) } }
        return entry("slot", "\(channel)/\(slot)", .broadcast, title: title, seconds: seconds, times: times)
    }

    private static func entry(_ channel: AbemaChannel) -> FindStreamsEntry {
        entry("channel", channel.id, .channel, title: channel.name)
    }

    private static func entry(_ link: PublicLinkEntry) -> FindStreamsEntry? {
        link.resource.key(provider: "abema").map { entry($0, title: link.title) }
    }
}

extension AbemaMetadataScope {
    fileprivate init(
        _ operation: AbemaMetadataOperation, episode: String? = nil, series: AbemaMetadataSeries? = nil,
        slot: AbemaMetadataSlot? = nil, search: AbemaMetadataSearch? = nil, replay: [AbemaMetadataSlot]? = nil
    ) {
        self.init(
            operation: operation, episodeId: episode, series: series, slot: slot, search: search, replay: replay, accountBound: false)
    }
}

extension AbemaMetadataSlot {
    /// Nil for a key that names no channel's broadcast.
    fileprivate init?(_ key: CatalogResourceKey) {
        let parts = key.identity.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard abemaIdentityValid(kind: .slot, id: key.identity), parts.count == 2 else { return nil }
        self.init(channelId: parts[0], slotId: parts[1])
    }
}

extension CatalogEntryIntent {
    fileprivate init(_ intent: AbemaIntent) {
        self = switch intent {
        case .video: .video
        case .collection: .collection
        case .broadcast: .broadcast
        }
    }
}

/// One page of a series: where the core's chain of requests ended, and what
/// was read on the way.
private struct AbemaSeriesPage: Sendable {
    var chain: AbemaSeriesChain
    /// Read on a list's first page.
    var groups: [AbemaSeriesGroup]?
    var contents: [AbemaSeriesContent] = []
    var more = false
}

extension AbemaRun {
    fileprivate func series(_ request: AbemaSeriesRequest) async throws -> AbemaSeriesPage {
        var page = AbemaSeriesPage(
            chain: AbemaSeriesChain(
                seasonId: request.seasonId, groupId: request.groupId, viewingTypes: request.viewingTypes, structureRead: false))
        while true {
            switch abemaSeriesChainStep(chain: page.chain) {
            case .structure:
                let structure = try await get(.seriesStructure(seriesId: request.seriesId)) {
                    try abemaSeriesStructure(
                        bodyText: $0, seriesId: request.seriesId, seasonId: request.seasonId, groupId: request.groupId)
                }
                page.groups = structure.groups
                page.chain = AbemaSeriesChain(
                    seasonId: structure.seasonId, groupId: structure.groupId, viewingTypes: nil, structureRead: true)
            case .sections(let seasonId, let groupId):
                page.chain.viewingTypes = try await get(.seriesSections(groupId: groupId, seasonId: seasonId)) {
                    try abemaSeriesSections(bodyText: $0)
                }
            case .contents(let seasonId, let groupId, let viewingTypes):
                let contents = try await get(
                    .seriesContents(
                        groupId: groupId, seasonId: seasonId, newest: true, offset: request.offset, viewingTypes: viewingTypes)
                ) { try abemaSeriesContents(bodyText: $0) }
                page.contents = contents.items
                page.more = contents.more
                return page
            case .page: return page
            }
        }
    }
}
