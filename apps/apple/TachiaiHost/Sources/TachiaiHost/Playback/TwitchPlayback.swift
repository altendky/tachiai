import Foundation
import TachiaiCore

/// A connected account's access token. It is never printed, logged or shown;
/// `reveal` is for the core's request headers alone.
public struct TwitchToken: Equatable, Sendable, Redacted {
    private let value: String

    public init(_ value: String) {
        self.value = value
    }

    func reveal() -> String { value }
}

/// Why an account gives no token, as the core's preparation step
/// (`twitchAccountPreparationStep` of the saved account), with the HTTP
/// status a refused validation answered with.
public struct TwitchAccessRefusal: Error, Equatable, Sendable {
    public let step: TwitchPreparationStep
    public let httpStatus: Int32?

    public init(_ step: TwitchPreparationStep, httpStatus: Int32? = nil) {
        self.step = step
        self.httpStatus = httpStatus
    }
}

/// The Twitch accounts playback reads tokens from. The Providers page and the
/// saved accounts implement it (#1604); playback never signs in, stores or
/// refreshes anything itself.
public protocol TwitchAccess: Sendable {
    /// A validated token of the account connected to the provider instance
    /// `instance`, refreshed first when it has to be. `refused` is a token
    /// Twitch just answered 401 to: the account gives another, or its refusal.
    /// It never gives an anonymous token.
    func token(for instance: String, refused: TwitchToken?) async throws(TwitchAccessRefusal) -> TwitchToken
    /// Whether that account is still connected, asked again while its feed
    /// plays.
    func connected(_ instance: String) async -> Bool
}

/// A request to Twitch's APIs as the core made it. Its headers carry the
/// token.
public struct TwitchRequest: Sendable, Redacted {
    let api: TwitchApiRequest
    let url: String
    /// The body of a POST; nil for a GET.
    let body: String?
    let headers: [TwitchHeader]
    /// The longest answer read.
    let answerBytes: Int
}

/// Twitch's answer. Its body may carry a signed token.
public struct TwitchAnswer: Sendable, Redacted {
    public let status: Int32
    /// Nil when it was too long or not UTF-8.
    public let body: String?
    /// Its `Ratelimit-Reset` header.
    public let rateReset: String?

    public init(status: Int32, body: String?, rateReset: String? = nil) {
        self.status = status
        self.body = body
        self.rateReset = rateReset
    }
}

/// Twitch gave no answer: the connection, TLS or a time limit failed, or the
/// answer redirected elsewhere.
public struct TwitchUnanswered: Error {
    public init() {}
}

/// Sends requests to Twitch.
public protocol TwitchExchange: Sendable {
    func send(_ request: TwitchRequest) async throws(TwitchUnanswered) -> TwitchAnswer
}

/// Prepares a chosen Twitch stream's media address with its account's token
/// (Android's `PrototypeTwitchSession`). A live broadcaster's ID gives its
/// current login and whether it is live; Twitch is then asked for playback
/// access, and the login must still be that broadcaster's before the address
/// is used. The requests, their answers and each refusal's reason are the
/// core's.
public actor TwitchPlayback {
    private let access: any TwitchAccess
    private let exchange: any TwitchExchange
    private let wallMs: @Sendable () -> Int64
    /// Each instance's deadline after Twitch rate-limited its identity
    /// requests.
    private var gates: [String: Int64] = [:]

    public init(
        access: any TwitchAccess, exchange: any TwitchExchange,
        wallMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.access = access
        self.exchange = exchange
        self.wallMs = wallMs
    }

    public func connected(_ stream: ChosenStream) async -> Bool {
        await access.connected(stream.instance)
    }

    public func media(for stream: ChosenStream) async throws(FeedRefusal) -> FeedMedia {
        let identity = stream.feed.resource.identity
        switch stream.feed.playback {
        case .twitchBroadcaster:
            let broadcaster = try await liveBroadcaster(identity, instance: stream.instance)
            let body = try await playbackAccess(.live, resource: broadcaster.login, instance: stream.instance)
            try await confirm(broadcaster, instance: stream.instance)
            return try media(.live, resource: broadcaster.login, body: body)
        case .twitchVideo:
            let body = try await playbackAccess(.replay, resource: identity, instance: stream.instance)
            return try media(.replay, resource: identity, body: body)
        case .abemaEpisode, .abemaChannel, .abemaSlot:
            throw FeedRefusal(.preparationFailed)
        }
    }

    // MARK: The broadcaster

    private func liveBroadcaster(_ id: String, instance: String) async throws(FeedRefusal) -> TwitchHelixBroadcaster {
        let user = try await user(.id(id: id), query: .usersById(ids: [id]), instance: instance)
        let streams = try await helix(.streams(userIds: [user.id], after: nil), instance: instance) { status, body in
            try twitchHelixStreams(status: status, body: body)
        }
        switch twitchHelixLiveCheck(page: streams, userId: user.id, login: user.login) {
        case .live: return user
        case .offline: throw FeedRefusal(twitchNotLiveReason(availability: .offline))
        case .refused: throw FeedRefusal(catalogReason(.temporary))
        }
    }

    private func confirm(_ broadcaster: TwitchHelixBroadcaster, instance: String) async throws(FeedRefusal) {
        let login = broadcaster.login
        let confirmed = try await user(.login(login: login), query: .userByLogin(login: login), instance: instance)
        if let failure = twitchLiveIdentityConfirmation(preparedId: broadcaster.id, confirmedId: confirmed.id) {
            throw FeedRefusal(catalogReason(failure))
        }
    }

    private func user(
        _ key: TwitchHelixUserKey, query: TwitchHelixQuery, instance: String
    ) async throws(FeedRefusal) -> TwitchHelixBroadcaster {
        if let deadline = gates[instance] {
            guard !catalogRetryGateBlocks(deadline: deadline, nowWallMs: wallMs()) else {
                throw FeedRefusal(catalogReason(.rateLimited))
            }
            gates[instance] = nil
        }
        let page = try await helix(query, instance: instance) { status, body in
            try twitchHelixUsers(status: status, body: body)
        }
        switch twitchHelixExactUser(page: page, key: key) {
        case .found(let user): return user
        case .missing: throw FeedRefusal(twitchNotLiveReason(availability: .unavailable))
        case .refused: throw FeedRefusal(catalogReason(.temporary))
        }
    }

    private func catalogReason(_ failure: CatalogPageFailure) -> FeedFailureReason {
        twitchCatalogFeedFailureReason(failure: failure, transport: nil)
    }

    /// One Helix read. Which answers are repeated, and once with a new token,
    /// is the core's.
    private func helix<Page>(
        _ query: TwitchHelixQuery, instance: String, read: (Int32, String) throws -> Page
    ) async throws(FeedRefusal) -> Page {
        guard let url = twitchHelixUrl(query: query) else { throw FeedRefusal(catalogReason(.invalidInput)) }
        var retries = TwitchHelixRetries(refreshed: false, retriedService: false)
        var token = try await token(for: instance)
        while true {
            guard let headers = revealTwitchHelixHeaders(accessToken: token.reveal()) else {
                throw FeedRefusal(.loginRejected)
            }
            let answer = try await send(
                TwitchRequest(
                    api: .helix, url: url, body: nil, headers: headers,
                    answerBytes: Int(twitchHelixLimits().responseBytes)))
            let now = wallMs()
            let plan = twitchHelixStatusPlan(
                operation: twitchHelixOperation(query: query), status: answer.status,
                retryAtMs: answer.status == 429 ? twitchHelixRetryAtMs(resetHeader: answer.rateReset, nowWallMs: now) : nil,
                retries: retries, nowWallMs: now)
            switch plan {
            case .read:
                guard let body = answer.body, let page = try? read(answer.status, body) else {
                    throw FeedRefusal(catalogReason(.temporary))
                }
                return page
            case .refresh:
                token = try await self.token(for: instance, refused: token)
                retries.refreshed = true
            case .retry(let afterMs):
                do { try await Task.sleep(for: .milliseconds(afterMs)) } catch { throw refusal(.cancelled) }
                retries.retriedService = true
            case .failed(let failure, let retryAtMs):
                if failure == .rateLimited {
                    gates[instance] = catalogRetryGateDeadline(previous: gates[instance], retryAtMs: retryAtMs, nowWallMs: now)
                }
                throw FeedRefusal(catalogReason(failure))
            }
        }
    }

    // MARK: Playback access

    private func playbackAccess(
        _ kind: TwitchPlaybackKind, resource: String, instance: String
    ) async throws(FeedRefusal) -> String {
        guard let request = twitchPlaybackAccessRequest(kind: kind, resource: resource) else {
            throw FeedRefusal(.preparationFailed)
        }
        let token = try await token(for: instance)
        guard let headers = revealTwitchGqlHeaders(request: .playbackAccess, accessToken: token.reveal()) else {
            throw FeedRefusal(.loginRejected)
        }
        let answer = try await send(
            TwitchRequest(
                api: .gql, url: request.url, body: request.body, headers: headers,
                answerBytes: Int(twitchPlaybackAccessLimits().answerBytes)))
        if let reason = twitchPreparationFailureReason(
            step: .playbackAccess, httpStatus: answer.status, accessReached: true)
        {
            throw FeedRefusal(reason, httpStatus: answer.status)
        }
        guard let body = answer.body, twitchPlaybackAccessAnswer(kind: kind, body: body).outcome == .usable else {
            throw FeedRefusal(.preparationFailed)
        }
        return body
    }

    private func media(_ kind: TwitchPlaybackKind, resource: String, body: String) throws(FeedRefusal) -> FeedMedia {
        guard let uri = revealTwitchPlaybackUri(kind: kind, resource: resource, body: body) else {
            throw FeedRefusal(.preparationFailed)
        }
        guard twitchMediaAdmitted(kind: kind, url: uri), let address = URL(string: uri) else {
            throw FeedRefusal(providerMediaFailureReason(event: .sourceNotAllowed, httpStatus: nil))
        }
        return FeedMedia(address: address, kind: kind == .live ? .live : .replay)
    }

    // MARK: Requests

    private func token(for instance: String, refused: TwitchToken? = nil) async throws(FeedRefusal) -> TwitchToken {
        do {
            return try await access.token(for: instance, refused: refused)
        } catch {
            throw refusal(error.step, httpStatus: error.httpStatus)
        }
    }

    private func send(_ request: TwitchRequest) async throws(FeedRefusal) -> TwitchAnswer {
        do { return try await exchange.send(request) } catch { throw refusal(.networkFailed) }
    }

    private func refusal(_ step: TwitchPreparationStep, httpStatus: Int32? = nil) -> FeedRefusal {
        FeedRefusal(
            twitchPreparationFailureReason(step: step, httpStatus: httpStatus, accessReached: false) ?? .preparationFailed,
            httpStatus: httpStatus)
    }
}
