import Foundation

/// A page at ABEMA's own origin, with ABEMA's own unchanged code, that signs a
/// guest in and reads ABEMA's lists (Android's `AndroidAbemaMetadataRuntime`).
/// It holds the guest's identity, which ends with it.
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
    func open(_ contents: AbemaPageContents) async throws -> any AbemaPage
}

public struct AbemaPageContents: Sendable, Redacted {
    /// The address the page has. Nothing is loaded from it.
    public let address: String
    /// Its content security policy.
    public let policy: String
    /// Run in this order, before anything else of the page.
    public let scripts: [String]
    /// The object on the page's window that answers the steps.
    public let name: String
}

/// What Android's page script (`metadata-runtime.js`) is asked.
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

    /// The page sends a request for it.
    var sends: Bool {
        switch self {
        case .guest, .fetch: true
        default: false
        }
    }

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
        }
    }

    public var arguments: [any Sendable] {
        switch self {
        case .status, .guest, .client, .complete: []
        case .bind(let user, let token): [user, token]
        case .fetch(let url, let maximum, let timeoutMs, let item, let bearer): [url, maximum, timeoutMs, item, bearer]
        case .reply(let handle), .release(let handle): [handle]
        case .body(let handle, let from): [handle, from]
        case .select(let playback, let drm, let slot, let mediaToken): [playback, drm, slot, mediaToken]
        }
    }
}
