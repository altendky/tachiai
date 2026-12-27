import CryptoKit
import Foundation
import TachiaiCore

/// Android's page scripts, as their files hold them: the lists' with the one
/// that starts it, and playback's.
public struct AbemaHelper: Sendable {
    let control: String
    let initialize: String
    let playback: String

    public init(control: String, initialize: String, playback: String) {
        self.playback = playback
        self.control = control
        self.initialize = initialize
    }

    /// The page's scripts in Android's order, for one guest's read.
    func scripts(_ code: AbemaCode) -> [String] {
        [
            Self.filled(
                control,
                [
                    "__ABEMA_REQUEST_MS__": String(abemaRequestLimits().requestMs),
                    "__DASH_MANIFEST_BYTES__": String(dashManifestLimits().bytes),
                ]),
            code.support, code.utilities, code.application, code.legacy,
        ]
    }

    func start(nonce: String, operation: String) -> String {
        Self.filled(initialize, ["__NONCE__": nonce, "__OPERATION__": operation, "__ACCOUNT_ARGUMENT__": ""])
    }

    /// The scripts of the page that prepares an episode.
    func playbackScripts(_ code: AbemaCode) -> [String] {
        [
            Self.filled(playback, ["__ABEMA_REQUEST_MS__": String(abemaRequestLimits().requestMs)]),
            code.support, code.utilities, code.application, code.legacy,
        ]
    }

    /// Android's start line, with the streams this app's player plays. The
    /// page then signs its guest in, or, when `deferred`, waits for the
    /// feed's account or `GUEST` (`AbemaPageAccount`, #1777).
    func playbackStart(nonce: String, episode: String, plays: [AbemaReplayDelivery], deferred: Bool = false) -> String {
        "window.__tachiaiStartNativeBootstrap('\(nonce)', true, '\(episode)', undefined, undefined, undefined, false, false, "
            + "false, false, \(deferred), \(abemaReplayDeliveryArgument(playable: plays)));"
    }

    /// Android's start line for a configured channel, whose page asks
    /// ABEMA's selector for DASH (#1733). The page then signs its guest in,
    /// or, when `deferred`, waits for the feed's account or `GUEST` (#1777).
    func channelStart(nonce: String, channel: String, deferred: Bool = false) -> String {
        "window.__tachiaiStartNativeBootstrap('\(nonce)', false, undefined, '\(channel)', undefined, undefined, false, false, "
            + "false, false, \(deferred));"
    }

    /// Android's start line for a broadcast slot, `channel/slot` (#1747): a
    /// replay whose slot, while it airs, plays its live channel
    /// (continuous). The page then signs its guest in, or, when `deferred`,
    /// waits for the feed's account or `GUEST` (#1813).
    func slotStart(nonce: String, slot: String, deferred: Bool = false) -> String {
        "window.__tachiaiStartNativeBootstrap('\(nonce)', true, undefined, undefined, '\(slot)', undefined, false, false, "
            + "true, false, \(deferred));"
    }

    private static func filled(_ script: String, _ values: [String: String]) -> String {
        values.reduce(script) { $0.replacingOccurrences(of: $1.key, with: $1.value) }
    }
}

/// ABEMA's public code, unchanged.
struct AbemaCode: Sendable {
    let application: String
    let support: String
    let legacy: String
    let utilities: String
}

protocol AbemaCodeSource: Sendable {
    /// What is not kept yet is read on `path`.
    func code(through path: RoutePath) async throws -> AbemaCode
}

/// Reads ABEMA's public code from its address once and keeps it (Android's
/// `AbemaPublicBundleCache`). Only code the core knows, byte for byte, is kept
/// or used.
struct AbemaBundles: AbemaCodeSource {
    private struct Refused: Error {}

    /// Holds nothing else, and may be emptied by the system.
    let directory: URL
    let connection: any AbemaConnecting

    func code(through path: RoutePath) async throws -> AbemaCode {
        let bundles = abemaPublicBundles()
        func read(_ role: String) async throws -> String {
            guard let bundle = bundles.first(where: { $0.role == role }) else { throw Refused() }
            return String(decoding: try await file(bundle, through: path), as: UTF8.self)
        }
        async let application = read("application")
        async let support = read("support")
        async let legacy = read("legacy")
        async let utilities = read("utilities")
        return try await AbemaCode(application: application, support: support, legacy: legacy, utilities: utilities)
    }

    private func file(_ bundle: AbemaPublicBundle, through path: RoutePath) async throws -> Data {
        let kept = directory.appending(path: "application-\(bundle.sha256).js")
        if let file = try? Data(contentsOf: kept), Self.known(file, bundle) { return file }
        let limits = abemaPublicBundleLimits()
        let answer = try await connection.get(
            AbemaPublicRequest(
                url: bundle.url, accept: "application/javascript, text/javascript", timeoutMs: Int64(limits.readMs),
                budgetMs: Int64(limits.totalMs), answerBytes: Int(limits.maximumBytes)), through: path)
        guard
            abemaPublicBundleResponse(
                expectedBytes: bundle.size, status: answer.status, contentType: answer.contentType,
                contentLength: answer.contentLength, contentEncoding: answer.contentEncoding) == .accepted,
            let file = answer.body, Self.known(file, bundle)
        else { throw Refused() }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? file.write(to: kept, options: .atomic)
        return file
    }

    private static func known(_ file: Data, _ bundle: AbemaPublicBundle) -> Bool {
        file.count == Int(bundle.size) && SHA256.hash(data: file).map { String(format: "%02x", $0) }.joined() == bundle.sha256
    }
}

/// Sends ABEMA's plain public requests, which need no guest: its channel list
/// and its code.
public protocol AbemaConnecting: Sendable {
    func get(_ request: AbemaPublicRequest, through path: RoutePath) async throws -> AbemaPublicAnswer
}

/// ABEMA gave no answer.
struct AbemaUnanswered: Error {
    /// How the connection failed, which decides whether the provider's next
    /// route may be tried.
    let transport: TransportRecord?

    init(transport: TransportRecord?) { self.transport = transport }

    /// Nil for another error.
    init?(_ error: any Error) {
        switch error {
        case let error as AbemaUnanswered: self = error
        // A route's peer may be out of reach for now. Nothing was sent.
        case RouteRefused.notStarted(.failed): transport = transportErrorRecord(kind: .connect)
        default: return nil
        }
    }
}

public struct AbemaPublicRequest: Equatable, Sendable {
    public let url: String
    let accept: String
    /// Waiting for the next bytes, and the whole request.
    let timeoutMs: Int64
    let budgetMs: Int64
    /// A longer answer has no body.
    let answerBytes: Int
}

public struct AbemaPublicAnswer: Sendable {
    var status: Int32
    var contentType: String?
    var contentLength: Int64?
    var contentEncoding: String?
    var retryAfter: String?
    var body: Data?
    /// How it got its connection, when that was measured.
    var timing: AbemaRequestTiming?
}
