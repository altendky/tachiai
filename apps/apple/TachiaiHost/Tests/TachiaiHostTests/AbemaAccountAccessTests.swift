import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's account requests for playback: each answer is set beforehand, and
/// each request counted. No request leaves the test.
actor PlaybackAccountServer: AbemaAccountExchange {
    private static let named = #"{"profile":{"userId":"user_1-A"}}"#
    private static let registered = #"{"email":"a@example.test"}"#
    var profile = AbemaAccountReply(status: 200, body: named)
    var email = AbemaAccountReply(status: 200, body: registered)
    private(set) var requests = 0
    private(set) var bearers: Set<String> = []
    /// Requests fail as if ABEMA could not be reached.
    var unreached = false

    /// A 200 answers with the account.
    func answer(profile status: Int32) { profile = AbemaAccountReply(status: status, body: status == 200 ? Self.named : nil) }
    func answer(email status: Int32) { email = AbemaAccountReply(status: status, body: status == 200 ? Self.registered : nil) }
    func unreach() { unreached = true }
    /// The profile answers with this body.
    func answer(profileBody body: String) { profile = AbemaAccountReply(status: 200, body: body) }

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply {
        requests += 1
        bearers.insert(bearer)
        if unreached { throw AbemaAccountUnanswered() }
        return url.hasSuffix("/email") ? email : profile
    }
}

/// A saved ABEMA account as the viewer plays with it (#1777): the startup
/// reads it on a route, each feed validates it, and a feed stops once it is
/// no longer the saved account or has expired.
final class AbemaAccountAccessTests: XCTestCase {
    /// A made-up bearer of `user_1-A` on `device-1`, expiring after the fake
    /// clock's now.
    static let bearer =
        "CANARY-header.eyJzdWIiOiJ1c2VyXzEtQSIsImV4cCI6MjAwMDAwMDAwMCwiZGV2IjoiZGV2aWNlLTEifQ.CANARY-signature"
    /// From the fake clock's now to the bearer's expiry.
    static let lifetimeMs: Int64 = 200_000_000_000

    private let clock = FakeClock()
    private let instance = UUID().uuidString.lowercased()
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private lazy var records = RecordStore(directory: directory, keys: FakeKeys())
    private let server = PlaybackAccountServer()
    private let lines = Lines()

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        @Sendable func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    private var store: AbemaGrantStore { AbemaGrantStore(instance: instance, records: records) }

    private func access() -> AbemaAccountAccess {
        AbemaAccountAccess(records: records, exchange: server, clock: clock.clock, log: lines.add)
    }

    @discardableResult
    static func save(_ store: AbemaGrantStore, _ clock: FakeClock) async throws -> AbemaSavedAccount {
        let saved = try await store.replace(
            AbemaCandidate(userId: "user_1-A", bearer: bearer, expiresAtMs: 2_000_000_000_000),
            acceptedAtMs: clock.clock.wallMs(), gate: AbemaCommitGate())
        return try XCTUnwrap(saved?.saved)
    }

    private func acquire(_ access: AbemaAccountAccess) async -> Result<AbemaFeedAccount, AbemaFeedAccountFailed> {
        do throws(AbemaFeedAccountFailed) { return .success(try await access.acquire(instance)) } catch { return .failure(error) }
    }

    // MARK: A feed

    func testWithoutAnAccountAFeedPlaysAsAGuestWithoutARequest() async {
        let result = await acquire(access())
        XCTAssertEqual(result, .success(.guest))
        let requests = await server.requests
        XCTAssertEqual(requests, 0)
    }

    func testAFeedPlaysWithTheValidatedAccountOnItsDevice() async throws {
        let saved = try await Self.save(store, clock)
        let result = await acquire(access())
        XCTAssertEqual(result, .success(.account(AbemaFeedGrant(account: saved, deviceId: "device-1"))))
        let requests = await server.requests
        XCTAssertEqual(requests, 2)
        let bearers = await server.bearers
        XCTAssertEqual(bearers, [Self.bearer])
        // Each line names steps and statuses only.
        XCTAssertEqual(lines.all, [AbemaAccountLog.request(.profile, http: 200), AbemaAccountLog.request(.email, http: 200)])
        XCTAssertFalse(lines.all.contains { $0.contains("CANARY") || $0.contains("user_") || $0.contains("device-1") })
        XCTAssertFalse("\(result)".contains("CANARY"))
    }

    /// A failed account fails the feed: it does not play as a guest instead.
    func testAnAccountAbemaRefusesFailsTheFeed() async throws {
        try await Self.save(store, clock)
        for (status, failure) in [(Int32(401), AbemaAccountFailure.refused), (500, .temporary)] {
            await server.answer(profile: status)
            let result = await acquire(access())
            XCTAssertEqual(result, .failure(AbemaFeedAccountFailed(failure: failure)), "\(status)")
        }
        await server.answer(profile: 200)
        await server.answer(email: 403)
        let refused = await acquire(access())
        XCTAssertEqual(refused, .failure(AbemaFeedAccountFailed(failure: .refused)))
        await server.unreach()
        let unreached = await acquire(access())
        XCTAssertEqual(unreached, .failure(AbemaFeedAccountFailed(failure: .temporary)))
    }

    func testAnExpiredAccountFailsTheFeedWithoutARequest() async throws {
        try await Self.save(store, clock)
        clock.advance(Self.lifetimeMs)
        let result = await acquire(access())
        XCTAssertEqual(result, .failure(AbemaFeedAccountFailed(failure: .expired)))
        let requests = await server.requests
        XCTAssertEqual(requests, 0)
    }

    func testAPlayingFeedStopsOnceItsAccountExpires() async throws {
        try await Self.save(store, clock)
        let access = access()
        guard case .success(.account(let grant)) = await acquire(access) else { return XCTFail("no account") }
        let held = await access.held(instance, grant)
        XCTAssertTrue(held)
        clock.advance(Self.lifetimeMs - 1)
        let late = await access.held(instance, grant)
        XCTAssertTrue(late)
        clock.advance(1)
        let expired = await access.held(instance, grant)
        XCTAssertFalse(expired)
    }

    func testForgetEndsAPlayingFeed() async throws {
        try await Self.save(store, clock)
        let access = access()
        guard case .success(.account(let grant)) = await acquire(access) else { return XCTFail("no account") }
        try await store.forget()
        let held = await access.held(instance, grant)
        XCTAssertFalse(held)
        let next = await acquire(access)
        XCTAssertEqual(next, .success(.guest))
    }

    func testAnotherSignInEndsAPlayingFeed() async throws {
        try await Self.save(store, clock)
        let access = access()
        guard case .success(.account(let grant)) = await acquire(access) else { return XCTFail("no account") }
        clock.advance(1_000)
        // The same account, accepted again, is another saved account.
        try await Self.save(store, clock)
        let held = await access.held(instance, grant)
        XCTAssertFalse(held)
    }

    func testAPlayingFeedKeepsItsAccountsVerifiedRenewal() async throws {
        let first = try await Self.save(store, clock)
        let renewals = AbemaAccountAccessTests.Renewed()
        let access = AbemaAccountAccess(
            records: records, exchange: server, clock: clock.clock, log: lines.add,
            renewed: { instance, saved, held in await renewals.succeeds(instance, saved, held) })
        guard case .success(.account(let grant)) = await acquire(access) else { return XCTFail("no account") }
        XCTAssertEqual(grant.account, first)
        clock.advance(1_000)
        // The same account, saved again by a renewal.
        let renewed = try await Self.save(store, clock)
        await renewals.set(instance, from: first, to: renewed)
        let held = await access.held(instance, grant)
        XCTAssertTrue(held)
    }

    /// Which saved accounts a renewal made of which.
    actor Renewed {
        private var chain: [String: (from: AbemaSavedAccount, to: AbemaSavedAccount)] = [:]
        func set(_ instance: String, from: AbemaSavedAccount, to: AbemaSavedAccount) { chain[instance] = (from, to) }
        func succeeds(_ instance: String, _ saved: AbemaSavedAccount, _ held: AbemaSavedAccount) -> Bool {
            chain[instance].map { $0.from == held && $0.to == saved } ?? false
        }
    }

    // MARK: A broadcast slot

    /// A profile of `user_1-A` with one subscription ending at `expire`
    /// (epoch seconds), Premium or not, and a Chase authority if given.
    private static func subscribed(expire: Int64, premium: Bool, chase: String? = nil) -> String {
        let feature = chase.map { #","featureAuthorities":[{"id":"\#($0)","type":"FEATURE_AUTHORITY_TYPE_CHASE_PLAY"}]"# } ?? ""
        return #"{"profile":{"userId":"user_1-A"},"userSubscriptions":[{"expire":\#(expire),"#
            + #""viewingAuthorities":[{"isPremium":\#(premium)}]\#(feature)}]}"#
    }

    private func slotGrant(_ access: AbemaAccountAccess) async -> Result<AbemaFeedGrant, AbemaFeedAccountFailed> {
        guard case .success(.account(let grant)) = await acquire(access) else {
            XCTFail("no account")
            return .failure(AbemaFeedAccountFailed(failure: .refused))
        }
        let deadline = clock.clock.monotonicMs() + 10_000
        do throws(AbemaFeedAccountFailed) {
            return .success(try await access.slot(instance, grant, channel: "abema-news", slot: "SLOT_1", deadline: deadline))
        } catch { return .failure(error) }
    }

    /// A slot's feed reads the account's profile again, and the core gives
    /// its Premium and Chase to the slot (#1813).
    func testASlotsAccountHasItsPremiumAndChase() async throws {
        try await Self.save(store, clock)
        let access = access()
        await server.answer(profileBody: Self.subscribed(expire: 1_900_000_000, premium: true, chase: "CHASE_A"))
        let granted = try await slotGrant(access).get()
        let slot = try XCTUnwrap(granted.slot)
        XCTAssertEqual(slot.channelId, "abema-news")
        XCTAssertEqual(slot.slotId, "SLOT_1")
        XCTAssertEqual(slot.account.premiumExpiresAtMs, 1_900_000_000_000)
        XCTAssertEqual(slot.account.chaseExpiresAtMs, 1_900_000_000_000)
        XCTAssertEqual(slot.account.chaseAuthorityIds, ["CHASE_A"])
        XCTAssertEqual(slot.authority.mode, .unselected)
        XCTAssertTrue(slot.authority.continuous)
        let requests = await server.requests
        XCTAssertEqual(requests, 3)
        XCTAssertEqual(lines.all.last, AbemaAccountLog.request(.profile, http: 200))
        XCTAssertFalse(lines.all.contains { $0.contains("CANARY") || $0.contains("user_") || $0.contains("CHASE") })
        XCTAssertFalse("\(granted)".contains("CHASE"))
    }

    /// A free plan's slot plays as a guest's would, but with the account.
    func testAFreePlansSlotHasNeitherPremiumNorChase() async throws {
        try await Self.save(store, clock)
        let access = access()
        await server.answer(profileBody: Self.subscribed(expire: 1_900_000_000, premium: false))
        let granted = try await slotGrant(access).get()
        let slot = try XCTUnwrap(granted.slot)
        XCTAssertEqual(
            slot.account, AbemaBootstrapSlotAccount(premiumExpiresAtMs: nil, chaseExpiresAtMs: nil, chaseAuthorityIds: []))
        XCTAssertNil(slot.authority.premium)
        XCTAssertNil(slot.authority.chase)
    }

    /// A slot's account whose profile ABEMA refuses, or that names another
    /// account, fails the feed rather than playing as a guest.
    func testASlotsRefusedProfileFailsTheFeed() async throws {
        try await Self.save(store, clock)
        let access = access()
        guard case .success(.account(let grant)) = await acquire(access) else { return XCTFail("no account") }
        for refused in [false, true] {
            if refused { await server.answer(profile: 401) } else {
                await server.answer(profileBody: #"{"profile":{"userId":"user_2-B"}}"#)
            }
            do throws(AbemaFeedAccountFailed) {
                _ = try await access.slot(
                    instance, grant, channel: "abema-news", slot: "SLOT_1", deadline: clock.clock.monotonicMs() + 10_000)
                XCTFail("played")
            } catch { XCTAssertEqual(error.failure, .notVerified) }
        }
    }

    /// Whether a slot's page is prepared for the account: only with a saved
    /// account.
    func testOnlyASavedAccountIsUsed() async throws {
        let access = access()
        let without = await access.usesAccount(instance)
        XCTAssertFalse(without)
        try await Self.save(store, clock)
        let with = await access.usesAccount(instance)
        XCTAssertTrue(with)
    }

    // MARK: Before playback

    func testTheStartupHoldsAGuestsRouteWithoutARequest() async {
        let outcome = await access().startup(instance)
        XCTAssertEqual(outcome, .requiresMutation)
        let requests = await server.requests
        XCTAssertEqual(requests, 0)
    }

    func testTheStartupReadsTheAccountOnTheRoute() async throws {
        try await Self.save(store, clock)
        let outcome = await access().startup(instance)
        XCTAssertEqual(outcome, .admitted)
        let requests = await server.requests
        XCTAssertEqual(requests, 2)
    }

    func testTheStartupRejectsARouteWhereTheAccountIsRefused() async throws {
        try await Self.save(store, clock)
        await server.answer(profile: 401)
        let refused = await access().startup(instance)
        XCTAssertEqual(refused, .rejected(rejection: abemaViewerCheckRejection(failure: .refused)))
        await server.unreach()
        let unreached = await access().startup(instance)
        guard case .rejected(let rejection) = abemaViewerStartupFailure(failure: .temporary, transport: nil, routeRevoked: false)
        else { return XCTFail("not rejected") }
        XCTAssertEqual(unreached, .rejected(rejection: rejection))
    }

    /// It waits for renewal or another sign-in, as a missing account does.
    func testTheStartupHoldsTheRouteOfAnExpiredAccount() async throws {
        try await Self.save(store, clock)
        clock.advance(Self.lifetimeMs)
        let outcome = await access().startup(instance)
        XCTAssertEqual(outcome, .requiresMutation)
        let requests = await server.requests
        XCTAssertEqual(requests, 0)
    }
}
