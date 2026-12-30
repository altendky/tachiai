import Foundation
import TachiaiCore

/// A page at ABEMA's own origin, with ABEMA's own unchanged code, that signs a
/// guest in and reads ABEMA's lists (Android's `AndroidAbemaMetadataRuntime`)
/// or prepares what a feed plays (its cached playback session). It holds the guest's identity, which ends with it.
public protocol AbemaPage: Sendable {
    /// The page's answer as text; nil for none.
    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String?
    /// Ends the page and every request it has under way.
    func close() async
}

/// The page was closed, or the system ended it. It answers nothing more.
public struct AbemaPageEnded: Error {
    public init() {}
}

public protocol AbemaPages: Sendable {
    /// Every request of the page goes on `path`.
    func open(_ contents: AbemaPageContents, through path: RoutePath) async throws -> any AbemaPage
}

public struct AbemaPageContents: Sendable, Redacted {
    /// The address the page has. Nothing is loaded from it.
    public let address: String
    /// Its content security policy.
    public let policy: String
    /// Run in this order, before anything else of the page.
    public let scripts: [String]
    /// Run after them, once the page stands and its policy applies.
    public let start: String
    /// The object on the page's window that answers the steps.
    public let name: String
}

/// What Android's page scripts are asked: `metadata-runtime.js` for lists, and
/// `native-bootstrap.js` for playback, whose own steps come last.
public enum AbemaPageStep: Equatable, Sendable, Redacted {
    case status
    case guest
    case bind(user: String, token: String)
    case fetch(url: String, maximum: Int, timeoutMs: Int, item: Bool, bearer: Bool)
    case reply(Int)
    case body(Int, from: Int)
    case release(Int)
    case client
    case select(playback: String, drm: Bool, slot: String, mediaToken: String)
    case complete
    case next
    case locale
    case token(url: String, maximum: Int)
    case mediaToken(String, version: String)
    case program(url: String, maximum: Int)
    case programSource(Int, arin: String, expiresAtMs: Int64, timeline: String?, gateway: String)
    case metadata
    /// What the core refused, in the page's own words, with a broadcast's
    /// start when it has not begun.
    case refuse(phase: String?, failure: String, startAt: Int64? = nil)
    /// A live channel's steps (#1733): its list, ABEMA's selector, the
    /// license's address, and the Clear Key exchange through ABEMA's helper.
    case channels(url: String, maximum: Int)
    case channelSource(String)
    case license(String)
    case ready
    case begin(String)
    case take
    /// A broadcast slot's steps (#1747): the public region page and its CDN
    /// check, the slot, and either its live channel or its catch-up's
    /// playlists for ABEMA's selector.
    case region(url: String, maximum: Int)
    case regionCheck(url: String, maximum: Int)
    case slot(url: String, maximum: Int)
    case linear
    case slotSource(playlists: String, chase: Bool, expiresAtMs: Int64, timeline: String?)
    /// An account's airing slot's modern channel context (#1813): the
    /// region object, for ABEMA's division and device type, then the modern
    /// channel list the core names for them.
    case context(String)
    case modernChannels(url: String, maximum: Int)
    /// A feed's saved account, or `GUEST`, for a page started without it
    /// (#1777, Android's deferred account).
    case account(String)
    /// A TV sign-in's device link (#1989, `PREPARE_ACCOUNT_LINK`): the
    /// device-authorization request body ABEMA's model builds for the guest,
    /// its request, then the token request body for the challenge.
    case challengeBody(clientId: String)
    case challenge
    case tokenBody(deviceCode: String, expiresIn: Int64)

    public var function: String {
        switch self {
        case .status: "status"
        case .guest: "guest"
        case .bind: "bind"
        case .fetch: "fetch"
        case .reply: "reply"
        case .body: "body"
        case .release: "release"
        case .client: "client"
        case .select: "select"
        case .complete: "complete"
        case .next: "step"
        case .locale: "locale"
        case .token: "token"
        case .mediaToken: "mediaToken"
        case .program: "program"
        case .programSource: "programSource"
        case .metadata: "metadata"
        case .refuse: "refuse"
        case .channels: "channels"
        case .channelSource: "channelSource"
        case .license: "license"
        case .ready: "ready"
        case .begin: "begin"
        case .take: "take"
        case .region: "region"
        case .regionCheck: "regionCheck"
        case .slot: "slot"
        case .linear: "linear"
        case .slotSource: "slotSource"
        case .context: "context"
        case .modernChannels: "modernChannels"
        case .account: "account"
        case .challengeBody: "challengeBody"
        case .challenge: "challenge"
        case .tokenBody: "tokenBody"
        }
    }

    public var arguments: [any Sendable] {
        switch self {
        case .status, .guest, .client, .complete, .next, .locale, .metadata: []
        case .bind(let user, let token): [user, token]
        case .fetch(let url, let maximum, let timeoutMs, let item, let bearer): [url, maximum, timeoutMs, item, bearer]
        case .reply(let handle), .release(let handle): [handle]
        case .body(let handle, let from): [handle, from]
        case .select(let playback, let drm, let slot, let mediaToken): [playback, drm, slot, mediaToken]
        case .token(let url, let maximum), .program(let url, let maximum): [url, maximum]
        case .mediaToken(let token, let version): [token, version]
        case .programSource(let handle, let arin, let expiresAtMs, let timeline, let gateway):
            [handle, arin, expiresAtMs, timeline.map { $0 as any Sendable } ?? NSNull(), gateway]
        // The page tells a start from none by its absence.
        case .refuse(let phase, let failure, let startAt):
            [phase.map { $0 as any Sendable } ?? NSNull(), failure] + (startAt.map { [$0] } ?? [])
        case .channels(let url, let maximum), .modernChannels(let url, let maximum): [url, maximum]
        case .channelSource(let text), .license(let text), .begin(let text), .account(let text), .context(let text): [text]
        case .ready, .take, .linear, .challenge: []
        case .challengeBody(let clientId): [clientId]
        case .tokenBody(let deviceCode, let expiresIn): [deviceCode, expiresIn]
        case .region(let url, let maximum), .regionCheck(let url, let maximum), .slot(let url, let maximum): [url, maximum]
        case .slotSource(let playlists, let chase, let expiresAtMs, let timeline):
            [playlists, chase, expiresAtMs, timeline.map { $0 as any Sendable } ?? NSNull()]
        }
    }
}

/// Reads a page's answers within a time limit.
struct AbemaPageReader: Sendable {
    /// The page refused; it says why itself.
    struct Stopped: Error {}
    /// The answer was not usable.
    struct Unusable: Error {}
    /// The page's time is over.
    struct Late: Error {}

    private struct Reply: Decodable {
        let state: String
        let length: Int?
    }

    let page: any AbemaPage
    let clock: AccountClock
    /// On the clock's monotonic time.
    let deadline: Int64

    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? { try await page.call(step) }

    func answer<Value: Decodable>(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> Value? {
        try await page.call(step).flatMap { try? JSONDecoder().decode(Value.self, from: Data($0.utf8)) }
    }

    func wait(_ ms: Int64) async throws {
        let left = deadline - clock.monotonicMs()
        guard left > 0 else { throw Late() }
        try await clock.sleep(min(ms, left))
    }

    /// The answer of a request the page starts with `step`, in its pieces.
    /// `item` is one of several, whose refusal gives nil. The page keeps the
    /// answer under its handle if a later step names it.
    func text(
        _ step: AbemaPageStep, maximum: Int, item: Bool = false, keep: Bool = false
    ) async throws -> (handle: Int, text: String)? {
        guard let handle = try await page.call(step).flatMap({ Int($0) }), handle > 0 else { throw Stopped() }
        while true {
            guard let reply: Reply = try await answer(.reply(handle)) else { throw Stopped() }
            switch reply.state {
            case "PENDING": try await wait(20)
            case "DONE":
                guard let length = reply.length, (0...maximum).contains(length) else { throw Unusable() }
                var text = ""
                var units = 0
                while units < length {
                    guard let part = try await page.call(.body(handle, from: units)), !part.isEmpty else { throw Stopped() }
                    text += part
                    units += part.utf16.count
                }
                guard units == length else { throw Unusable() }
                if !keep { _ = try await page.call(.release(handle)) }
                return (handle, text)
            case "FAILED" where item:
                _ = try await page.call(.release(handle))
                return nil
            default: throw Stopped()
            }
        }
    }
}

/// A feed's saved account, asked for while its page starts and given to the
/// page once both are ready (Android's deferred account, #603 and #1777).
/// The page holds a guest's place until then.
struct AbemaPageAccount: Sendable {
    private let task: Task<Result<AbemaFeedGrant?, FeedRefusal>, Never>

    /// `acquire` gives the account, nil for a guest, or the feed's failure
    /// (a `FeedRefusal`).
    init(_ acquire: @escaping @Sendable () async throws -> AbemaFeedGrant?) {
        task = Task { () async -> Result<AbemaFeedGrant?, FeedRefusal> in
            do { return .success(try await acquire()) } catch {
                return .failure(error as? FeedRefusal ?? FeedRefusal(.preparationFailed))
            }
        }
    }

    func cancel() { task.cancel() }

    /// Waits for the account and gives it to the page: its account, or
    /// nil for a guest. A failed account fails the feed.
    func deliver(to page: AbemaPageReader) async throws -> AbemaFeedGrant? {
        let task = task
        let result = await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
        let grant = try result.get()
        let payload = grant.flatMap(Self.payload) ?? "GUEST"
        guard grant == nil || payload != "GUEST" else { throw AbemaPageReader.Unusable() }
        while true {
            switch try await page.call(.account(payload)) {
            case "ACCEPTED": return grant
            // Not started yet.
            case nil: try await page.wait(Int64(abemaPreparationLimits().helperPollMs))
            default: throw AbemaPageReader.Stopped()
            }
        }
    }

    /// The account as Android's page script takes it: the base64 of a JSON
    /// object with exactly these four values, and, for a broadcast slot, its
    /// published Premium and Chase windows (#1813).
    private static func payload(_ grant: AbemaFeedGrant) -> String? {
        var object: [String: Any] = [
            "userId": grant.account.userId, "bearer": grant.account.bearer,
            "expiresAtMs": NSNumber(value: grant.account.expiresAtMs), "deviceId": grant.deviceId,
        ]
        if let slot = grant.slot {
            func window(_ expiresAtMs: Int64) -> [String: Any] {
                ["channelId": slot.channelId, "slotId": slot.slotId, "expiresAtMs": NSNumber(value: expiresAtMs)]
            }
            if let premium = slot.account.premiumExpiresAtMs { object["slotPremium"] = window(premium) }
            if let chase = slot.account.chaseExpiresAtMs { object["slotChase"] = window(chase) }
        }
        return (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))?.base64EncodedString()
    }
}
