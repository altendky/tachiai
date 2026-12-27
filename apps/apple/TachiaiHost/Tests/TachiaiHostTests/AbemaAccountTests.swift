import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's account requests: each answer is set beforehand, and each request
/// counted. No request leaves the test.
actor FakeAbemaAccount: AbemaAccountExchange {
    var profile = AbemaAccountReply(status: 200, body: #"{"profile":{"userId":"user_1-A"}}"#)
    var email = AbemaAccountReply(status: 200, body: #"{"email":"a@example.test"}"#)
    private(set) var requests = 0
    private var held = false

    func refuseProfile() { profile = AbemaAccountReply(status: 401, body: nil) }

    /// Answers wait until `release()`.
    func hold() { held = true }
    func release() { held = false }

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply {
        requests += 1
        while held {
            await Task.yield()
            try? await Task.sleep(for: .milliseconds(2))
        }
        return url.hasSuffix("/email") ? email : profile
    }
}

/// The ABEMA account section and its sign-in page (#1777): only ABEMA's own
/// email request carries a grant, which is verified, saved and forgotten.
@MainActor
final class AbemaAccountTests: XCTestCase {
    /// A made-up bearer of `user_1-A`, expiring after the fake clock's now.
    private static let bearer =
        "CANARY-header.eyJzdWIiOiJ1c2VyXzEtQSIsImV4cCI6MjAwMDAwMDAwMCwiZGV2IjoiZGV2aWNlLTEifQ.CANARY-signature"
    private static let email = "https://api.p-c3-e.abema-tv.com/v1/users/user_1-A/email"
    private static let account = "https://abema.tv/account"

    private let keys = FakeKeys()
    private let clock = FakeClock()
    private let instance = UUID().uuidString.lowercased()
    private var directory: URL!
    private var model: AbemaAccountModel?
    private var lines: [String] = []

    /// The sign-in steps logged so far, by name.
    private var steps: [String] {
        let names = Dictionary(
            uniqueKeysWithValues: AbemaSignInStep.allCases.map { (AbemaAccountLog.signIn($0.rawValue), $0.rawValue) })
        return lines.compactMap { names[$0] }
    }

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() async throws {
        model?.close()
        try? FileManager.default.removeItem(at: directory)
    }

    private var store: AbemaGrantStore {
        AbemaGrantStore(instance: instance, records: RecordStore(directory: directory, keys: keys))
    }

    private func open(_ exchange: FakeAbemaAccount) async -> AbemaAccountModel {
        let model = AbemaAccountModel(
            instance: instance, store: store, exchange: exchange, route: { _ in .system }, clock: clock.clock, available: true)
        self.model = model
        model.log = { [weak self] in self?.lines.append($0) }
        model.enter(checks: true)
        await idle(model)
        return model
    }

    private func idle(_ model: AbemaAccountModel, file: StaticString = #filePath, line: UInt = #line) async {
        await eventually({ model.controls(enabled: true).actionsEnabled }, file: file, line: line)
    }

    private func compact(_ status: AbemaAccountStatus) -> String {
        abemaAccountCompactText(compact: .status(status: status)).render()
    }

    /// Opens the sign-in page.
    private func signIn(_ model: AbemaAccountModel) async -> AbemaSignIn {
        model.connect(fresh: false)
        await eventually { model.signIn != nil }
        return model.signIn!
    }

    // MARK: Signing in

    func testTheGrantAbemasPageSentIsVerifiedAndSaved() async throws {
        let exchange = FakeAbemaAccount()
        let model = await open(exchange)
        XCTAssertEqual(model.compact, compact(.missing))
        let page = await signIn(model)
        XCTAssertEqual(page.start.absoluteString, Self.account)
        page.observed(url: Self.email, method: "GET", authorizations: ["Bearer \(Self.bearer)"], page: Self.account)
        page.returned()
        await eventually { model.compact == compact(.connected) }
        XCTAssertNil(model.signIn)
        let saved = try await store.read()
        XCTAssertEqual(saved?.userId, "user_1-A")
        XCTAssertEqual(saved?.bearer, Self.bearer)
        XCTAssertEqual(saved?.expiresAtMs, 2_000_000_000_000)
        let requests = await exchange.requests
        XCTAssertEqual(requests, 2)
        XCTAssertEqual(steps, ["GRANT_CAPTURED", "READ_STARTED", "GRANT_STORED"])
        // A saved sign-in did not end unsaved.
        XCTAssertFalse(lines.contains(AbemaAccountLog.endedUnsaved()))
        // Each line names steps and statuses only.
        XCTAssertFalse(
            lines.contains { $0.contains("CANARY") || $0.contains("user_") || $0.contains("example") || $0.contains("https") })
    }

    func testOnlyAbemasOwnEmailRequestFromItsAccountPageIsKept() async throws {
        let exchange = FakeAbemaAccount()
        let model = await open(exchange)
        let page = await signIn(model)
        let bearer = "Bearer \(Self.bearer)"
        // Another page, method, request, or more than one header.
        page.observed(url: Self.email, method: "GET", authorizations: [bearer], page: "https://auth.abema.tv/login")
        page.observed(url: Self.email, method: "GET", authorizations: [bearer], page: nil)
        page.observed(url: Self.email, method: "POST", authorizations: [bearer], page: Self.account)
        page.observed(url: Self.email + "/x", method: "GET", authorizations: [bearer], page: Self.account)
        page.observed(url: Self.email, method: "GET", authorizations: [bearer, bearer], page: Self.account)
        // A bearer of another account than the request names.
        page.observed(
            url: "https://api.p-c3-e.abema-tv.com/v1/users/user_2/email", method: "GET", authorizations: [bearer], page: Self.account)
        page.returned()
        await idle(model)
        XCTAssertNil(model.signIn)
        XCTAssertEqual(model.compact, compact(.missing))
        let saved = try await store.read()
        XCTAssertNil(saved)
        let requests = await exchange.requests
        XCTAssertEqual(requests, 0)
        XCTAssertEqual(
            steps,
            [
                "PAGE_UNTRUSTED", "PAGE_UNTRUSTED", "BEARER_REFUSED", "REQUEST_UNMATCHED", "BEARER_REFUSED", "EXPIRY_REFUSED",
                "RETURNED_WITHOUT_GRANT",
            ])
        XCTAssertEqual(lines.filter { $0 == AbemaAccountLog.endedUnsaved() }.count, 1)
        XCTAssertFalse(lines.contains { $0.contains("CANARY") || $0.contains("user_") || $0.contains("https") })
    }

    func testCancelEndsTheSignInWithoutSaving() async throws {
        let exchange = FakeAbemaAccount()
        let model = await open(exchange)
        let page = await signIn(model)
        page.observed(url: Self.email, method: "GET", authorizations: ["Bearer \(Self.bearer)"], page: Self.account)
        model.cancel()
        XCTAssertNil(model.signIn)
        // The page is gone: what it reports now is dropped.
        page.returned()
        await idle(model)
        let saved = try await store.read()
        XCTAssertNil(saved)
        let requests = await exchange.requests
        XCTAssertEqual(requests, 0)
        // The ended sign-in is noted once (#1937).
        XCTAssertEqual(lines.filter { $0 == AbemaAccountLog.endedUnsaved() }, ["TachiaiAbemaAccount event=ENDED_UNSAVED"])
    }

    /// Leaving the page while the captured grant is verified ends the
    /// sign-in unsaved, and says so (#1937).
    func testClosingDuringVerificationEndsTheSignInUnsaved() async throws {
        let exchange = FakeAbemaAccount()
        await exchange.hold()
        let model = await open(exchange)
        let page = await signIn(model)
        page.observed(url: Self.email, method: "GET", authorizations: ["Bearer \(Self.bearer)"], page: Self.account)
        page.returned()
        await eventually { await exchange.requests == 1 }
        model.close()
        await exchange.release()
        let saved = try await store.read()
        XCTAssertNil(saved)
        XCTAssertEqual(steps, ["GRANT_CAPTURED", "READ_STARTED"])
        XCTAssertEqual(lines.filter { $0 == AbemaAccountLog.endedUnsaved() }.count, 1)
    }

    func testAnAccountAbemaRefusesIsNotSaved() async throws {
        let exchange = FakeAbemaAccount()
        await exchange.refuseProfile()
        let model = await open(exchange)
        let page = await signIn(model)
        page.observed(url: Self.email, method: "GET", authorizations: ["Bearer \(Self.bearer)"], page: Self.account)
        page.returned()
        await eventually { model.compact == compact(.notVerified) }
        let saved = try await store.read()
        XCTAssertNil(saved)
        XCTAssertEqual(lines.filter { $0 == AbemaAccountLog.endedUnsaved() }.count, 1)
    }

    func testTheSignInGoesOnWhileTheAppIsAway() async throws {
        let exchange = FakeAbemaAccount()
        let model = await open(exchange)
        let page = await signIn(model)
        // The user reads the emailed code in another app.
        model.leave()
        model.enter()
        await eventually { page.routeRevision == 1 }
        XCTAssertNotNil(model.signIn)
        page.observed(url: Self.email, method: "GET", authorizations: ["Bearer \(Self.bearer)"], page: Self.account)
        page.returned()
        await eventually { model.compact == compact(.connected) }
    }

    // MARK: The saved account

    func testASavedAccountIsCheckedWhenTheSectionOpens() async throws {
        _ = try await store.replace(
            AbemaCandidate(userId: "user_1-A", bearer: Self.bearer, expiresAtMs: 2_000_000_000_000),
            acceptedAtMs: clock.clock.wallMs(), gate: AbemaCommitGate())
        let exchange = FakeAbemaAccount()
        let model = await open(exchange)
        await eventually { model.compact == compact(.connected) }
        let requests = await exchange.requests
        XCTAssertEqual(requests, 2)
    }

    func testForgetDeletesTheSavedAccount() async throws {
        let exchange = FakeAbemaAccount()
        let model = await open(exchange)
        let page = await signIn(model)
        page.observed(url: Self.email, method: "GET", authorizations: ["Bearer \(Self.bearer)"], page: Self.account)
        page.returned()
        await eventually { model.compact == compact(.connected) }
        model.forget()
        await model.settled()
        await idle(model)
        XCTAssertEqual(model.compact, compact(.missing))
        let saved = try await store.read()
        XCTAssertNil(saved)
    }

    func testAClosedGateSavesNothing() async throws {
        let gate = AbemaCommitGate()
        gate.close()
        let saved = try await store.replace(
            AbemaCandidate(userId: "user_1-A", bearer: Self.bearer, expiresAtMs: 2_000_000_000_000),
            acceptedAtMs: clock.clock.wallMs(), gate: gate)
        XCTAssertNil(saved)
        let read = try await store.read()
        XCTAssertNil(read)
    }

    /// WebKit refuses the default ABEMA instance's own ID as a store's
    /// identifier; the store's is a version 4 UUID made from it.
    func testEachInstanceHasAStoreIdentifierWebKitTakes() {
        let defaultAbema = "00000000-0000-0000-0000-000000000001"
        let store = AbemaSignIn.store(for: defaultAbema)
        XCTAssertEqual(store, AbemaSignIn.store(for: defaultAbema))
        XCTAssertNotEqual(store, AbemaSignIn.store(for: instance))
        XCTAssertNotEqual(store.uuidString.lowercased(), defaultAbema)
        let bytes = withUnsafeBytes(of: store.uuid) { Array($0) }
        XCTAssertEqual(bytes[6] >> 4, 4)
        XCTAssertEqual(bytes[8] >> 6, 2)
    }

    func testSignInIsNotOfferedWhereItCannotRun() async {
        let model = AbemaAccountModel(
            instance: instance, store: store, exchange: FakeAbemaAccount(), route: { _ in .system }, clock: clock.clock,
            available: false)
        self.model = model
        model.enter(checks: true)
        model.connect(fresh: false)
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(model.signIn)
    }
}
