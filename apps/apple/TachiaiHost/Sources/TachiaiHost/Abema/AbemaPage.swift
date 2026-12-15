import Foundation

/// A page at ABEMA's own origin, with ABEMA's own unchanged code, that signs a
/// guest in and reads ABEMA's lists (Android's `AndroidAbemaMetadataRuntime`)
/// or prepares what a feed plays (its cached playback session). It holds the guest's identity, which ends with it.
public protocol AbemaPage: Sendable {
    /// The page's answer as text; nil for none.
    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String?
    /// Ends the page and every request it has under way.
    func close() async
    #if DEBUG
    /// For the channel probe of #1733: whether the page is a secure context
    /// with WebCrypto and WebAssembly, as names; nil when unknown.
    func environment() async -> String?
    #endif
}

#if DEBUG
extension AbemaPage {
    public func environment() async -> String? { nil }
}
#endif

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
    /// What the core refused, in the page's own words.
    case refuse(phase: String?, failure: String)
    #if DEBUG
    /// A live channel's steps, for the Debug probe of #1733 only.
    case channels(url: String, maximum: Int)
    case channelSource(String)
    case license(String)
    case ready
    case begin(String)
    case take
    #endif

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
        #if DEBUG
        case .channels: "channels"
        case .channelSource: "channelSource"
        case .license: "license"
        case .ready: "ready"
        case .begin: "begin"
        case .take: "take"
        #endif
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
        case .refuse(let phase, let failure): [phase.map { $0 as any Sendable } ?? NSNull(), failure]
        #if DEBUG
        case .channels(let url, let maximum): [url, maximum]
        case .channelSource(let text), .license(let text), .begin(let text): [text]
        case .ready, .take: []
        #endif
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
