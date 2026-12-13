import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Checks, refreshes, sign-ins and Forget of a saved Twitch account, stopped
/// at each step. No request reaches Twitch.
final class TwitchAccountTests: XCTestCase {
    private let keys = FakeKeys()
    private let clock = FakeClock()
    private var directory: URL!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func launch(_ server: FakeAccountServer, policy: TwitchUpkeepPolicy = TwitchUpkeepPolicy()) async -> AccountLaunch {
        await AccountLaunch(directory, keys, server, clock, policy: policy)
    }

    /// A launch with an account just connected.
    private func connected(
        _ server: FakeAccountServer, policy: TwitchUpkeepPolicy = TwitchUpkeepPolicy()
    ) async -> AccountLaunch {
        let app = await launch(server, policy: policy)
        let end = await app.account.connect { _ in }
        XCTAssertEqual(end, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
        return app
    }

    /// The saved pair's stated expiry has passed, so the next check refreshes.
    private func passExpiry() { clock.advance(15_000_000) }

    private func state(_ app: AccountLaunch) async -> TwitchAccountState { await app.account.validate().state }

    private var file: URL { directory.appendingPathComponent("model-twitch-grant-\(AccountLaunch.instance).enc") }

    // MARK: Connect

    func testASignInIsSavedAndUsed() async throws {
        let server = FakeAccountServer(pending: ["authorization_pending", "slow_down", "authorization_pending"])
        let app = await launch(server)
        let before = await app.account.summary()
        XCTAssertEqual(before.state, .missing)

        let shown = Shown()
        let end = await app.account.connect { shown.add($0) }
        XCTAssertEqual(end, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
        let activation = await shown.activation
        XCTAssertEqual(activation?.userCode, "ABCDWXYZ")
        XCTAssertEqual(activation?.link, "https://www.twitch.tv/activate?public=true&device-code=ABCDWXYZ")
        let polls = await server.count(.token)
        XCTAssertEqual(polls, 4)

        // The sign-in's own validation still holds, so nothing is sent.
        let sent = await server.sent.count
        let token = try await app.token().get()
        let latest = await server.isLatest(token)
        XCTAssertTrue(latest)
        let sentAfter = await server.sent.count
        XCTAssertEqual(sentAfter, sent)

        // Another launch validates the saved pair.
        let relaunched = await launch(server)
        let summary = await relaunched.account.summary()
        XCTAssertEqual(summary.state, .unverified)
        let state = await state(relaunched)
        XCTAssertEqual(state, .connected)
    }

    func testPollingStopsWhileTheAppIsAway() async throws {
        let server = FakeAccountServer(pending: ["authorization_pending"])
        await server.next(.token, .heldAfter)
        let app = await launch(server)
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        // The user opens the browser while the first poll waits.
        await eventually { await server.count(.token) == 1 }
        await app.accounts.setForeground(false)
        await server.release()
        try await Task.sleep(for: .milliseconds(50))
        let away = await server.count(.token)
        XCTAssertEqual(away, 1)

        await app.accounts.setForeground(true)
        let result = await end.value
        XCTAssertEqual(result, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
    }

    /// Back from the browser before the network is, and gone again while a
    /// poll is repeated: the next poll waits for the return.
    func testLeavingWhileAPollIsRepeatedWaitsForTheReturn() async throws {
        let server = FakeAccountServer(pending: ["authorization_pending"])
        for fault in [FakeAccountServer.Fault.unreached, .heldUnreached, .unreached] { await server.next(.token, fault) }
        let app = await launch(server)
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        await eventually { await server.tokenTries == 2 }
        await app.accounts.setForeground(false)
        clock.advance(40_000)
        await server.release()
        try await Task.sleep(for: .milliseconds(50))
        let away = await server.tokenTries
        XCTAssertEqual(away, 2)

        // Its first poll then does not reach Twitch either.
        await app.accounts.setForeground(true)
        let result = await end.value
        XCTAssertEqual(result, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
        let tries = await server.tokenTries
        XCTAssertEqual(tries, 5)
    }

    /// The core's time to accept a token begins with the poll that got it.
    func testATokenFromARepeatedPollIsSaved() async {
        let server = FakeAccountServer()
        await server.next(.token, .unreached)
        await server.next(.token, .heldAfter)
        let app = await launch(server)
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        await eventually { await server.count(.token) == 1 }
        clock.advance(28_000)
        await server.release()
        let result = await end.value
        XCTAssertEqual(result, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
        let state = await state(app)
        XCTAssertEqual(state, .connected)
    }

    func testPollsThatNeverReachTwitchEndTheSignIn() async {
        let server = FakeAccountServer()
        for _ in 0..<20 { await server.next(.token, .unreached) }
        let app = await launch(server)
        let result = await app.account.connect { _ in }
        XCTAssertEqual(result, .failed(.auth(failure: .network)))
        // One every five seconds, for thirty.
        let tries = await server.tokenTries
        XCTAssertEqual(tries, 7)
    }

    func testASignInTheAppDidNotSurviveNeedsReconnecting() async {
        let server = FakeAccountServer()
        await server.next(.token, .heldBefore)
        let app = await launch(server)
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        await eventually { await server.count(.device) == 1 }

        let relaunched = await launch(server)
        let state = await state(relaunched)
        XCTAssertEqual(state, .reconnectRequired)
        let token = await relaunched.token()
        XCTAssertEqual(token, .failure(TwitchAccessRefusal(.loginRejected)))

        end.cancel()
        let result = await end.value
        XCTAssertEqual(result, .cancelled)
    }

    func testATokenThatWasNotKeptIsRevoked() async {
        let server = FakeAccountServer()
        await server.next(.validate, .heldBefore)
        let app = await launch(server)
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        await eventually { await server.count(.token) == 1 }
        end.cancel()
        let result = await end.value
        XCTAssertEqual(result, .cancelled)
        await eventually { await server.wasRevoked(1) }
        let state = await state(app)
        XCTAssertEqual(state, .reconnectRequired)
    }

    func testATokenInARecordThatCannotBeReadIsNotRevoked() async {
        let server = FakeAccountServer()
        let app = await launch(server)
        let account = await app.account
        await server.next(.validate, .heldAfter)
        let end = Task { await account.connect { _ in } }
        await eventually { await server.count(.validate) == 1 }
        keys.refuse(.keyUnavailable(status: -25308))
        await server.release()
        _ = await end.value
        // The check after a sign-in has ended by then.
        try? await Task.sleep(for: .milliseconds(50))
        let revocations = await server.count(.revoke)
        XCTAssertEqual(revocations, 0)
    }

    func testReconnectingRevokesTheEarlierToken() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        _ = await app.account.connect { _ in }
        let first = await server.wasRevoked(1)
        let second = await server.wasRevoked(2)
        XCTAssertTrue(first)
        XCTAssertFalse(second)
        let state = await state(app)
        XCTAssertEqual(state, .connected)
    }

    // MARK: Refresh

    func testCallersTogetherRefreshOnce() async throws {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        let before = await server.count(.token)
        let tokens = await withTaskGroup(of: Result<TwitchToken, TwitchAccessRefusal>.self) { group in
            for _ in 0..<8 { group.addTask { await app.token() } }
            return await group.reduce(into: []) { $0.append($1) }
        }
        for token in tokens {
            let latest = await server.isLatest(try token.get())
            XCTAssertTrue(latest)
        }
        let refreshes = await server.count(.token) - before
        XCTAssertEqual(refreshes, 1)
        let reused = await server.reused
        XCTAssertFalse(reused)
    }

    func testARefusedTokenIsRefreshedOnceForEveryFeed() async throws {
        let server = FakeAccountServer()
        let app = await connected(server)
        let token = try await app.token().get()
        await server.expire()
        let before = await server.count(.token)
        async let a = app.token(refused: token)
        async let b = app.token(refused: token)
        let (first, second) = (try await a.get(), try await b.get())
        XCTAssertEqual(first, second)
        XCTAssertNotEqual(first, token)
        let refreshes = await server.count(.token) - before
        XCTAssertEqual(refreshes, 1)
    }

    func testACheckNobodyWaitsForAnyMoreIsNotMade() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let account = await app.account
        let before = await server.count(.validate)
        await server.next(.validate, .heldAfter)
        let started = Task { await account.validate() }
        await eventually { await server.count(.validate) == before + 1 }
        let queued = (0..<3).map { _ in Task { await account.validate() } }
        for check in queued { check.cancel() }
        // One that began goes on.
        started.cancel()
        await server.release()
        let first = await started.value
        XCTAssertEqual(first.state, .connected)
        for check in queued {
            let state = await check.value.state
            XCTAssertEqual(state, .superseded)
        }
        let after = await server.count(.validate)
        XCTAssertEqual(after, before + 1)
    }

    func testACallerThatGaveUpDoesNotStopTheRefresh() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.token, .heldAfter)
        let before = await server.count(.token)
        let caller = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        caller.cancel()
        await server.release()
        let state = await state(app)
        XCTAssertEqual(state, .connected)
        let refreshes = await server.count(.token) - before
        XCTAssertEqual(refreshes, 1)
    }

    func testAnAppEndedBeforeTheRefreshRequestNeverSendsItsToken() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.token, .heldBefore)
        let before = await server.count(.token)
        // The app ends with the marker stored and the request not yet sent.
        let ended = Task { await app.token() }
        await eventually { await self.isMarker() }
        await assertReconnectNeeded(server, tokenRequests: before)
        ended.cancel()
    }

    func testAnAppEndedAfterTheRefreshRequestNeverSendsItsTokenAgain() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.token, .heldAfter)
        let before = await server.count(.token)
        let ended = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        await assertReconnectNeeded(server, tokenRequests: before + 1)
        ended.cancel()
    }

    func testAnAppEndedBeforeTheNewPairIsSavedNeedsReconnecting() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.validate, .heldBefore)
        let before = await server.count(.token)
        let ended = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        await assertReconnectNeeded(server, tokenRequests: before + 1)
        ended.cancel()
    }

    func testAnAppEndedAfterTheSaveUsesTheNewPair() async throws {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        let before = await server.count(.token)
        _ = await app.token()
        let relaunched = await launch(server)
        let token = try await relaunched.token().get()
        let latest = await server.isLatest(token)
        XCTAssertTrue(latest)
        let refreshes = await server.count(.token) - before
        XCTAssertEqual(refreshes, 1)
    }

    /// A new launch neither sends a refresh nor gives a token.
    private func assertReconnectNeeded(_ server: FakeAccountServer, tokenRequests: Int) async {
        let relaunched = await launch(server)
        let token = await relaunched.token()
        XCTAssertEqual(token, .failure(TwitchAccessRefusal(.loginRejected)))
        let state = await state(relaunched)
        XCTAssertEqual(state, .reconnectRequired)
        let sent = await server.count(.token)
        XCTAssertEqual(sent, tokenRequests)
        let reused = await server.reused
        XCTAssertFalse(reused)
    }

    /// The stored record is a refresh marker.
    private func isMarker() async -> Bool {
        let records = RecordStore(directory: directory, keys: keys)
        let grants = TwitchGrantStore(instance: AccountLaunch.instance, records: records, wallMs: { 0 })
        return if case .marker = try? await grants.read() { true } else { false }
    }

    func testALostRefreshAnswerNeedsReconnecting() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.token, .lostAnswer)
        let state = await state(app)
        XCTAssertEqual(state, .reconnectRequired)
        let again = await app.account.validate()
        XCTAssertEqual(again.state, .reconnectRequired)
        let reused = await server.reused
        XCTAssertFalse(reused)
    }

    // MARK: Leaving the app

    func testLeavingDuringAValidationKeepsTheAccount() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        clock.advance(4_000_000)
        await server.next(.validate, .heldBefore)
        let validations = await server.count(.validate)
        let account = await app.account
        let check = Task { await account.validate().state }
        try? await Task.sleep(for: .milliseconds(20))
        await app.accounts.setForeground(false)
        let left = await check.value
        XCTAssertEqual(left, .paused)
        let sent = await server.count(.validate)
        XCTAssertEqual(sent, validations)
        // Nothing is checked while away.
        let away = await app.token()
        XCTAssertThrowsError(try away.get())
        await app.accounts.setForeground(true)
        let state = await state(app)
        XCTAssertEqual(state, .connected)
    }

    func testLeavingDuringARefreshNeedsReconnectingAsOnAndroid() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.token, .heldAfter)
        let before = await server.count(.token)
        let check = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        await app.accounts.setForeground(false)
        _ = await check.value
        await app.accounts.setForeground(true)
        let state = await state(app)
        XCTAssertEqual(state, .reconnectRequired)
        let reused = await server.reused
        XCTAssertFalse(reused)
    }

    /// The other answer to #1618: one input to change.
    func testARefreshCanGoOnWhileTheAppIsAway() async {
        let server = FakeAccountServer()
        let app = await connected(server, policy: TwitchUpkeepPolicy(stopsInBackground: false))
        passExpiry()
        await server.next(.token, .heldAfter)
        let before = await server.count(.token)
        let check = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        await app.accounts.setForeground(false)
        await server.release()
        _ = await check.value
        await app.accounts.setForeground(true)
        let state = await state(app)
        XCTAssertEqual(state, .connected)
        let refreshes = await server.count(.token) - before
        XCTAssertEqual(refreshes, 1)
    }

    // MARK: Forget

    func testForgettingClearsAndRevokes() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let (cleared, confirmed) = await app.account.forget()
        XCTAssertTrue(cleared && confirmed)
        let revoked = await server.wasRevoked(1)
        XCTAssertTrue(revoked)
        let state = await state(app)
        XCTAssertEqual(state, .missing)
        let token = await app.token()
        XCTAssertEqual(token, .failure(TwitchAccessRefusal(.loginMissing)))
    }

    func testForgettingDuringARefreshWins() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.token, .heldAfter)
        let before = await server.count(.token)
        let check = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        let (cleared, _) = await app.account.forget()
        XCTAssertTrue(cleared)
        _ = await check.value
        let state = await state(app)
        XCTAssertEqual(state, .missing)
        let relaunched = await launch(server)
        let summary = await relaunched.account.summary()
        XCTAssertEqual(summary.state, .missing)
    }

    func testAForgetThatCouldNotClearIsRepeatedFirst() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        keys.refuse(.keyUnavailable(status: -25308))
        let (cleared, _) = await app.account.forget()
        XCTAssertFalse(cleared)
        keys.refuse(nil)

        // Also after a restart, the account is not used until it is cleared.
        let relaunched = await launch(server)
        let clearing = await relaunched.account.clearing()
        XCTAssertTrue(clearing)
        let state = await state(relaunched)
        XCTAssertEqual(state, .storageFailure)
        let connect = await relaunched.account.connect { _ in }
        XCTAssertEqual(connect, .notStarted)
        let (again, _) = await relaunched.account.forget()
        XCTAssertTrue(again)
        let after = await relaunched.account.summary()
        XCTAssertEqual(after.state, .missing)
        let revoked = await server.wasRevoked(1)
        XCTAssertTrue(revoked)
    }

    // MARK: Records that cannot be read

    func testAMissingKeyIsAnErrorAndLeavesTheRecord() async throws {
        let server = FakeAccountServer()
        _ = await connected(server)
        let stored = try Data(contentsOf: file)
        try keys.delete("model-twitch-grant-\(AccountLaunch.instance)")
        let app = await launch(server)
        let state = await state(app)
        XCTAssertEqual(state, .storageFailure)
        let token = await app.token()
        XCTAssertThrowsError(try token.get())
        XCTAssertEqual(try Data(contentsOf: file), stored)
    }

    func testAnUnreadableRecordIsAnErrorAndLeavesTheRecord() async throws {
        let server = FakeAccountServer()
        _ = await connected(server)
        let damaged = Data(repeating: 1, count: 200)
        try damaged.write(to: file)
        let app = await launch(server)
        let state = await state(app)
        XCTAssertEqual(state, .storageFailure)
        XCTAssertEqual(try Data(contentsOf: file), damaged)
        // The user's Connect replaces it.
        let end = await app.account.connect { _ in }
        XCTAssertEqual(end, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
    }

    // MARK: While playing

    func testAConnectedAccountIsValidatedHourlyWithoutWaiting() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let before = await server.count(.validate)
        var connected = await app.accounts.connected(AccountLaunch.instance)
        XCTAssertTrue(connected)
        let unchanged = await server.count(.validate)
        XCTAssertEqual(unchanged, before)
        clock.advance(3_540_000)
        connected = await app.accounts.connected(AccountLaunch.instance)
        XCTAssertTrue(connected)
        await eventually { await server.count(.validate) == before + 1 }
        await app.account.settled()
        clock.advance(120_000)
        connected = await app.accounts.connected(AccountLaunch.instance)
        XCTAssertTrue(connected)

        _ = await app.account.forget()
        connected = await app.accounts.connected(AccountLaunch.instance)
        XCTAssertFalse(connected)
    }

    func testAPairNearItsExpiryIsValidatedOnce() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        // Twitch states four hours: within the last one, freshness ends with
        // the pair.
        clock.advance(14_400_000 - 600_000)
        let state = await state(app)
        XCTAssertEqual(state, .connected)
        let before = await server.count(.validate)
        for _ in 0..<55 {
            clock.advance(10_000)
            let connected = await app.accounts.connected(AccountLaunch.instance)
            XCTAssertTrue(connected)
            try? await Task.sleep(for: .milliseconds(5))
            await app.account.settled()
        }
        let after = await server.count(.validate)
        XCTAssertEqual(after, before + 1)
    }

    func testAnAnonymousTokenIsNeverGiven() async {
        let server = FakeAccountServer()
        let app = await launch(server)
        let token = await app.token()
        XCTAssertEqual(token, .failure(TwitchAccessRefusal(.loginMissing)))
        do {
            _ = try await app.accounts.token(for: providerRegistryUncommittedDefault().instances[0].id, refused: nil)
            XCTFail("ABEMA's instance has no Twitch account")
        } catch { XCTAssertEqual(error, TwitchAccessRefusal(.loginUnavailable)) }
        let sent = await server.sent
        XCTAssertEqual(sent, [])
    }

    // MARK: Secrets

    func testNothingPrintsAToken() async throws {
        let server = FakeAccountServer()
        let app = await connected(server)
        let token = try await app.token().get()
        let grants = TwitchGrantStore(instance: AccountLaunch.instance, records: app.records, wallMs: clock.clock.wallMs)
        let stored = try await grants.read()
        let requests = [.device, TwitchOAuthRequest.poll(canaryToken), .validate(token), .refresh(token), .revoke(token)]
            .compactMap { $0 }
        XCTAssertEqual(requests.count, 5)
        let issued = TwitchIssued(access: canaryToken, refresh: canaryToken + "r", lifetimeMs: nil)
        var printed = "\(token) \(stored) \(requests) \(String(describing: issued))"
        for value in [token, stored, requests, issued as Any] as [Any] { dump(value, to: &printed) }
        XCTAssertFalse(printed.contains(canaryToken))
        let file = try Data(contentsOf: file)
        XCTAssertNil(file.range(of: Data(canaryToken.utf8)))
    }
}

/// What a sign-in showed.
@MainActor
private final class Shown {
    private(set) var activation: TwitchActivation?
    private(set) var progress: [TwitchSignInProgress] = []

    func add(_ update: TwitchSignInUpdate) {
        switch update {
        case .progress(let value): progress.append(value)
        case .activation(let value): activation = value
        }
    }
}
