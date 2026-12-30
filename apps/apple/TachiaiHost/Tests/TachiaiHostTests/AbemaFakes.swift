import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

extension ProviderPages {
    convenience init(
        accounts: TwitchAccounts, records: RecordStore, routes: ProviderRoutes, api: any TwitchExchange, clock: AccountClock
    ) {
        self.init(accounts: accounts, records: records, routes: routes, api: { _ in api }, clock: clock)
    }

    convenience init(
        accounts: TwitchAccounts, records: RecordStore, routes: ProviderRoutes,
        api: @escaping @Sendable (String) -> any TwitchExchange, clock: AccountClock
    ) {
        self.init(accounts: accounts, records: records, routes: routes, api: api, abema: .unused, clock: clock)
    }
}

extension AbemaParts {
    /// For tests that reach no ABEMA list.
    static let unused = FakeAbema().parts
}

/// ABEMA's guests and public answers. Its pages answer as Android's page
/// script does, without a web view.
actor FakeAbema: AbemaCodeSource, AbemaPages, AbemaConnecting {
    enum Answer {
        case body(String)
        /// Any other answer, in the page's word for it.
        case refused(String)
        /// It does not come until the page ends.
        case held
    }

    static let user = "guest-1"

    /// The answers of requests a guest makes, by address.
    private var answers: [String: Answer] = [:]
    var channels = AbemaPublicAnswer(status: 200, contentType: "application/json", body: Data(#"{"channels":[]}"#.utf8))
    private(set) var opened: [AbemaPageContents] = []
    private(set) var ended = 0
    /// The system ended the pages' process.
    var crashed = false
    /// Every address a guest asked for, in order.
    private(set) var asked: [String] = []
    private(set) var publicRequests: [AbemaPublicRequest] = []
    /// Saved routes, or all, do not reach ABEMA.
    var unreached: Unreached?
    /// The channel list does not answer until its request is stopped.
    private var holdsChannels = false
    enum Unreached { case saved, all }
    private(set) var selected: [String] = []
    /// The path of each page, public request and reading of the code.
    private(set) var paths: [RoutePath] = []

    nonisolated var parts: AbemaParts {
        AbemaParts(
            helper: AbemaHelper(
                control: "control __ABEMA_REQUEST_MS__ __DASH_MANIFEST_BYTES__",
                initialize: "start('__NONCE__', '__OPERATION__'__ACCOUNT_ARGUMENT__)", playback: "playback __ABEMA_REQUEST_MS__"),
            code: self, pages: self, connection: self)
    }

    func set(_ request: AbemaRequest, _ body: String) { answer(abemaRequestUrl(request: request)!, .body(body)) }
    func set(_ request: AbemaRequest, refused: String) { answer(abemaRequestUrl(request: request)!, .refused(refused)) }
    func hold(_ request: AbemaRequest) { answer(abemaRequestUrl(request: request)!, .held) }
    func answer(_ url: String, _ answer: Answer) { answers[url] = answer }
    func crash() { crashed = true }
    func fail(_ unreached: Unreached?) { self.unreached = unreached }
    func hold(channels: Bool) { holdsChannels = channels }
    func set(channels: AbemaPublicAnswer) { self.channels = channels }
    func set(channels names: [(String, String)]) {
        let rows = names.map { #"{"id":"\#($0.0)","name":"\#($0.1)"}"# }.joined(separator: ",")
        channels.body = Data(#"{"channels":[\#(rows)]}"#.utf8)
    }

    func code(through path: RoutePath) async throws -> AbemaCode {
        paths.append(path)
        return AbemaCode(application: "application", support: "support", legacy: "legacy", utilities: "utilities")
    }

    func get(_ request: AbemaPublicRequest, through path: RoutePath) async throws -> AbemaPublicAnswer {
        paths.append(path)
        publicRequests.append(request)
        if holdsChannels { try await Task.sleep(for: .seconds(60)) }
        if unreached == .all || unreached == .saved && path.route != nil {
            throw AbemaUnanswered(transport: transportErrorRecord(kind: .connect))
        }
        return channels
    }

    func open(_ contents: AbemaPageContents, through path: RoutePath) async throws -> any AbemaPage {
        paths.append(path)
        opened.append(contents)
        return Page(abema: self)
    }

    fileprivate func ask(_ url: String) -> Answer {
        asked.append(url)
        return answers[url] ?? .refused("HTTP_404")
    }
    fileprivate func select(_ playback: String) { selected.append(playback) }
    fileprivate func end() { ended += 1 }

    /// The steps of `metadata-runtime.js`, in its order.
    private actor Page: AbemaPage {
        private enum Held { case text(String), failed, pending }

        private let abema: FakeAbema
        private var checks = 0
        private var bound = false
        /// The guest's own profile was read, then the device challenge (a
        /// TV sign-in's device link).
        private var profiled = false
        private var challenged: String?
        private var replies: [Held] = []
        private var failure: String?
        private var ended = false

        init(abema: FakeAbema) { self.abema = abema }

        func close() async {
            // Closed twice when its read is cancelled.
            guard !ended else { return }
            ended = true
            await abema.end()
        }

        func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? {
            guard !ended, await !abema.crashed else {
                ended = true
                throw AbemaPageEnded()
            }
            if failure != nil, step != .status { return nil }
            switch step {
            case .status:
                checks += 1
                if let failure { return #"{"state":"REFUSED","failure":"\#(failure)"}"# }
                return checks == 1 ? nil : #"{"state":"\#(checks == 2 ? "MODULES" : "READY")","failure":"NONE"}"#
            case .guest:
                return hold(.text(#"{"user_id":"\#(FakeAbema.user)","access_token":"\#(canaryToken)","refresh_token":"\#(canaryToken)"}"#))
            case .bind(let user, let token):
                bound = user == FakeAbema.user && token == canaryToken
                return bound ? "true" : "false"
            case .fetch(let url, _, _, let item, let bearer):
                guard bound, bearer == url.hasPrefix("https://api.p-c3-e.abema-tv.com/") else { return nil }
                switch await abema.ask(url) {
                case .body(let body):
                    if url == abemaRequestUrl(request: .profile(userId: FakeAbema.user)) { profiled = true }
                    return hold(.text(body))
                case .held: return hold(.pending)
                case .refused(let reason):
                    if item { return hold(.failed) }
                    let prefix = ["series": "SERIES_", "contentlist": "SERIES_", "search": "SEARCH_", "programs": "EPISODE_",
                                  "slots": "SLOT_", "timetable": "SCHEDULE_", "token": "REPLAY_"].first { url.contains($0.key) }?.value
                    failure = (prefix ?? "") + reason
                    return hold(.pending)
                }
            case .reply(let handle):
                switch replies[handle - 1] {
                case .text(let text): return #"{"state":"DONE","length":\#(text.utf16.count)}"#
                case .failed: return #"{"state":"FAILED"}"#
                case .pending: return #"{"state":"PENDING"}"#
                }
            case .body(let handle, let from):
                guard case .text(let text) = replies[handle - 1] else { return nil }
                // In pieces.
                let units = Array(text.utf16)
                return String(decoding: units[from..<min(from + 700, units.count)], as: UTF16.self)
            case .release: return nil
            case .client: return #"{"language":"en-US","timeZone":"Asia/Tokyo"}"#
            case .select(let playback, _, let slot, let token):
                await abema.select(playback)
                return #"{"uri":"\#(FakeAbema.manifest(slot, token))"}"#
            case .complete: return bound ? "true" : "false"
            case .challengeBody(let clientId):
                guard profiled, challenged == nil, clientId == FakeAbema.user else { return nil }
                challenged = #"{"client_id":"\#(clientId)"}"#
                return challenged
            case .challenge:
                guard challenged != nil, let url = abemaRequestUrl(request: .deviceAuthorization) else { return nil }
                switch await abema.ask(url) {
                case .body(let body): return hold(.text(body))
                case .held: return hold(.pending)
                case .refused(let reason):
                    failure = "CHALLENGE_" + reason
                    return hold(.pending)
                }
            case .tokenBody(let deviceCode, let expiresIn):
                guard challenged != nil, (1...3600).contains(expiresIn) else { return nil }
                return #"{"client_id":"\#(FakeAbema.user)","device_code":"\#(deviceCode)","#
                    + #""grant_type":"urn:ietf:params:oauth:grant-type:device_code","device_type":3}"#
            case .next, .locale, .token, .mediaToken, .program, .programSource, .metadata, .refuse, .channels, .channelSource,
                .license, .ready, .begin, .take, .region, .regionCheck, .slot, .linear, .slotSource, .context, .modernChannels, .account:
                return nil
            }
        }

        private func hold(_ held: Held) -> String {
            replies.append(held)
            return String(replies.count)
        }
    }

    static func manifest(_ slot: String, _ token: String) -> String {
        "https://vod-abematv.akamaized.net/slot/\(slot)/playlist.mpd?t=\(token)&enc=clear&dt=pc_unknown&ut=1&ccf=0"
    }
}
