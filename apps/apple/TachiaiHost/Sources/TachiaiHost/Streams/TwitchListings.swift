import Foundation
import TachiaiCore

/// The streams one Twitch account finds: followed and live channels, a
/// search, a channel's videos and Continue watching (Android's
/// `TwitchProviderCatalog` and `TwitchContinueWatchingCatalog`). The core says
/// which list a query asks for, what each answer means and when a list goes
/// on; this sends the requests and keeps the cursors and the proof below, all
/// in memory.
actor TwitchListings: StreamCatalog {
    /// Continue watching gave no page that may be shown.
    private struct Unproven: Error {}

    /// A read of Continue watching, which has to end within the core's time.
    private struct Admission {
        let holder: TwitchHolder
        let beganMs: Int64
    }

    /// Twitch refused a made-up token and then answered the account's: the
    /// list is the account's own. Its answer is the first page.
    private struct Proof {
        let admission: Admission
        var page: [FindStreamsEntry]?
    }

    nonisolated let labels = twitchCatalogLabels()
    nonisolated let help = SettingsLine.twitchCatalogHelp

    private let catalog: TwitchCatalog
    /// No route of the provider works, so nothing is asked of Twitch.
    private let refused: Bool
    private let monotonicMs: @Sendable () -> Int64
    private let policy = twitchContinueWatchingPolicy()
    private var continuations: [TwitchContinuation] = []
    private var proof: Proof?

    init(catalog: TwitchCatalog, refused: Bool = false, monotonicMs: @escaping @Sendable () -> Int64) {
        self.catalog = catalog
        self.refused = refused
        self.monotonicMs = monotonicMs
    }

    /// What the account may list now, with the core's tabs.
    func capabilities() async -> FindStreamsCapabilities {
        if refused { return Self.denied }
        let access = await catalog.access()
        if access != .available { continuations = [] }
        let continues = await continueWatchingAccess(access)
        return FindStreamsCapabilities(
            browse: access, search: access,
            // A video's link is enough without an account, as on Android.
            lookup: .available, refresh: access,
            collections: labels.collections.map { tab in
                let listed =
                    if tab.id == policy.collectionId {
                        continues
                    } else if twitchCatalogScope(collection: tab.id, search: nil, parent: nil) == .notVerified {
                        CatalogAccess.notVerified
                    } else {
                        access
                    }
                return FindStreamsCollection(id: tab.id, title: tab.title, access: listed)
            },
            children: labels.children.map {
                FindStreamsChildren(kind: $0.kind, intent: $0.intent.key, access: access, headingPrefix: $0.headingPrefix)
            },
            browseTitle: labels.browseTitle, initialCollection: labels.initialCollection)
    }

    /// Nothing, with the core's one tab for that (Android's
    /// `TwitchLocalVideoImportCatalog`).
    private static var denied: FindStreamsCapabilities {
        let labels = twitchCatalogDeniedLabels()
        return FindStreamsCapabilities(
            browse: .notVerified, search: .notVerified, lookup: .notVerified, refresh: .notVerified,
            collections: labels.collections.map { FindStreamsCollection(id: $0.id, title: $0.title, access: .notVerified) },
            children: [], browseTitle: labels.browseTitle, initialCollection: labels.initialCollection)
    }

    func lookup(_ link: String, connected: Bool) async throws(CatalogRefusal) -> FindStreamsEntry {
        try await catalog.lookup(link, connected: connected)
    }

    func refresh(_ key: CatalogResourceKey) async throws(CatalogRefusal) -> FindStreamsEntry { try await catalog.refresh(key) }

    /// Only ABEMA's broadcasts have a replay length to read.
    func replayLengths(_ keys: [CatalogResourceKey]) async throws(CatalogRefusal) -> [ReplayLength] { [] }

    func browse(_ query: FindStreamsQuery, cursor: String?) async throws(CatalogRefusal) -> ListingPage {
        if query.collection == policy.collectionId {
            guard cursor == nil, query.search == nil, query.parent == nil else { throw CatalogRefusal(failure: .invalidInput) }
            return ListingPage(entries: try await continueWatching())
        }
        proof?.page = nil
        let scope = twitchCatalogScope(collection: query.collection, search: query.search, parent: query.parent)
        switch scope {
        case .invalid: throw CatalogRefusal(failure: .invalidInput)
        case .unsupported: throw CatalogRefusal(failure: .unsupported)
        case .notVerified: throw CatalogRefusal(failure: .notVerified)
        case .live, .following, .search, .videos: break
        }
        let holder = try await holder()
        var previous: TwitchContinuation?
        if let cursor {
            guard
                case .taken(let kept, let taken) = twitchContinuationTake(
                    continuations: continuations, handle: cursor, scope: scope, owner: holder.generation)
            else { throw CatalogRefusal(failure: .invalidInput) }
            continuations = kept
            previous = taken
        }
        let after = previous?.cursor
        switch scope {
        case .following:
            // Read whole and sorted, so no page follows.
            return try await page(try await following(holder.userId), next: nil, scope, previous, of: holder)
        case .search(let text):
            let found = try await catalog.read(.search(query: text, after: after), twitchHelixSearch)
            return try await page(
                found.items.map { TwitchCatalog.channel($0, twitchSearchAvailability(live: $0.live)) }, next: found.nextCursor,
                scope, previous, of: holder)
        case .videos(let broadcaster):
            let videos = try await catalog.read(.videos(broadcasterId: broadcaster, after: after), twitchHelixVideos)
            guard twitchHelixVideosOwned(page: videos, broadcasterId: broadcaster) else { throw CatalogRefusal(failure: .temporary) }
            return try await page(
                videos.items.map { TwitchCatalog.video($0.id, title: $0.title, availability: .available, seconds: $0.durationSeconds) },
                next: videos.nextCursor, scope, previous, of: holder)
        default:
            let live = try await catalog.read(.streams(userIds: [], after: after), twitchHelixStreams)
            return try await page(
                live.items.map { TwitchCatalog.channel($0.broadcaster, .live) }, next: live.nextCursor, scope, previous, of: holder)
        }
    }

    private func holder() async throws(CatalogRefusal) -> TwitchHolder {
        do { return try await catalog.accounts.holder(catalog.instance) } catch { throw await catalog.accountRefusal() }
    }

    /// Each entry once. A further page gets a handle of its own, which only
    /// this list and account may use, and only once.
    private func page(
        _ entries: [FindStreamsEntry], next: String?, _ scope: TwitchCatalogScope, _ previous: TwitchContinuation?,
        of reader: TwitchHolder
    ) async throws(CatalogRefusal) -> ListingPage {
        // The read may have refreshed the account's token, but not changed whose
        // account it is.
        let now = try await holder()
        guard now.userId == reader.userId else { throw CatalogRefusal(failure: .accessRequired) }
        var page = ListingPage(entries: twitchListingDistinct(keys: entries.map(\.key)).map { entries[Int($0)] })
        switch twitchHelixCursorStep(visited: previous?.visited ?? [], next: next) {
        case .end: break
        case .refused: throw CatalogRefusal(failure: .temporary)
        case .next(let visited):
            let handle = UUID().uuidString
            continuations = twitchContinuationIssue(
                continuations: continuations,
                continuation: TwitchContinuation(handle: handle, scope: scope, owner: now.generation, cursor: next ?? "", visited: visited))
            page.nextCursor = handle
        }
        return page
    }

    /// The core plans the reads and orders the channels.
    private func following(_ userId: String) async throws(CatalogRefusal) -> [FindStreamsEntry] {
        var state = twitchFollowingStart(userId: userId)
        while true {
            let answer: TwitchFollowingAnswer =
                if case .following = state.request {
                    .followed(page: try await catalog.read(state.request, twitchHelixFollowing))
                } else {
                    .liveFollowed(page: try await catalog.read(state.request, twitchHelixStreams))
                }
            switch twitchFollowingStep(state: state, answer: answer) {
            case .request(let next): state = next
            case .done(let channels):
                return channels.map { TwitchCatalog.channel($0, $0.live == true ? .live : .offline) }
            case .refused: throw CatalogRefusal(failure: .temporary)
            }
        }
    }

    // MARK: Continue watching

    /// A connected account alone does not prove that Twitch gives it this
    /// list. A refusal says nothing about the account.
    private func continueWatchingAccess(_ access: CatalogAccess) async -> CatalogAccess {
        guard access == .available else {
            proof = nil
            return access
        }
        do {
            try await prove(Admission(holder: try await holder(), beganMs: monotonicMs()))
            return .available
        } catch {
            proof = nil
            return .notVerified
        }
    }

    private func continueWatching() async throws(CatalogRefusal) -> [FindStreamsEntry] {
        do {
            let admission = Admission(holder: try await holder(), beganMs: monotonicMs())
            try await prove(admission)
            if let page = proof?.page {
                proof?.page = nil
                return page
            }
            return try await shelf(admission, proving: false)
        } catch {
            proof = nil
            throw CatalogRefusal(failure: twitchContinueWatchingFailure(networkFailed: error is TwitchUnanswered))
        }
    }

    private func prove(_ admission: Admission) async throws {
        if let proof, proof.admission.holder.generation == admission.holder.generation, inTime(proof.admission) { return }
        proof = nil
        proof = Proof(admission: admission, page: try await shelf(admission, proving: true))
    }

    private func inTime(_ admission: Admission) -> Bool {
        (0..<policy.deadlineMs).contains(monotonicMs() - admission.beganMs)
    }

    /// Sends the core's requests until Twitch's answer is the list.
    private func shelf(_ admission: Admission, proving: Bool) async throws -> [FindStreamsEntry] {
        var step = twitchContinueWatchingFirst(prove: proving)
        while true {
            let token = step == .sentinel ? policy.sentinelToken : admission.holder.token.reveal()
            guard inTime(admission), let headers = revealTwitchGqlHeaders(request: .continueWatching, accessToken: token) else {
                throw Unproven()
            }
            let answer: TwitchAnswer
            do {
                answer = try await catalog.helix.exchange.send(
                    TwitchRequest(
                        api: .gql, url: twitchGqlUrl(), body: twitchContinueWatchingRequest(), headers: headers,
                        answerBytes: Int(twitchContinueWatchingLimits().responseBytes)))
            } catch {
                if inTime(admission) { throw error } else { throw Unproven() }
            }
            guard inTime(admission) else { throw Unproven() }
            switch twitchContinueWatchingNext(step: step, status: answer.status) {
            case .send(let next): step = next
            case .refused: throw Unproven()
            case .read:
                // The declared length counts a compressed body.
                guard twitchAnswerAccepted(contentType: answer.contentType, declaredLength: nil, actualLength: nil),
                    let body = answer.body
                else { throw Unproven() }
                return try twitchContinueWatching(body: body, expectedUserId: admission.holder.userId, nowEpochMs: catalog.wallMs())
                    .map { TwitchCatalog.video($0.id, title: $0.title, availability: .unknown, seconds: $0.durationSeconds) }
            }
        }
    }
}

extension CatalogEntryIntent {
    /// The intent as a resource's key names it.
    var key: String {
        switch self {
        case .channel: "CHANNEL"
        case .broadcast: "BROADCAST"
        case .video: "VIDEO"
        case .collection: "COLLECTION"
        }
    }
}
