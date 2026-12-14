import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// A clock the test moves. A wait moves it to its end.
final class FakeClock: @unchecked Sendable {
    private let lock = NSLock()
    private var ms: Int64 = 0

    var nowMs: Int64 { lock.withLock { ms } }
    func advance(_ by: Int64) { lock.withLock { ms += by } }

    var clock: AccountClock {
        AccountClock(
            monotonicMs: { 1_000_000 + self.nowMs }, wallMs: { 1_800_000_000_000 + self.nowMs },
            sleep: { ms in
                try Task.checkCancellation()
                self.advance(ms)
                await Task.yield()
            })
    }
}

/// Twitch's account endpoints. Its refresh tokens work once, and it notes
/// when one is sent again.
actor FakeAccountServer: TwitchOAuthExchange {
    /// What happens to the next request of an endpoint.
    enum Fault {
        /// It never reaches Twitch, and the app waits until it is cancelled.
        case heldBefore
        /// Twitch acts on it, and the app waits until it is cancelled or
        /// `release` answers.
        case heldAfter
        /// Twitch acts on it, and the answer is lost.
        case lostAnswer
        /// The network is not there, at once or once `release` was called.
        case unreached
        case heldUnreached
        case status(Int32)
    }

    private(set) var sent: [TwitchOauthEndpoint] = []
    /// Token requests the app made, whether or not they reached Twitch.
    private(set) var tokenTries = 0
    private(set) var reused = false
    /// Requests that waited to be cancelled or released.
    private(set) var holds = 0
    private(set) var revoked: [String] = []
    private var issued = 0
    private var valid: Set<String> = []
    private var refreshes: Set<String> = []
    private var used: Set<String> = []
    private var faults: [(endpoint: TwitchOauthEndpoint, fault: Fault)] = []
    private var released = false
    /// Answers given to polls before the user approves.
    private var pending: [String]
    private let lifetimeS = 14_400

    init(pending: [String] = []) { self.pending = pending }

    func next(_ endpoint: TwitchOauthEndpoint, _ fault: Fault) { faults.append((endpoint, fault)) }
    func release() { released = true }
    func count(_ endpoint: TwitchOauthEndpoint) -> Int { sent.filter { $0 == endpoint }.count }
    /// Twitch no longer accepts the access tokens it gave.
    func expire() { valid = [] }
    func isLatest(_ token: TwitchToken) -> Bool { token.reveal() == access(issued) }

    func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        var fault: Fault?
        if let index = faults.firstIndex(where: { $0.endpoint == request.endpoint }) { fault = faults.remove(at: index).fault }
        if request.endpoint == .token { tokenTries += 1 }
        switch fault {
        case .heldBefore: try await hold()
        case .unreached: throw TwitchUnanswered(unreached: true, transport: transportErrorRecord(kind: .dns))
        case .heldUnreached:
            try await hold()
            throw TwitchUnanswered(unreached: true)
        default: break
        }
        sent.append(request.endpoint)
        if case .status(let status) = fault { return TwitchAnswer(status: status, body: #"{"message":"fault"}"#) }
        let answer = answer(request)
        switch fault {
        case .heldAfter: try await hold()
        case .lostAnswer: throw TwitchUnanswered()
        default: break
        }
        return answer
    }

    private func hold() async throws(TwitchUnanswered) {
        holds += 1
        while !released {
            do { try await Task.sleep(for: .milliseconds(1)) } catch { throw TwitchUnanswered() }
        }
    }

    private func access(_ number: Int) -> String { "\(canaryToken)a\(number)" }
    private func refresh(_ number: Int) -> String { "\(canaryToken)r\(number)" }

    private func answer(_ request: TwitchOAuthRequest) -> TwitchAnswer {
        var form: [String: String] = [:]
        for item in URLComponents(string: "?" + (request.form ?? ""))?.queryItems ?? [] { form[item.name] = item.value }
        switch request.endpoint {
        case .device:
            return TwitchAnswer(
                status: 200,
                body: #"{"device_code":"\#(canaryToken)device","expires_in":1800,"interval":5,"user_code":"ABCDWXYZ","#
                    + #""verification_uri":"https://www.twitch.tv/activate?public=true&device-code=ABCDWXYZ"}"#)
        case .token:
            if let token = form["refresh_token"] {
                guard refreshes.remove(token) != nil else {
                    if used.contains(token) { reused = true }
                    return TwitchAnswer(status: 400, body: #"{"status":400,"message":"Invalid refresh token"}"#)
                }
                used.insert(token)
            } else if !pending.isEmpty {
                return TwitchAnswer(status: 400, body: #"{"status":400,"message":"\#(pending.removeFirst())"}"#)
            }
            issued += 1
            valid.insert(access(issued))
            refreshes.insert(refresh(issued))
            return TwitchAnswer(
                status: 200,
                body: #"{"access_token":"\#(access(issued))","refresh_token":"\#(refresh(issued))","#
                    + #""expires_in":\#(lifetimeS),"scope":["user:read:follows"],"token_type":"bearer"}"#)
        case .validate:
            let token = request.authorization?.split(separator: " ").last.map(String.init) ?? ""
            guard valid.contains(token) else {
                return TwitchAnswer(status: 401, body: #"{"status":401,"message":"invalid access token"}"#)
            }
            return TwitchAnswer(
                status: 200,
                body: #"{"client_id":"ue6666qo983tsx6so1t0vnawi233wa","login":"viewer","scopes":["user:read:follows"],"#
                    + #""user_id":"9000","expires_in":\#(lifetimeS)}"#)
        case .revoke:
            if let token = form["token"] {
                revoked.append(token)
                valid.remove(token)
            }
            return TwitchAnswer(status: 200, body: nil)
        }
    }

    func wasRevoked(_ number: Int) -> Bool { revoked.contains(access(number)) }
}

/// Background time, and how often it was asked for and given back.
final class FakeBackground: @unchecked Sendable {
    private let lock = NSLock()
    private var counts = (begun: 0, ended: 0)

    var begun: Int { lock.withLock { counts.begun } }
    var ended: Int { lock.withLock { counts.ended } }

    var time: BackgroundTime {
        BackgroundTime {
            self.lock.withLock { self.counts.begun += 1 }
            return { self.lock.withLock { self.counts.ended += 1 } }
        }
    }
}

/// One launch of the app over records that outlive it.
final class AccountLaunch: Sendable {
    static let instance = providerRegistryUncommittedDefault().instances[1].id
    let accounts: TwitchAccounts
    let records: RecordStore

    init(
        _ directory: URL, _ keys: FakeKeys, _ server: FakeAccountServer, _ clock: FakeClock,
        background: BackgroundTime = .none
    ) async {
        records = RecordStore(directory: directory, keys: keys)
        accounts = TwitchAccounts(records: records, exchange: server, clock: clock.clock, background: background)
        await accounts.setForeground(true)
    }

    var account: TwitchAccount { get async { await accounts.account(Self.instance) } }

    func token(refused: TwitchToken? = nil) async -> Result<TwitchToken, TwitchAccessRefusal> {
        do { return .success(try await accounts.token(for: Self.instance, refused: refused)) } catch { return .failure(error) }
    }
}

/// Waits until `condition` holds, for at most five seconds.
func eventually(
    isolation: isolated (any Actor)? = #isolation, _ condition: () async -> Bool, file: StaticString = #filePath,
    line: UInt = #line
) async {
    for _ in 0..<2500 {
        if await condition() { return }
        try? await Task.sleep(for: .milliseconds(2))
    }
    XCTFail("It never held", file: file, line: line)
}
