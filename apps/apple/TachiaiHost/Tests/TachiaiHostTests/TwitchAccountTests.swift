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

    private func launch(_ server: FakeAccountServer, background: BackgroundTime = .none) async -> AccountLaunch {
        await AccountLaunch(directory, keys, server, clock, background: background)
    }

    /// A launch with an account just connected.
    private func connected(
        _ server: FakeAccountServer, background: BackgroundTime = .none
    ) async -> AccountLaunch {
        let app = await launch(server, background: background)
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

    /// The first sign-in and one in place of a saved account, each with the
    /// app ended and then cancelled at every request it makes.
    func testASignInThatEndsEarlyLeavesTheAccountAsItWas() async throws {
        for earlier in [false, true] {
            for (endpoint, fault) in [
                (TwitchOauthEndpoint.device, FakeAccountServer.Fault.heldBefore), (.token, .heldBefore),
                (.token, .heldAfter), (.validate, .heldBefore), (.validate, .heldAfter),
            ] {
                try? FileManager.default.removeItem(at: directory)
                let server = FakeAccountServer()
                let app = earlier ? await connected(server) : await launch(server)
                let stored = try? Data(contentsOf: file)
                XCTAssertEqual(stored != nil, earlier)
                await server.next(endpoint, fault)
                let held = await server.holds
                let account = await app.account
                let end = Task { await account.connect { _ in } }
                await eventually { await server.holds == held + 1 }
                XCTAssertEqual(try? Data(contentsOf: file), stored)

                let expected = earlier ? TwitchAccountState.connected : .missing
                let relaunched = await launch(server)
                var state = await state(relaunched)
                XCTAssertEqual(state, expected)

                end.cancel()
                let result = await end.value
                XCTAssertEqual(result, .cancelled)
                state = await self.state(app)
                XCTAssertEqual(state, expected)
                let revoked = await server.wasRevoked(1)
                // Only the token the sign-in itself had got is given up.
                if earlier { XCTAssertFalse(revoked) }
                let refreshes = await server.reused
                XCTAssertFalse(refreshes)
            }
        }
    }

    func testARefusedSignInKeepsTheEarlierAccount() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        await server.next(.validate, .status(500))
        let end = await app.account.connect { _ in }
        guard case .failed = end else { return XCTFail("\(end)") }
        let token = await app.token()
        XCTAssertNoThrow(try token.get())
        await eventually { await server.wasRevoked(2) }
        let revoked = await server.wasRevoked(1)
        XCTAssertFalse(revoked)
    }

    /// The disk refuses the write of an accepted sign-in.
    func testASignInThatCannotBeSavedKeepsTheEarlierAccount() async throws {
        let server = FakeAccountServer()
        let app = await connected(server)
        await server.next(.validate, .heldAfter)
        let before = await server.count(.validate)
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        await eventually { await server.count(.validate) == before + 1 }
        func access(_ mode: Int) throws {
            try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: directory.path)
        }
        try access(0o555)
        defer { try? access(0o755) }
        await server.release()
        let result = await end.value
        XCTAssertEqual(result, .notSaved)
        await eventually { await server.wasRevoked(2) }
        let revoked = await server.wasRevoked(1)
        XCTAssertFalse(revoked)
        try access(0o755)
        let state = await state(await launch(server))
        XCTAssertEqual(state, .connected)
    }

    func testForgettingDuringASignInWins() async {
        for (endpoint, fault) in [
            (TwitchOauthEndpoint.token, FakeAccountServer.Fault.heldAfter), (.validate, .heldAfter),
        ] {
            let server = FakeAccountServer()
            let app = await connected(server)
            await server.next(endpoint, fault)
            let held = await server.holds
            let account = await app.account
            let end = Task { await account.connect { _ in } }
            await eventually { await server.holds == held + 1 }
            let (cleared, _) = await account.forget()
            XCTAssertTrue(cleared)
            await server.release()
            let result = await end.value
            XCTAssertEqual(result, .cancelled)
            let state = await state(app)
            XCTAssertEqual(state, .missing)
            await eventually { await server.wasRevoked(2) }
            let revoked = await server.wasRevoked(1)
            XCTAssertTrue(revoked)
        }
    }

    /// Connects again, up to the sign-in's save of its pair.
    private func reconnectHeldAtItsSave(
        _ app: AccountLaunch, _ server: FakeAccountServer, skipping: Int
    ) async -> Task<TwitchConnectEnd, Never> {
        await server.next(.validate, .heldAfter)
        let held = await server.holds
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        await eventually { await server.holds == held + 1 }
        keys.hold(skipping: skipping)
        await server.release()
        await eventually { self.keys.holds }
        return end
    }

    /// Twitch accepted the sign-in, whose save waits while the user cancels.
    func testCancellingBeforeTheSaveKeepsTheEarlierAccountAndRevokesTheNewToken() async throws {
        let server = FakeAccountServer()
        let app = await connected(server)
        let record = try Data(contentsOf: file)
        let end = await reconnectHeldAtItsSave(app, server, skipping: 0)
        end.cancel()
        keys.release()
        let result = await end.value
        XCTAssertEqual(result, .cancelled)
        XCTAssertEqual(try Data(contentsOf: file), record)
        await eventually { await server.wasRevoked(2) }
        let earlier = await server.wasRevoked(1)
        XCTAssertFalse(earlier)
        let state = await state(app)
        XCTAssertEqual(state, .connected)
    }

    func testForgettingWhileASignInIsSavedLeavesNothingUsable() async {
        // Before its write, and during it.
        for skipping in [0, 1] {
            let server = FakeAccountServer()
            let app = await connected(server)
            let end = await reconnectHeldAtItsSave(app, server, skipping: skipping)
            let account = await app.account
            let forgotten = Task { await account.forget() }
            // Forget is accepted at once, and then waits its turn.
            await eventually { await !account.connected() }
            keys.release()
            let cleared = await forgotten.value.cleared
            XCTAssertTrue(cleared)
            let result = await end.value
            XCTAssertEqual(result, .cancelled)
            let connected = await account.connected()
            XCTAssertFalse(connected)
            if case .success = await app.token() { XCTFail("A forgotten account's token was given") }
            await eventually { await server.wasRevoked(2) }
        }
    }

    func testForgettingWhileACheckHandsOutThePairLeavesNothingUsable() async {
        // While the check reads its pair again, and the token left to revoke.
        for skipping in [0, 1] {
            let server = FakeAccountServer()
            let app = await connected(server)
            await server.next(.validate, .heldAfter)
            let held = await server.holds
            let account = await app.account
            let check = Task { await account.validate() }
            await eventually { await server.holds == held + 1 }
            keys.hold(skipping: skipping)
            await server.release()
            await eventually { self.keys.holds }
            let forgotten = Task { await account.forget() }
            await eventually { await !account.connected() }
            keys.release()
            let outcome = await check.value
            XCTAssertNotEqual(outcome.state, .connected)
            let cleared = await forgotten.value.cleared
            XCTAssertTrue(cleared)
            let connected = await account.connected()
            XCTAssertFalse(connected)
        }
    }

    /// A refresh of the earlier account may take longer than a sign-in's own
    /// time limit.
    func testASignInDoesNotExpireWhileItWaitsForItsTurn() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let account = await app.account
        await server.next(.validate, .heldAfter)
        let held = await server.holds
        let end = Task { await account.connect { _ in } }
        await eventually { await server.holds == held + 1 }
        // A check takes the turn first, and waits in the record store.
        keys.hold()
        let check = Task { await account.validate() }
        await eventually { self.keys.holds }
        await server.release()
        // The sign-in's pair was accepted, and its turn has not come.
        try? await Task.sleep(for: .milliseconds(50))
        clock.advance(40_000)
        keys.release()
        _ = await check.value
        let result = await end.value
        XCTAssertEqual(result, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
    }

    /// A sign-in begins while the earlier account is refreshed, and replaces
    /// the pair that refresh saved.
    func testASignInDoesNotStopARefreshOfTheEarlierAccount() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        passExpiry()
        await server.next(.token, .heldAfter)
        let before = await server.count(.token)
        let check = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        try? await Task.sleep(for: .milliseconds(20))
        await server.release()
        let token = await check.value
        XCTAssertNoThrow(try token.get())
        let result = await end.value
        XCTAssertEqual(result, .accepted(TwitchSessionOutcome(state: .connected, failure: nil)))
        let replaced = await server.wasRevoked(2)
        XCTAssertTrue(replaced)
        let state = await state(app)
        XCTAssertEqual(state, .connected)
        let reused = await server.reused
        XCTAssertFalse(reused)
    }

    /// The app ended after the new pair was saved and before Twitch was asked
    /// to revoke the earlier token: the next check asks.
    func testATokenAnEndedSignInLeftIsRevokedByTheNextCheck() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        await server.next(.revoke, .heldBefore)
        let held = await server.holds
        let account = await app.account
        let end = Task { await account.connect { _ in } }
        await eventually { await server.holds == held + 1 }
        let relaunched = await launch(server)
        let state = await state(relaunched)
        XCTAssertEqual(state, .connected)
        let earlier = await server.wasRevoked(1)
        XCTAssertTrue(earlier)
        let saved = await server.wasRevoked(2)
        XCTAssertFalse(saved)
        await server.release()
        _ = await end.value
    }

    func testATokenInARecordThatCannotBeReadIsNotRevoked() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let account = await app.account
        await server.next(.validate, .heldAfter)
        let before = await server.count(.validate)
        let end = Task { await account.connect { _ in } }
        await eventually { await server.count(.validate) == before + 1 }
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

    /// Cancel stops the check's request. Others who wait make their own, and
    /// one nobody waits for any more is not made.
    func testACancelledCheckStopsAndOthersMakeTheirOwn() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let account = await app.account
        let before = await server.count(.validate)
        await server.next(.validate, .heldAfter)
        let started = Task { await account.validate() }
        await eventually { await server.count(.validate) == before + 1 }
        let queued = (0..<3).map { _ in Task { await account.validate() } }
        let other = Task { await account.validate() }
        for check in queued { check.cancel() }
        try? await Task.sleep(for: .milliseconds(20))
        started.cancel()
        // Twitch's answer never comes, and nobody waits for it.
        let first = await started.value
        XCTAssertEqual(first.state, .superseded)
        for check in queued {
            let state = await check.value.state
            XCTAssertEqual(state, .superseded)
        }
        let answered = await other.value
        XCTAssertEqual(answered.state, .connected)
        let after = await server.count(.validate)
        XCTAssertEqual(after, before + 2)
    }

    /// A screen that ends its checks together ends them all, even if the main
    /// thread stalls between them (#1681).
    func testChecksCancelledTogetherSendNoOther() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let account = await app.account
        let before = await server.count(.validate)
        await server.next(.validate, .heldAfter)
        let first = Task { await account.validate() }
        await eventually { await server.count(.validate) == before + 1 }
        let second = Task { await account.validate() }
        try? await Task.sleep(for: .milliseconds(50))
        await MainActor.run {
            first.cancel()
            Thread.sleep(forTimeInterval: 0.3)
            second.cancel()
        }
        for check in [first, second] {
            let state = await check.value.state
            XCTAssertEqual(state, .superseded)
        }
        let after = await server.count(.validate)
        XCTAssertEqual(after, before + 1)
    }

    /// The account stands as before a check that was cancelled, and its token
    /// is still given.
    func testACancelledCheckKeepsTheAccount() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        let account = await app.account
        await server.next(.validate, .heldBefore)
        let held = await server.holds
        let check = Task { await account.validate() }
        await eventually { await server.holds == held + 1 }
        check.cancel()
        _ = await check.value
        let summary = await account.summary()
        XCTAssertEqual(summary.state, .connected)
        let sent = await server.sent.count
        let token = await app.token()
        XCTAssertNoThrow(try token.get())
        let after = await server.sent.count
        XCTAssertEqual(after, sent)
    }

    /// Cancel and leaving the app, at every request of a refresh: it goes on,
    /// its new pair is saved, and it has background time meanwhile.
    func testARefreshThatBeganFinishes() async throws {
        for leaves in [false, true] {
            for (endpoint, fault) in [
                (TwitchOauthEndpoint.token, FakeAccountServer.Fault.heldBefore), (.token, .heldAfter),
                (.validate, .heldBefore), (.validate, .heldAfter),
            ] {
                try? FileManager.default.removeItem(at: directory)
                let server = FakeAccountServer()
                let background = FakeBackground()
                let app = await connected(server, background: background.time)
                XCTAssertEqual(background.begun, 0)
                passExpiry()
                await server.next(endpoint, fault)
                let before = await server.count(.token)
                let held = await server.holds
                let check = Task { await app.token() }
                await eventually { await server.holds == held + 1 }
                XCTAssertEqual(background.begun, 1)
                XCTAssertEqual(background.ended, 0)
                if leaves { await app.accounts.setForeground(false) } else { check.cancel() }
                let refreshed = Task {
                    await app.accounts.refreshed()
                    return background.ended
                }
                try await Task.sleep(for: .milliseconds(20))
                XCTAssertEqual(background.ended, 0)
                await server.release()
                _ = await check.value
                let ended = await refreshed.value
                XCTAssertEqual(ended, 1, "it waited for the refresh")
                XCTAssertEqual(background.ended, 1)

                let relaunched = await launch(server)
                let token = try await relaunched.token().get()
                let latest = await server.isLatest(token)
                XCTAssertTrue(latest)
                await app.accounts.setForeground(true)
                let state = await state(app)
                XCTAssertEqual(state, .connected)
                let refreshes = await server.count(.token) - before
                XCTAssertEqual(refreshes, 1)
                let reused = await server.reused
                XCTAssertFalse(reused)
            }
        }
    }

    /// Restart waits for a refresh that has begun, and no other starts.
    func testTheAppDoesNotEndDuringARefresh() async throws {
        let server = FakeAccountServer()
        let background = FakeBackground()
        let app = await connected(server, background: background.time)
        let pages = await ProviderPages(
            accounts: app.accounts, records: app.records, routes: .test(app.records), api: FakeTwitch([]), clock: clock.clock)
        passExpiry()
        await server.next(.token, .heldAfter)
        let held = await server.holds
        let check = Task { await app.token() }
        await eventually { await server.holds == held + 1 }
        let finished = Task {
            await pages.finish()
            return background.ended
        }
        try await Task.sleep(for: .milliseconds(20))
        await server.release()
        let ended = await finished.value
        XCTAssertEqual(ended, 1, "it waited for the refresh")
        _ = await check.value
        let relaunched = await launch(server)
        let state = await state(relaunched)
        XCTAssertEqual(state, .connected)
    }

    /// The thirty seconds of a refresh begin with it, not with the validation
    /// before it.
    func testARefreshHasItsOwnTimeLimit() async {
        let server = FakeAccountServer()
        let app = await connected(server)
        await server.expire()
        await server.next(.validate, .heldAfter)
        let before = await server.count(.validate)
        let account = await app.account
        let check = Task { await account.validate().state }
        await eventually { await server.count(.validate) == before + 1 }
        clock.advance(40_000)
        await server.release()
        let state = await check.value
        XCTAssertEqual(state, .connected)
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

    /// A feed is opened again by itself only if its request never reached Twitch.
    func testATokenThatCouldNotBeCheckedSaysWhy() async throws {
        let server = FakeAccountServer()
        _ = await connected(server)
        let relaunched = await launch(server)
        await server.next(.validate, .unreached)
        let refused = await relaunched.token()
        XCTAssertEqual(
            refused, .failure(TwitchAccessRefusal(.networkFailed, transport: transportErrorRecord(kind: .dns))))
        _ = try await relaunched.token().get()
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
        let background = FakeBackground()
        let app = await connected(server, background: background.time)
        passExpiry()
        await server.next(.token, .heldAfter)
        let before = await server.count(.token)
        let check = Task { await app.token() }
        await eventually { await server.count(.token) == before + 1 }
        let (cleared, _) = await app.account.forget()
        XCTAssertTrue(cleared)
        _ = await check.value
        XCTAssertEqual(background.begun, 1)
        XCTAssertEqual(background.ended, 1)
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
        XCTAssertEqual(connect, .notSaved)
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
