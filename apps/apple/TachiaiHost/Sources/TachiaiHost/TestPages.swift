#if DEBUG
import CryptoKit
import Foundation
import TachiaiCore

extension ProviderPages {
    /// For UI tests: records and keys that end with the launch, and answers
    /// made here in place of Twitch's, which approve a sign-in at its second
    /// poll.
    public static func test() -> ProviderPages {
        let twitch = TestTwitch()
        let directory = FileManager.default.temporaryDirectory.appending(path: "test-\(UUID().uuidString)")
        let records = RecordStore(directory: directory, keys: TestKeys())
        let routes = ProviderRoutes(records: records, owner: RouteEngineOwner(bridge: TestBridge()))
        return ProviderPages(records: records, oauth: twitch, api: twitch, routes: routes)
    }
}

/// Starts no route.
private struct TestBridge: RouteBridge {
    struct Unavailable: Error {}

    func wireGuard(_ transport: String) throws -> any RouteEngine { throw Unavailable() }
    func httpProxy(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { throw Unavailable() }
    func socks5(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { throw Unavailable() }
}

private final class TestKeys: RecordKeys, @unchecked Sendable {
    private let lock = NSLock()
    private var keys: [String: SymmetricKey] = [:]

    func find(_ name: String) throws(RecordError) -> SymmetricKey? { lock.withLock { keys[name] } }
    func create(_ name: String) throws(RecordError) -> SymmetricKey {
        let key = SymmetricKey(size: .bits256)
        lock.withLock { keys[name] = key }
        return key
    }
    func delete(_ name: String) throws(RecordError) { lock.withLock { keys[name] = nil } }
}

private actor TestTwitch: TwitchOAuthExchange, TwitchExchange {
    private var polls = 0

    func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        switch request.endpoint {
        case .device:
            polls = 0
            return TwitchAnswer(
                status: 200,
                body: #"{"device_code":"test-device-code-0123456789","expires_in":1800,"interval":5,"user_code":"ABCDWXYZ","#
                    + #""verification_uri":"https://www.twitch.tv/activate?public=true&device-code=ABCDWXYZ"}"#)
        case .token:
            polls += 1
            guard polls > 1 else {
                return TwitchAnswer(status: 400, body: #"{"status":400,"message":"authorization_pending"}"#)
            }
            return TwitchAnswer(
                status: 200,
                body: #"{"access_token":"testaccess0123456789012345678","refresh_token":"testrefresh012345678901234567","#
                    + #""expires_in":14400,"scope":["user:read:follows"],"token_type":"bearer"}"#)
        case .validate:
            return TwitchAnswer(
                status: 200,
                body: #"{"client_id":"ue6666qo983tsx6so1t0vnawi233wa","login":"viewer","scopes":["user:read:follows"],"#
                    + #""user_id":"9000","expires_in":14400}"#)
        case .revoke: return TwitchAnswer(status: 200, body: nil)
        }
    }

    func send(_ request: TwitchRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        switch URLComponents(string: request.url)?.path {
        case "/helix/channels/followed":
            TwitchAnswer(
                status: 200,
                body: list(([(40_934_651, "MidnightSumo"), (2, "Test channel")] + (3...14).map { ($0, "Test channel \($0)") }).map {
                    #"{"broadcaster_id":"\#($0.0)","broadcaster_login":"c\#($0.0)","broadcaster_name":"\#($0.1)","#
                        + #""followed_at":"2022-05-24T22:22:08Z"}"#
                }))
        case "/helix/streams/followed": TwitchAnswer(status: 200, body: list([live]))
        case "/helix/search/channels":
            TwitchAnswer(
                status: 200,
                body: list([#"{"id":"2","broadcaster_login":"c2","display_name":"Test channel","is_live":false,"title":"Test"}"#]))
        case "/helix/videos":
            // Enough for a second page.
            TwitchAnswer(
                status: 200,
                body: value("after", request) == nil
                    ? list((1...20).map { video($0, of: value("user_id", request)) }, next: "more")
                    : list((21...25).map { video($0, of: value("user_id", request)) }))
        case "/gql":
            // Continue watching's made-up token is refused, as Twitch does.
            if request.headers.contains(where: { $0.value.hasSuffix(twitchContinueWatchingPolicy().sentinelToken) }) {
                TwitchAnswer(status: 401, body: "{}", contentType: "application/json")
            } else {
                TwitchAnswer(
                    status: 200, body: #"{"data":{"currentUser":{"id":"9000","viewedVideos":{"edges":[]}}}}"#,
                    contentType: "application/json")
            }
        case "/helix/users":
            TwitchAnswer(
                status: 200, body: #"{"data":[{"id":"40934651","login":"midnightsumo","display_name":"MidnightSumo"}]}"#)
        case "/helix/streams": TwitchAnswer(status: 200, body: list([live]))
        case "/helix/schedule": TwitchAnswer(status: 404, body: "{}")
        default: throw TwitchUnanswered()
        }
    }

    private let live = #"{"id":"1","user_id":"40934651","user_login":"midnightsumo","user_name":"MidnightSumo","type":"live","title":"Sumo"}"#

    private func list(_ rows: [String], next: String? = nil) -> String {
        let cursor = next.map { #"{"cursor":"\#($0)"}"# } ?? "{}"
        return #"{"data":[\#(rows.joined(separator: ","))],"pagination":\#(cursor)}"#
    }

    private func value(_ name: String, _ request: TwitchRequest) -> String? {
        URLComponents(string: request.url)?.queryItems?.first { $0.name == name }?.value
    }

    private func video(_ number: Int, of channel: String?) -> String {
        #"{"id":"\#(2_300_000_000 + number)","stream_id":null,"user_id":"\#(channel ?? "")","user_login":"midnightsumo","#
            + #""user_name":"MidnightSumo","title":"Sumo day \#(number)","created_at":"2026-10-10T00:00:00Z","#
            + #""published_at":"2026-10-10T00:00:00Z","type":"archive","duration":"1h2m3s"}"#
    }
}
#endif
