import Foundation
import Observation
import TachiaiCore

/// One provider instance's configured streams, its Add link dialog and its Find
/// streams (`FindStreams.swift`). The core's session (`findStreamsNext`,
/// Android's `StreamManagementController`) decides what waits, what an answer
/// means and which message shows; this reads and writes for it. Every provider
/// read also goes through the provider-data store (#1995), and rows on screen
/// take the store's newer reads.
@MainActor
@Observable
public final class StreamManagement {
    /// A configured stream's row.
    public struct Row: Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public let details: String
        /// Browses what the stream lists, when it lists anything: the
        /// button's label for VoiceOver.
        public let browse: String?
    }

    /// The Add link dialog.
    public struct Link: Equatable, Sendable {
        /// The stream the link named, waiting to be added.
        public let title: String?
        public let details: String?
        public let loading: Bool
        public let saving: Bool
        public let error: String?
        /// Add may be pressed, once there is a link.
        public let canSubmit: Bool
    }

    private(set) var session: FindStreamsState
    /// Passes when a refusal's stated time to try again has come.
    private var nowMs: Int64
    /// Find streams' tabs as last read. Their names stay while the access is
    /// read again.
    private(set) var tabLabels: FindStreamsCapabilities?
    /// The listing Back last left.
    private(set) var left: FindStreamsListing?
    /// What is searched for, on every step of the page. It is never saved.
    public var searched = ""
    /// The notice the user dismissed.
    private var dismissed: String?

    /// Retries in place of the session, whose lists say the account was not
    /// Retry, in place of the session's, while the account is unchecked.
    @ObservationIgnored var retries: (() -> Void)?

    /// Looks for a working route again and gives what is found on it.
    @ObservationIgnored private var findRoute: () async -> (any StreamCatalog)? = { nil }

    @ObservationIgnored private(set) var catalog: any StreamCatalog
    @ObservationIgnored private let lengths: ReplayLengths
    @ObservationIgnored private let store: ConfiguredStreamStore
    /// What Tachiai last read from providers (#1995); nil keeps no reads.
    @ObservationIgnored private let providerData: ProviderDataFile?
    /// The rows take the store's newer reads, until the page closes.
    @ObservationIgnored private var observing = false
    /// Translates provider text for display (#643); nil shows it as supplied.
    @ObservationIgnored private let translation: ProviderTextTranslation?
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    /// The furthest entry of each listing that was on screen; -1 is the
    /// listing's beginning.
    @ObservationIgnored var reached: [Int64: Int] = [:]
    @ObservationIgnored private let failures: Failures
    @ObservationIgnored private var calls: [Int64: Task<Void, Never>] = [:]
    @ObservationIgnored private var write: Task<Void, Never>?
    @ObservationIgnored private var lengthRead: Task<Void, Never>?
    @ObservationIgnored private var waiting: Task<Void, Never>?
    /// An item shared from another app, shown in Find streams once the
    /// streams and their lists are read (#1841), and what is told whether it
    /// was.
    @ObservationIgnored private var sharing: (entry: FindStreamsEntry, shown: (Bool) -> Void)?
    /// How many events are being applied, one within another.
    @ObservationIgnored private var applying = 0

    /// Nil for a service this version does not support.
    init?(
        instance: ProviderInstance, catalog: any StreamCatalog, lengths: ReplayLengths, records: RecordStore, failures: Failures,
        wallMs: @escaping @Sendable () -> Int64, translation: ProviderTextTranslation? = nil,
        providerData: ProviderDataFile? = nil
    ) {
        guard let provider = serviceKey(instance.service) else { return nil }
        self.translation = translation
        self.providerData = providerData
        self.catalog = catalog
        self.lengths = lengths
        self.failures = failures
        self.wallMs = wallMs
        store = ConfiguredStreamStore(instance, records: records)
        nowMs = wallMs()
        session = findStreamsStart(
            setup: FindStreamsSetup(
                provider: provider, instance: instance.id, allTab: Self.browseTab,
                maxStreams: Int32(modelLimits().maxStreamsPerProvider), privacy: 0, context: 0))
    }

    // MARK: What the page shows

    /// Nil until they are read.
    public var rows: [Row]? {
        session.streams.map { streams in
            streams.map { stream in
                let title = providerTitle(stream.displayTitle, of: stream.entry.key)
                let action = childAction(stream.entry.key)
                return Row(
                    id: stream.id, title: title,
                    details: stream.entry.details(action: action, replayLength: stream.replayLengthSeconds, nowMs: wallMs()),
                    browse: action.map { settingsText(line: .actionFor(action: $0, title: title)).render() })
            }
        }
    }

    public var loading: Bool { session.loading }
    public var saving: Bool { session.saving }

    /// The configured streams may be changed.
    public var actions: Bool { !session.saving && !session.loading && !session.streamsUnreadable && session.streams != nil }
    /// Add link is offered: what the account allows is known.
    public var canAddLink: Bool { actions && session.capabilities != nil }
    public var canRefresh: Bool { actions && session.capabilities?.refresh == .available && due(session.shown.failure) }

    /// The help of the configured streams' heading.
    public var help: String {
        [
            settingsText(line: .configuredStreamsHelp).render(),
            catalogMetadataRefreshText(access: session.capabilities?.refresh)?.render(),
            settingsText(line: .streamLimitHelp(max: Int64(modelLimits().maxStreamsPerProvider))).render(),
            settingsText(line: catalog.help).render(),
        ].compactMap { $0 }.joined(separator: "\n\n")
    }

    /// What the last action left to say.
    public var notice: String? {
        if let notice = session.notice { return catalogNoticeText(notice: notice).render() }
        if session.streamsUnreadable { return catalogNoticeText(notice: .streamsUnreadableRetry).render() }
        return listingFailure.map(Self.text)
    }

    /// Retry's label, when the notice offers it.
    public var retryLabel: String? {
        catalogRetryLine(
            streamsUnreadable: session.streamsUnreadable, failure: listingFailure?.failure, capabilitiesKnown: session.capabilities != nil,
            noRoute: session.noRoute)
            .map { settingsText(line: $0).render() }
    }

    public var canRetry: Bool {
        !session.loading && !session.saving && due(session.shown.failure) && (session.streamsUnreadable || actions)
    }

    /// The notice can be dismissed.
    public var canDismissNotice: Bool { !session.streamsUnreadable }
    /// The notice was dismissed. Another one shows again.
    public var noticeDismissed: Bool { notice != nil && notice == dismissed }
    public func dismissNotice() { dismissed = notice }

    /// The Add link dialog, while it is open.
    public var link: Link? {
        guard let link = session.link else { return nil }
        let streams = session.streams ?? []
        let duplicate = link.entry.map { entry in streams.contains { $0.entry.key == entry.key } } ?? false
        let full = streams.count >= Int(session.setup.maxStreams)
        let error = link.notice.map { catalogNoticeText(notice: $0).render() } ?? link.failure.map(Self.text)
            ?? catalogLinkNotice(alreadyConfigured: duplicate, atLimit: full).map { catalogNoticeText(notice: $0).render() }
        return Link(
            title: link.entry.map { providerTitle(configuredStreamDisplayTitle(resource: $0.key, title: $0.title), of: $0.key) },
            details: link.entry.map { $0.details(nowMs: wallMs()) }, loading: link.loading, saving: link.saving, error: error,
            canSubmit: actions && !link.loading && !link.saving && due(link.failure) && (link.entry == nil || !duplicate && !full))
    }

    /// The shown listing's failure, unless it is its next page's, which shows
    /// at the listing's end.
    private var listingFailure: FindStreamsFailure? { pageFailure(shown) == nil ? session.shown.failure : nil }

    // MARK: Provider text

    /// The instance's provider text, without a stream's names.
    var textSource: ProviderTextSource { ProviderTextSource(service: store.service, instance: store.instance) }

    /// Provider text as shown: its translation once ready, while the
    /// instance's Translate provider text is on.
    func providerText(_ text: String, _ source: ProviderTextSource?) -> String {
        translation?.display(text, source) ?? text
    }

    /// A catalog title as shown, unless Tachiai made it.
    func providerTitle(_ title: String, of resource: CatalogResourceKey, in source: ProviderTextSource? = nil) -> String {
        providerText(title, (source ?? textSource).catalogTitle(resource, title))
    }

    func due(_ failure: FindStreamsFailure?) -> Bool { failure?.retryAtMs.map { nowMs >= $0 } ?? true }

    static func text(_ failure: FindStreamsFailure) -> String {
        catalogFailureText(notice: catalogFailureNotice(failure: failure.failure, retryAtEpochMs: failure.retryAtMs)).render()
    }

    // MARK: Actions

    public func load() {
        if providerData != nil, !observing {
            observing = true
            observeProviderData()
        }
        apply(.load)
    }
    /// No route of the provider works, so Retry has `find` look for one.
    func noRoute(_ find: @escaping () async -> (any StreamCatalog)?) {
        findRoute = find
        apply(.noRoute)
    }
    public func openLink() { apply(.openLink) }
    public func dismissLink() { apply(.dismissLink) }
    public func editLink() { apply(.editLink) }
    public func refresh(_ id: String) { apply(.refresh(id: id, nowMs: wallMs())) }
    public func remove(_ id: String) { apply(.remove(id: id)) }
    public func move(_ id: String, by delta: Int) { apply(.move(id: id, delta: Int32(delta))) }
    /// Saves the order a drag left the shown streams in.
    public func reorder(_ ids: [String]) async {
        apply(.reorder(ids: ids))
        await settled()
    }
    public func retry() {
        if let retries { retries() } else { apply(.retry(nowMs: wallMs())) }
    }

    /// Add in the dialog: first finds the link's stream, then adds it.
    public func submit(_ input: String) {
        guard let link, link.canSubmit else { return }
        // The model's rule: the trimmed input, or nil when it is refused.
        apply(link.title == nil ? .resolveLink(link: linkInput(input: input), nowMs: wallMs()) : .addLink)
    }

    /// Shows an item shared from another app in Find streams, in place of
    /// what is listed, once the streams and the first listing have been read
    /// (Android's `SharedCatalogPreviewHandoff`). `shown` is told whether
    /// it was: not when the streams cannot be read, or the session refuses
    /// it, for example without a route.
    func preview(_ entry: FindStreamsEntry, shown: @escaping (Bool) -> Void) {
        sharing = (entry, shown)
        previewWhenRead()
    }

    private func previewWhenRead() {
        guard let sharing, !session.loading, !session.saving else { return }
        self.sharing = nil
        let readable = session.streams != nil && !session.streamsUnreadable
        let shown = readable && apply(.preview(entry: sharing.entry))
        if shown, providerData != nil {
            let entry = sharing.entry
            Task { await recordListed([entry]) }
        }
        sharing.shown(shown)
    }

    /// The page closed. An accepted write goes on.
    public func close() {
        sharing = nil
        observing = false
        apply(.close)
        waiting?.cancel()
    }

    /// Waits for an accepted write.
    func settled() async { await write?.value }

    // MARK: The session

    func nowWallMs() -> Int64 { wallMs() }

    /// Whether the session accepted the event.
    @discardableResult
    func apply(_ event: FindStreamsEvent) -> Bool {
        applying += 1
        let update = findStreamsNext(state: session, event: event)
        if update.state.parents.count < session.parents.count { left = session.shown }
        if update.state.privacy != session.privacy { searched = "" }
        session = update.state
        if notice != dismissed { dismissed = nil }
        if let capabilities = session.capabilities, capabilities != tabLabels { tabLabels = capabilities }
        if session.shown.entries.isEmpty, reached[shown.id] != nil { reached[shown.id] = -1 }
        for effect in update.effects { perform(effect) }
        awaitRetry()
        if event != .nearEnd { readOn() }
        applying -= 1
        // Once the effects of every event are under way.
        if applying == 0 { previewWhenRead() }
        return update.accepted
    }

    private func perform(_ effect: FindStreamsEffect) {
        switch effect {
        case .findRoute(let call):
            read(call) { model in
                guard let found = await model.findRoute() else { return .route(found: false) }
                model.catalog = found
                return .route(found: true)
            }
        case .readStreams(let call):
            read(call, failed: .unreadable) { model in
                // The store first: the streams read after it are never newer than it.
                await model.providerData?.load()
                do { return .streams(streams: try await model.store.read().shown) } catch {
                    if !Task.isCancelled { model.failures.report(.configuredSourcesRead, settings: error) }
                    throw error
                }
            }
        case .readCapabilities(let call):
            read(call) { model in .capabilities(capabilities: await model.catalog.capabilities()) }
        case .lookup(let call, let input):
            read(call) { model in
                let connected = model.session.capabilities?.refresh == .available
                let entry = try await model.catalog.lookup(input, connected: connected)
                await model.recordListed([entry])
                return .entry(entry: entry)
            }
        case .refresh(let call, let key):
            read(call) { model in
                let refreshed = try await model.catalog.refresh(key)
                await model.record(
                    refreshed.entry.providerData(model.store.instance).map {
                        [providerDataRefreshed(entry: $0, unread: refreshed.unread.map(StreamField.init), readAtMs: model.wallMs())]
                    } ?? [])
                return .refreshed(entry: refreshed.entry, unread: refreshed.unread)
            }
        case .browse(let call, let query, let cursor):
            read(call) { model in
                let page = try await model.catalog.browse(query, cursor: cursor)
                await model.recordListed(page.entries)
                return .page(entries: page.entries, nextCursor: page.nextCursor, groups: page.groups, group: page.group)
            }
        case .cancel(let call): calls.removeValue(forKey: call)?.cancel()
        case .write(let mutation, let change, let broadcast): write(mutation, change, length: broadcast.flatMap { lengths[$0] })
        case .lookUpLengths(let keys):
            apply(.knownLengths(lengths: keys.compactMap { key in lengths[key].map { ReplayLength(key: key, seconds: $0) } }))
        case .readLengths(let run, let keys): readLengths(run, keys)
        case .cancelLengths: lengthRead?.cancel()
        case .cacheLengths(let read): lengths.record(read)
        case .storeLengths(let known): store(known)
        // The session's own streams have them.
        case .streamLengths: break
        }
    }

    /// A read answers the session once: its result, its refusal or an error as
    /// `failed`, and a stopped one as cancelled.
    private func read(
        _ call: Int64, failed: FindStreamsAnswer = .failed(failure: .temporary, retryAtMs: nil),
        _ work: @escaping @MainActor (StreamManagement) async throws -> FindStreamsAnswer
    ) {
        calls[call] = Task {
            var answer: FindStreamsAnswer
            do {
                answer = try await work(self)
            } catch let refusal as CatalogRefusal {
                answer = .failed(failure: refusal.failure, retryAtMs: refusal.retryAtMs)
            } catch { answer = failed }
            if Task.isCancelled { answer = .cancelled }
            calls[call] = nil
            apply(.answer(call: call, answer: answer))
        }
    }

    /// `length` is a broadcast's real replay length, saved with it.
    private func write(_ mutation: Int64, _ change: FindStreamsWrite, length: Int64?) {
        write = Task {
            let saved = await storing { try await store.write(change, replayLength: length) }
            apply(.written(mutation: mutation, streams: saved?.shown))
        }
    }

    /// Nil when the streams could not be saved.
    private func storing<Saved>(_ work: () async throws -> Saved) async -> Saved? {
        do { return try await work() } catch {
            failures.report(.configuredSourcesWrite, settings: error)
            return nil
        }
    }

    // MARK: Replay lengths

    /// Reads broadcasts' real replay lengths in the background.
    private func readLengths(_ run: Int64, _ keys: [CatalogResourceKey]) {
        lengthRead = Task {
            var answer: FindStreamsLengthAnswer
            do throws(CatalogRefusal) {
                let found = try await catalog.replayLengths(keys)
                await record(
                    providerDataReplayLengths(
                        instance: store.instance,
                        lengths: found.map { StreamReplayLength(resource: Resource($0.key), seconds: $0.seconds) },
                        readAtMs: wallMs()))
                answer = .read(lengths: found)
            } catch { answer = .failed(failure: error.failure) }
            if Task.isCancelled { answer = .notSent }
            apply(.lengthsAnswered(run: run, answer: answer))
        }
    }

    /// Saves them with the configured broadcasts that lack one.
    private func store(_ known: [ReplayLength]) {
        Task {
            let saved = await storing { try await store.record(known) }
            apply(.lengthsStored(saved: saved?.shown))
        }
    }

    // MARK: The provider-data store

    /// A provider read goes through the provider-data store's one merge
    /// (#1995) before the session sees it, so a stream saved from the read is
    /// never newer than the store; the store's newer reads are then saved into
    /// this instance's streams. The store is a cache: a failed read or write of
    /// it changes nothing shown and is not a catalog failure.
    private func record(_ reads: [ProviderDataRead]) async {
        await providerData?.merge(reads, into: store)
    }

    /// Another provider's entry, which only the link dialog may show, is not
    /// this instance's.
    private func recordListed(_ entries: [FindStreamsEntry]) async {
        guard providerData != nil else { return }
        let readAtMs = wallMs()
        await record(
            entries.filter { $0.key.provider == session.setup.provider }.compactMap { $0.providerData(store.instance) }
                .map { providerDataListed(entry: $0, readAtMs: readAtMs) })
    }

    /// The store changed (#1995): rows on screen take its newer reads by the
    /// shared model's rule, as the stored streams already have. Observed
    /// again after each change, until the page closes.
    private func observeProviderData() {
        guard observing, let providerData else { return }
        let data = withObservationTracking { providerData.state } onChange: { [weak self] in
            Task { @MainActor in self?.observeProviderData() }
        }
        guard let streams = session.streams, let merged = store.withProviderData(streams, data) else { return }
        apply(.streamsChanged(streams: merged))
    }

    /// Enables what waits for a refusal's stated time, when that comes.
    private func awaitRetry() {
        nowMs = wallMs()
        waiting?.cancel()
        waiting = nil
        let times = [session.shown.failure, session.link?.failure].compactMap { $0?.retryAtMs }
        guard let next = times.filter({ $0 > nowMs }).min() else { return }
        waiting = Task { [weak self] in
            while let self, !Task.isCancelled, self.wallMs() < next {
                try? await Task.sleep(for: .milliseconds(min(next - self.wallMs(), catalogLimits().retryTickMs)))
            }
            if !Task.isCancelled { self?.awaitRetry() }
        }
    }
}

extension FindStreamsEntry {
    /// The line below its title on the provider's page: what choosing it does
    /// first. A broadcast shows its replay's real length when one is known,
    /// and a listed broadcast its times against `nowMs`.
    func details(action: String? = nil, replayLength: Int64? = nil, nowMs: Int64) -> String {
        let intent: CatalogEntryIntent = switch key.intent {
        case "CHANNEL": .channel
        case "BROADCAST": .broadcast
        case "COLLECTION": .collection
        default: .video
        }
        return catalogEntryDetailsText(
            details: CatalogEntryDetails(
                intent: intent, action: action, availability: availability, scheduledStartEpochMs: scheduledStartMs,
                durationSeconds: replayLength ?? durationSeconds, broadcastTimes: broadcastTimes, nowEpochMs: nowMs)
        ).render()
    }
}
