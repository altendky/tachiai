import Foundation
import Observation
import TachiaiCore

/// One Twitch instance's configured streams and its Add link dialog. The
/// core's session (`findStreamsNext`, Android's `StreamManagementController`)
/// decides what waits, what an answer means and which message shows; this
/// reads and writes for it. Finding streams is not offered yet (#1604), so
/// the session is told this catalog has nothing to browse or search.
@MainActor
@Observable
public final class StreamManagement {
    /// A configured stream's row.
    public struct Row: Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public let details: String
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

    private var session: FindStreamsState
    /// Passes when a refusal's stated time to try again has come.
    private var nowMs: Int64

    @ObservationIgnored private let catalog: TwitchCatalog
    @ObservationIgnored private let store: ConfiguredStreamStore
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    /// Whether the account was connected when the capabilities were read.
    @ObservationIgnored private var connected = false
    @ObservationIgnored private var calls: [Int64: Task<Void, Never>] = [:]
    @ObservationIgnored private var write: Task<Void, Never>?
    @ObservationIgnored private var waiting: Task<Void, Never>?

    init(instance: ProviderInstance, catalog: TwitchCatalog, records: RecordStore, wallMs: @escaping @Sendable () -> Int64) {
        self.catalog = catalog
        self.wallMs = wallMs
        store = ConfiguredStreamStore(instance, records: records)
        nowMs = wallMs()
        session = findStreamsStart(
            setup: FindStreamsSetup(
                provider: "twitch", instance: instance.id, allTab: "@all", maxStreams: Int32(modelLimits().maxStreamsPerProvider),
                privacy: 0, context: 0))
    }

    // MARK: What the page shows

    /// Nil until they are read.
    public var rows: [Row]? {
        session.streams.map { streams in
            streams.map { Row(id: $0.id, title: $0.displayTitle, details: $0.entry.details(replayLength: $0.replayLengthSeconds)) }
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
            settingsText(line: .twitchCatalogHelp).render(),
        ].compactMap { $0 }.joined(separator: "\n\n")
    }

    /// What the last action left to say.
    public var notice: String? {
        if let notice = session.notice { return catalogNoticeText(notice: notice).render() }
        if session.streamsUnreadable { return catalogNoticeText(notice: .streamsUnreadableRetry).render() }
        return failure.map(Self.text)
    }

    /// Retry's label, when the notice offers it.
    public var retryLabel: String? {
        catalogRetryLine(
            streamsUnreadable: session.streamsUnreadable, failure: failure?.failure, capabilitiesKnown: session.capabilities != nil)
            .map { settingsText(line: $0).render() }
    }

    public var canRetry: Bool {
        !session.loading && !session.saving && due(session.shown.failure) && (session.streamsUnreadable || actions)
    }

    /// The notice can be dismissed.
    public var canDismissNotice: Bool { !session.streamsUnreadable }

    /// The Add link dialog, while it is open.
    public var link: Link? {
        guard let link = session.link else { return nil }
        let streams = session.streams ?? []
        let duplicate = link.entry.map { entry in streams.contains { $0.entry.key == entry.key } } ?? false
        let full = streams.count >= Int(session.setup.maxStreams)
        let error = link.notice.map { catalogNoticeText(notice: $0).render() } ?? link.failure.map(Self.text)
            ?? catalogLinkNotice(alreadyConfigured: duplicate, atLimit: full).map { catalogNoticeText(notice: $0).render() }
        return Link(
            title: link.entry.map { configuredStreamDisplayTitle(resource: $0.key, title: $0.title) },
            details: link.entry.map { $0.details(replayLength: nil) }, loading: link.loading, saving: link.saving, error: error,
            canSubmit: actions && !link.loading && !link.saving && due(link.failure) && (link.entry == nil || !duplicate && !full))
    }

    /// The failure to show. There is no listing to say that browsing it is
    /// unsupported.
    private var failure: FindStreamsFailure? { session.shown.failure.flatMap { $0.failure == .unsupported ? nil : $0 } }

    private func due(_ failure: FindStreamsFailure?) -> Bool { failure?.retryAtMs.map { nowMs >= $0 } ?? true }

    private static func text(_ failure: FindStreamsFailure) -> String {
        catalogFailureText(notice: catalogFailureNotice(failure: failure.failure, retryAtEpochMs: failure.retryAtMs)).render()
    }

    // MARK: Actions

    public func load() { apply(.load) }
    public func openLink() { apply(.openLink) }
    public func dismissLink() { apply(.dismissLink) }
    public func editLink() { apply(.editLink) }
    public func refresh(_ id: String) { apply(.refresh(id: id, nowMs: wallMs())) }
    public func remove(_ id: String) { apply(.remove(id: id)) }
    public func move(_ id: String, by delta: Int) { apply(.move(id: id, delta: Int32(delta))) }
    public func retry() { apply(.retry(nowMs: wallMs())) }

    /// Add in the dialog: first finds the link's stream, then adds it.
    public func submit(_ input: String) {
        guard let link, link.canSubmit else { return }
        // The model's rule: the trimmed input, or nil when it is refused.
        apply(link.title == nil ? .resolveLink(link: linkInput(input: input), nowMs: wallMs()) : .addLink)
    }

    /// The page closed. An accepted write goes on.
    public func close() {
        apply(.close)
        waiting?.cancel()
    }

    /// Waits for an accepted write.
    func settled() async { await write?.value }

    // MARK: The session

    private func apply(_ event: FindStreamsEvent) {
        let update = findStreamsNext(state: session, event: event)
        session = update.state
        for effect in update.effects { perform(effect) }
        awaitRetry()
    }

    private func perform(_ effect: FindStreamsEffect) {
        switch effect {
        case .readStreams(let call):
            read(call, failed: .unreadable) { model in .streams(streams: try await model.store.read().shown) }
        case .readCapabilities(let call):
            read(call) { model in
                let access = await model.catalog.access()
                model.connected = access == .available
                return .capabilities(capabilities: Self.capabilities(access))
            }
        case .lookup(let call, let input):
            read(call) { model in .entry(entry: try await model.catalog.lookup(input, connected: model.connected)) }
        case .refresh(let call, let key):
            read(call) { model in .entry(entry: try await model.catalog.refresh(key)) }
        case .browse(let call, _, _):
            read(call) { _ in .failed(failure: .unsupported, retryAtMs: nil) }
        case .cancel(let call): calls.removeValue(forKey: call)?.cancel()
        case .write(let mutation, let change, _): write(mutation, change)
        case .lookUpLengths: apply(.knownLengths(lengths: []))
        // Only ABEMA's broadcasts have a replay length to read.
        case .readLengths(let run, _): apply(.lengthsAnswered(run: run, answer: .notSent))
        case .cancelLengths, .cacheLengths, .storeLengths, .streamLengths: break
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

    private func write(_ mutation: Int64, _ change: FindStreamsWrite) {
        write = Task {
            let saved = try? await store.write(change)
            apply(.written(mutation: mutation, streams: saved?.shown))
        }
    }

    private static func capabilities(_ access: CatalogAccess) -> FindStreamsCapabilities {
        FindStreamsCapabilities(
            browse: .unsupported, search: .unsupported,
            // A video's link is enough without an account, as on Android.
            lookup: .available, refresh: access, collections: [], children: [],
            browseTitle: twitchCatalogLabels().browseTitle, initialCollection: nil)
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
                try? await Task.sleep(for: .milliseconds(min(next - self.wallMs(), 1000)))
            }
            if !Task.isCancelled { self?.awaitRetry() }
        }
    }
}

extension FindStreamsEntry {
    /// The line below its title on the provider's page. A broadcast shows its
    /// replay's real length when one is known.
    fileprivate func details(replayLength: Int64?) -> String {
        let intent: CatalogEntryIntent = switch key.intent {
        case "CHANNEL": .channel
        case "BROADCAST": .broadcast
        case "COLLECTION": .collection
        default: .video
        }
        return catalogEntryDetailsText(
            details: CatalogEntryDetails(
                intent: intent, action: nil, availability: availability, scheduledStartEpochMs: scheduledStartMs,
                durationSeconds: replayLength ?? durationSeconds)
        ).render()
    }
}
