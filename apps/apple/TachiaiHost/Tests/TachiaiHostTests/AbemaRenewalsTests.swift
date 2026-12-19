import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// A clock whose waits are real and whose time can also be moved on, so a
/// renewal's own time limit does not run out while a test moves the clock.
final class RenewalClock: @unchecked Sendable {
    private let lock = NSLock()
    private var offset: Int64 = 0
    private let began = ContinuousClock.now

    func advance(_ by: Int64) { lock.withLock { offset += by } }

    private var nowMs: Int64 { lock.withLock { offset } + Int64((ContinuousClock.now - began) / .milliseconds(1)) }

    var clock: AccountClock {
        AccountClock(
            monotonicMs: { 1_000_000 + self.nowMs }, wallMs: { 1_800_000_000_000 + self.nowMs },
            sleep: { try await Task.sleep(for: .milliseconds($0)) })
    }
}

/// ABEMA's account requests for a renewal: the profile names `user`, whose
/// email is registered. Each request is counted; none leaves the test.
actor RenewalServer: AbemaAccountExchange {
    private(set) var user = "user_1-A"
    private(set) var requests = 0
    private(set) var bearers: Set<String> = []

    func name(_ user: String) { self.user = user }

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply {
        requests += 1
        bearers.insert(bearer)
        if url.hasSuffix("/email") { return AbemaAccountReply(status: 200, body: #"{"email":"a@example.test"}"#) }
        return AbemaAccountReply(status: 200, body: #"{"profile":{"userId":"\#(user)"}}"#)
    }
}

/// The renewal plans in memory; a failure is set beforehand.
actor MemoryRenewalLedger: AbemaRenewalLedgerStorage {
    struct Failed: Error {}
    var stored: [AbemaRenewalJobRecord] = []
    var failing = false
    private(set) var writes = 0

    init(_ stored: [AbemaRenewalJobRecord] = []) { self.stored = stored }

    func fail(_ value: Bool) { failing = value }

    func read() throws -> [AbemaRenewalJobRecord] {
        if failing { throw Failed() }
        return stored
    }

    func write(_ records: [AbemaRenewalJobRecord]) throws {
        if failing { throw Failed() }
        writes += 1
        stored = records
    }
}

/// ABEMA's automatic renewal (#1777): the hidden account page's grant is
/// verified as the saved account's and saved in its place; anything else
/// leaves the saved account as it was. No request leaves the test, and no
/// grant or account is logged.
@MainActor
final class AbemaRenewalsTests: XCTestCase {
    private static let account = "https://abema.tv/account"

    private let clock = RenewalClock()
    private let instance = UUID().uuidString.lowercased()
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private lazy var records = RecordStore(directory: directory, keys: FakeKeys())
    private let server = RenewalServer()
    private var lines: [String] = []
    /// Each hidden page opened.
    private var opened = 0

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    /// A made-up bearer of `user`, expiring at `exp` (epoch seconds).
    private static func bearer(_ user: String, exp: Int64) -> String {
        let claims = #"{"sub":"\#(user)","exp":\#(exp),"dev":"device-1"}"#
        let payload = Data(claims.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "CANARY-header.\(payload).CANARY-signature"
    }

    private static func email(_ user: String) -> String { "https://api.p-c3-e.abema-tv.com/v1/users/\(user)/email" }

    /// The fake clock's wall time in seconds, `after` milliseconds on.
    private func seconds(after: Int64) -> Int64 { (clock.clock.wallMs() + after) / 1000 }

    private var store: AbemaGrantStore { AbemaGrantStore(instance: instance, records: records) }

    @discardableResult
    private func save(_ user: String = "user_1-A", lifetimeMs: Int64) async throws -> AbemaSavedAccount {
        let exp = seconds(after: lifetimeMs)
        let saved = try await store.replace(
            AbemaCandidate(userId: user, bearer: Self.bearer(user, exp: exp), expiresAtMs: exp * 1000),
            acceptedAtMs: clock.clock.wallMs(), gate: AbemaCommitGate())
        return try XCTUnwrap(saved?.saved)
    }

    /// Renewals whose hidden page does `page` with each sign-in page it is
    /// given.
    private func make(
        ledger: (any AbemaRenewalLedgerStorage)? = MemoryRenewalLedger(), page: @escaping @MainActor (AbemaRenewals, AbemaSignIn) -> Void
    ) -> AbemaRenewals {
        let renewals = AbemaRenewals(
            records: records, exchange: server, route: { _ in .system }, clock: clock.clock, ledger: ledger,
            log: { [weak self] in self?.lines.append($0) })
        renewals.pages = { [weak self, weak renewals] signIn in
            self?.opened += 1
            if let renewals { page(renewals, signIn) }
            return {}
        }
        return renewals
    }

    /// ABEMA's account page makes its email request with `bearer`.
    private static func deliver(_ user: String, _ bearer: String) -> @MainActor (AbemaRenewals, AbemaSignIn) -> Void {
        { _, page in page.observed(url: email(user), method: "GET", authorizations: ["Bearer \(bearer)"], page: account) }
    }

    private func assertNothingRevealed(file: StaticString = #filePath, line: UInt = #line) {
        for logged in lines {
            XCTAssertFalse(logged.contains("CANARY"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("user_"), logged, file: file, line: line)
        }
    }

    // MARK: Before the viewer opens

    func testAnExpiredAccountIsRenewedBeforeTheViewerOpens() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let renewed = Self.bearer("user_1-A", exp: seconds(after: 7_200_000))
        let renewals = make(page: Self.deliver("user_1-A", renewed))
        var shown: [String] = []
        let refused = await renewals.viewer([instance]) { shown.append($0) }
        XCTAssertNil(refused)
        XCTAssertEqual(shown, [abemaAccountReadinessText(readiness: .handoff)?.render()].compactMap { $0 })
        let read = try await store.read()
        let saved = try XCTUnwrap(read)
        XCTAssertEqual(saved.bearer, renewed)
        XCTAssertEqual(saved.userId, "user_1-A")
        XCTAssertGreaterThan(saved.expiresAtMs, first.expiresAtMs)
        // Playing feeds and the account section keep the renewed account.
        XCTAssertTrue(renewals.succeeds(saved, first, of: instance))
        let requests = await server.requests
        XCTAssertEqual(requests, 2)
        let bearers = await server.bearers
        XCTAssertEqual(bearers, [renewed])
        assertNothingRevealed()
    }

    func testAUsableAccountOpensTheViewerWithoutARenewal() async throws {
        try await save(lifetimeMs: 7_200_000)
        let renewals = make(page: { _, _ in XCTFail("no page") })
        let refused = await renewals.viewer([instance]) { _ in XCTFail("not renewing") }
        XCTAssertNil(refused)
        XCTAssertEqual(opened, 0)
        let requests = await server.requests
        XCTAssertEqual(requests, 0)
    }

    func testWithoutAnAccountTheViewerOpens() async {
        let renewals = make(page: { _, _ in XCTFail("no page") })
        let refused = await renewals.viewer([instance]) { _ in }
        XCTAssertNil(refused)
        XCTAssertEqual(opened, 0)
    }

    func testAnotherAccountsGrantIsNotSaved() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        // ABEMA confirms the other account: the user must choose it.
        await server.name("user_2")
        let renewals = make(page: Self.deliver("user_2", Self.bearer("user_2", exp: seconds(after: 7_200_000))))
        let refused = await renewals.viewer([instance]) { _ in }
        XCTAssertEqual(refused, abemaAccountReadinessText(readiness: .interactionRequired)?.render())
        let saved = try await store.read()
        XCTAssertEqual(saved, first)
        assertNothingRevealed()
    }

    func testAnOpenSignInPageHoldsTheRenewal() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let renewals = make(page: { _, _ in XCTFail("no page") })
        renewals.signInOpened(instance)
        let refused = await renewals.viewer([instance]) { _ in }
        XCTAssertEqual(refused, abemaAccountReadinessText(readiness: .temporaryFailure)?.render())
        XCTAssertEqual(opened, 0)
        let saved = try await store.read()
        XCTAssertEqual(saved, first)
    }

    func testForgetDuringARenewalSavesNothing() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let renewed = Self.bearer("user_1-A", exp: seconds(after: 7_200_000))
        let renewals = make { renewals, page in
            renewals.forgetting(self.instance)
            page.observed(url: Self.email("user_1-A"), method: "GET", authorizations: ["Bearer \(renewed)"], page: Self.account)
        }
        _ = await renewals.viewer([instance]) { _ in }
        let saved = try await store.read()
        XCTAssertEqual(saved, first)
        let requests = await server.requests
        XCTAssertEqual(requests, 0)
    }

    // MARK: The plan

    func testThePlanRenewsAtItsDueTimeAndIsKept() async throws {
        try await save(lifetimeMs: 7_200_000)
        let renewed = Self.bearer("user_1-A", exp: seconds(after: 14_400_000))
        // The plan is in the app's own encrypted record.
        let renewals = make(ledger: nil, page: Self.deliver("user_1-A", renewed))
        await renewals.start([instance])
        // Due 15 minutes before expiry.
        clock.advance(6_400_000)
        var tries = 0
        while try await store.read()?.bearer != renewed, tries < 200 {
            tries += 1
            await renewals.runJob(instance)
            try await Task.sleep(for: .milliseconds(10))
        }
        let saved = try await store.read()
        XCTAssertEqual(saved?.bearer, renewed)
        XCTAssertEqual(opened, 1)
        let read = try await records.read(.abemaRenewalJobs)
        let document = try XCTUnwrap(read)
        let jobs = try abemaRenewalLedgerDecode(document: document)
        XCTAssertEqual(jobs.map(\.instance), [instance])
        assertNothingRevealed()
    }

    func testThePlanSaysWhenItsGrantExpiresAndWhenItIsDue() async throws {
        try await save(lifetimeMs: 7_200_000)
        let renewals = make(page: { _, _ in })
        await renewals.start([instance])
        let line = try XCTUnwrap(lines.first { $0.hasPrefix("TachiaiAbemaRenewal TIMER_SCHEDULED") })
        #if DEBUG
        // Due 15 minutes before the two-hour grant expires.
        let minutes = Dictionary(
            uniqueKeysWithValues: line.split(separator: " ").dropFirst(2).compactMap { field -> (String, Int)? in
                let parts = field.split(separator: "=")
                guard parts.count == 2, let value = Int(parts[1]) else { return nil }
                return (String(parts[0]), value)
            })
        XCTAssertTrue((119...120).contains(minutes["expiresInMin"] ?? 0), line)
        XCTAssertTrue((104...105).contains(minutes["dueInMin"] ?? 0), line)
        #else
        XCTAssertEqual(line, "TachiaiAbemaRenewal TIMER_SCHEDULED")
        #endif
    }

    /// The timer's own renewal replaces the grant it fired for; its result is
    /// still the renewal's, as Android's timer reports it (#1813).
    func testTheTimersOwnRenewalIsReady() async throws {
        try await save(lifetimeMs: 7_200_000)
        let renewed = Self.bearer("user_1-A", exp: seconds(after: 14_400_000))
        // Past the timer's due time, 15 minutes before expiry.
        clock.advance(6_400_000)
        let renewals = make(page: Self.deliver("user_1-A", renewed))
        await renewals.start([instance])
        var tries = 0
        while !lines.contains(where: { $0.contains("TIMER_RESULT") }), tries < 300 {
            tries += 1
            try await Task.sleep(for: .milliseconds(10))
        }
        let saved = try await store.read()
        XCTAssertEqual(saved?.bearer, renewed)
        let result = try XCTUnwrap(lines.first { $0.contains("TIMER_RESULT") })
        XCTAssertTrue(result.lowercased().hasSuffix("result=ready"), result)
        assertNothingRevealed()
    }

    func testAPlanThatGotNoGrantLeavesTheAccount() async throws {
        let first = try await save(lifetimeMs: 7_200_000)
        let renewals = make { _, page in page.refused() }
        await renewals.start([instance])
        clock.advance(6_400_000)
        var tries = 0
        while opened == 0, tries < 200 {
            tries += 1
            await renewals.runJob(instance)
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(opened, 1)
        let saved = try await store.read()
        XCTAssertEqual(saved, first)
    }

    // MARK: The ledger

    func testARunningPlanIsInterruptedWhenTheLedgerIsRead() async throws {
        let generation = AbemaGrantGeneration(generation: 1, acceptedWallMs: 1_000, expiresWallMs: 7_201_000)
        guard case .started(let plan) = abemaRenewalReconcile(plan: nil, generation: generation),
            let running = abemaRenewalConsume(plan: plan, generation: generation, wallMs: plan.dueWallMs)?.plan
        else { return XCTFail("no plan") }
        XCTAssertEqual(running.disposition, .running)
        let storage = MemoryRenewalLedger([
            AbemaRenewalJobRecord(
                instance: instance, schedule: UUID().uuidString.lowercased(), jobId: abemaRenewalLedgerLimits().firstJobId,
                plan: running)
        ])
        let ledger = AbemaRenewalLedger(storage: storage)
        let instances = try await ledger.instances()
        XCTAssertEqual(instances, [instance])
        XCTAssertEqual(ledger.plan(instance)?.disposition, .deferredInterrupted)
        let stored = await storage.stored
        XCTAssertEqual(stored.first?.plan.disposition, .deferredInterrupted)
    }

    func testAFailedLedgerIsRefusedForTheRestOfTheRun() async throws {
        let storage = MemoryRenewalLedger()
        await storage.fail(true)
        let ledger = AbemaRenewalLedger(storage: storage)
        do {
            _ = try await ledger.instances()
            XCTFail("read")
        } catch {}
        await storage.fail(false)
        do {
            _ = try await ledger.instances()
            XCTFail("refused")
        } catch {
            XCTAssertTrue(error is AbemaRenewalLedger.Refused)
        }
    }

    func testANewGrantGetsAPlanAndForgetRemovesIt() async throws {
        let storage = MemoryRenewalLedger()
        let ledger = AbemaRenewalLedger(storage: storage)
        let generation = AbemaGrantGeneration(generation: 1, acceptedWallMs: 1_000, expiresWallMs: 7_201_000)
        let plan = try await ledger.reconcile(instance, generation)
        XCTAssertEqual(plan?.disposition, .due)
        XCTAssertEqual(plan?.dueWallMs, abemaRenewalDueWallMs(generation: generation))
        var stored = await storage.stored
        XCTAssertEqual(stored.map(\.jobId), [abemaRenewalLedgerLimits().firstJobId])
        try await ledger.reconcile(instance, nil)
        stored = await storage.stored
        XCTAssertTrue(stored.isEmpty)
    }
}
