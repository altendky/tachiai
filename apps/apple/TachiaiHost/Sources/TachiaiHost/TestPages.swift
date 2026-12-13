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
        return ProviderPages(records: RecordStore(directory: directory, keys: TestKeys()), oauth: twitch, api: twitch)
    }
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
        case "/helix/users":
            TwitchAnswer(
                status: 200, body: #"{"data":[{"id":"40934651","login":"midnightsumo","display_name":"MidnightSumo"}]}"#)
        case "/helix/streams":
            TwitchAnswer(
                status: 200,
                body: #"{"data":[{"id":"1","user_id":"40934651","user_login":"midnightsumo","user_name":"MidnightSumo","#
                    + #""type":"live","title":"Sumo"}],"pagination":{}}"#)
        case "/helix/schedule": TwitchAnswer(status: 404, body: "{}")
        default: throw TwitchUnanswered()
        }
    }
}
#endif
