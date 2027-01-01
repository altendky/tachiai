import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's device token and account requests for a TV sign-in, and its
/// device session's renewal. Every answer is made up here; each request is
/// kept for the test. None leaves the test.
actor FakeAbemaDevice: AbemaAccountExchange {
    struct Post: Equatable {
        let url: String
        let body: String
        let bearer: String?
        let cookie: String?
    }

    /// Answers to polls before the approval, in order.
    var pending: [AbemaDeviceReply] = []
    var granted = AbemaDeviceReply(status: 500, body: nil, cookies: [])
    var renewal = AbemaDeviceReply(status: 500, body: nil, cookies: [])
    var profile = AbemaAccountReply(status: 200, body: #"{"profile":{"userId":"user_1-A"}}"#)
    var email = AbemaAccountReply(status: 200, body: #"{"email":"a@example.test"}"#)
    private(set) var posts: [Post] = []
    private(set) var gets = 0
    /// Polls wait until cancelled while this holds.
    private var holding = false

    func set(pending: [AbemaDeviceReply], granted: AbemaDeviceReply) {
        self.pending = pending
        self.granted = granted
    }
    func set(renewal: AbemaDeviceReply) { self.renewal = renewal }
    func set(profile: AbemaAccountReply) { self.profile = profile }
    func hold(_ value: Bool) { holding = value }

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply {
        gets += 1
        return url.hasSuffix("/email") ? email : profile
    }

    func post(
        _ instance: String, url: String, body: String, bearer: String?, cookie: String?, timeoutMs: Int64
    ) async throws -> AbemaDeviceReply {
        posts.append(Post(url: url, body: body, bearer: bearer, cookie: cookie))
        if url == abemaDeviceRenewalUrl() { return renewal }
        while holding {
            try await Task.sleep(for: .milliseconds(1))
        }
        return pending.isEmpty ? granted : pending.removeFirst()
    }
}

/// ABEMA's TV sign-in by QR code (#1989, #2039) without a screen: ABEMA's
/// page prepares a fresh guest's challenge, the core decides each step, and
/// the approved account is saved with its device session, which renews it
/// without a page. Every answer and bearer is made up; no line names a
/// token, cookie, code or account.
@MainActor
final class AbemaDeviceSignInTests: XCTestCase {
    nonisolated private static let guestBearer = bearer("guest-1", exp: 1_900_000_000)
    nonisolated private static let tokenBody =
        #"{"client_id":"guest-1","device_code":"CANARY-device-code","#
        + #""grant_type":"urn:ietf:params:oauth:grant-type:device_code","device_type":3}"#
    nonisolated private static let complete = "https://abema.tv/account/transfer?code=CANARY-USER-CODE"
    /// A challenge ABEMA's page prepared.
    nonisolated private static let link = AbemaPreparedDeviceLink(
        guestId: "guest-1", guestBearer: guestBearer, tokenBody: tokenBody, userCode: "CANARY-USER-CODE",
        verificationUri: complete, expiresIn: 300)
    private static let cookie = "user_session=CANARY-cookie-1; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Secure"
    private static let pending = AbemaDeviceReply(
        status: 400, body: #"{"code":16,"message":"CANARY-message","reason":0}"#, cookies: [])

    private let keys = FakeKeys()
    private let clock = FakeClock()
    private let instance = UUID().uuidString.lowercased()
    private var directory: URL!
    private var model: AbemaAccountModel?
    private var lines: [String] = []

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() async throws {
        model?.close()
        try? FileManager.default.removeItem(at: directory)
    }

    /// A made-up bearer of `user` on `device-1`, expiring at `exp` (epoch
    /// seconds).
    nonisolated private static func bearer(_ user: String, exp: Int64) -> String {
        let claims = #"{"sub":"\#(user)","exp":\#(exp),"dev":"device-1"}"#
        let payload = Data(claims.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "CANARY-header.\(payload).CANARY-signature"
    }

    /// ABEMA's approval of the guest's device for `user_1-A`.
    private static func granted(cookies: [String] = [cookie]) -> AbemaDeviceReply {
        AbemaDeviceReply(
            status: 200,
            body: #"{"access_token":"\#(bearer("user_1-A", exp: 2_000_000_000))","token_type":"Bearer","user_id":"user_1-A"}"#,
            cookies: cookies)
    }

    private var store: AbemaGrantStore {
        AbemaGrantStore(instance: instance, records: RecordStore(directory: directory, keys: keys))
    }

    /// `available`: ABEMA's email sign-in can run here (not on Apple TV).
    private func open(
        _ exchange: FakeAbemaDevice,
        prepare: @escaping @Sendable () async -> AbemaPreparedDeviceLink? = { AbemaDeviceSignInTests.link },
        available: Bool = true
    ) async -> AbemaAccountModel {
        let model = AbemaAccountModel(
            instance: instance, store: store, exchange: exchange, route: { _ in .system }, clock: clock.clock,
            available: available, deviceLinks: prepare)
        self.model = model
        model.log = { [weak self] in self?.lines.append($0) }
        model.enter(checks: true)
        await eventually { model.controls(enabled: true).actionsEnabled }
        return model
    }

    private func compact(_ status: AbemaAccountStatus) -> String {
        abemaAccountCompactText(compact: .status(status: status)).render()
    }

    private func assertNothingRevealed(file: StaticString = #filePath, line: UInt = #line) {
        for logged in lines {
            XCTAssertFalse(logged.contains("CANARY"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("user_"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("guest-1"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("device-1"), logged, file: file, line: line)
        }
    }

    // MARK: The device link

    func testAbemasPagePreparesTheDeviceLinkForAFreshGuest() async throws {
        let abema = FakeAbema()
        await abema.set(.profile(userId: FakeAbema.user), #"{"profile":{"userId":"\#(FakeAbema.user)"}}"#)
        await abema.set(
            .deviceAuthorization,
            #"{"device_code":"CANARY-device-code","user_code":"CANARY-USER-CODE","#
                + #""verification_uri":"https://abema.tv/account/transfer","#
                + #""verification_uri_complete":"\#(Self.complete)","expires_in":300}"#)
        let records = RecordStore(directory: directory, keys: keys)
        let parts = abema.parts
        let prepare = parts.deviceLinks(
            providerRegistryUncommittedDefault().instances[0].id, .test(records), clock.clock)
        let prepared = await prepare()
        let link = try XCTUnwrap(prepared)
        XCTAssertEqual(link.guestId, FakeAbema.user)
        XCTAssertEqual(link.guestBearer, canaryToken)
        XCTAssertEqual(link.userCode, "CANARY-USER-CODE")
        XCTAssertEqual(link.verificationUri, Self.complete)
        XCTAssertEqual(link.expiresIn, 300)
        XCTAssertTrue(abemaTokenBodyValid(body: link.tokenBody, clientId: FakeAbema.user, deviceCode: "CANARY-device-code"))
        // One page of its own, which ended with it.
        let opened = await abema.opened
        XCTAssertEqual(opened.count, 1)
        XCTAssertTrue(opened.first?.start.contains("PREPARE_ACCOUNT_LINK") == true)
        let ended = await abema.ended
        XCTAssertEqual(ended, 1)
        // Nothing redacted is shown.
        XCTAssertFalse("\(link)".contains("CANARY"))
    }

    func testARefusedChallengeGivesNoDeviceLink() async throws {
        let abema = FakeAbema()
        await abema.set(.profile(userId: FakeAbema.user), #"{"profile":{"userId":"\#(FakeAbema.user)"}}"#)
        await abema.set(.deviceAuthorization, refused: "HTTP_429")
        let records = RecordStore(directory: directory, keys: keys)
        let prepare = abema.parts.deviceLinks(
            providerRegistryUncommittedDefault().instances[0].id, .test(records), clock.clock)
        let link = await prepare()
        XCTAssertNil(link)
        let ended = await abema.ended
        XCTAssertEqual(ended, 1)
    }

    func testAnotherGuestsProfileGivesNoDeviceLink() async throws {
        let abema = FakeAbema()
        await abema.set(.profile(userId: FakeAbema.user), #"{"profile":{"userId":"guest-2"}}"#)
        let records = RecordStore(directory: directory, keys: keys)
        let prepare = abema.parts.deviceLinks(
            providerRegistryUncommittedDefault().instances[0].id, .test(records), clock.clock)
        let link = await prepare()
        XCTAssertNil(link)
        let asked = await abema.asked
        XCTAssertFalse(asked.contains(abemaRequestUrl(request: .deviceAuthorization)!))
    }

    // MARK: Signing in

    func testAnApprovedSignInIsSavedWithItsDeviceSession() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [Self.pending, Self.pending], granted: Self.granted())
        await exchange.hold(true)
        let model = await open(exchange)
        XCTAssertEqual(model.compact, compact(.missing))
        model.connectDevice()
        XCTAssertTrue(model.holds)
        // While ABEMA waits for the approval, the link and code are shown.
        await eventually { await exchange.posts.count == 1 }
        XCTAssertEqual(model.deviceSignIn?.progress, .waiting)
        XCTAssertEqual(
            model.deviceSignIn?.activation, AbemaDeviceActivation(verificationUri: Self.complete, userCode: "CANARY-USER-CODE"))
        await exchange.hold(false)
        // The core approves it; the model then saves it and ends the sign-in.
        await eventually { model.deviceSignIn?.progress == .succeeded && !model.holds }
        XCTAssertNil(model.deviceSignIn?.activation)
        XCTAssertEqual(model.compact, compact(.connected))
        let read = try await store.read()
        let saved = try XCTUnwrap(read)
        XCTAssertEqual(saved.userId, "user_1-A")
        XCTAssertEqual(saved.expiresAtMs, 2_000_000_000_000)
        XCTAssertEqual(saved.device, AbemaDeviceSessionValues(deviceId: "device-1", cookie: "user_session=CANARY-cookie-1"))
        // Each poll sent the page's token body with the guest's bearer.
        let posts = await exchange.posts
        XCTAssertEqual(posts.count, 3)
        for post in posts {
            XCTAssertEqual(
                post,
                .init(url: abemaRequestUrl(request: .deviceToken)!, body: Self.tokenBody, bearer: Self.guestBearer, cookie: nil))
        }
        // The account's profile and email were checked.
        let gets = await exchange.gets
        XCTAssertEqual(gets, 2)
        XCTAssertTrue(lines.contains(AbemaAccountLog.signIn(AbemaSignInStep.grantStored.rawValue)))
        XCTAssertFalse(lines.contains(AbemaAccountLog.endedUnsaved()))
        XCTAssertFalse(model.holds)
        assertNothingRevealed()
    }

    func testAnApprovalWithoutTheSessionCookieSavesNothing() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.granted(cookies: []))
        let model = await open(exchange)
        model.connectDevice()
        await eventually {
            if case .failed = model.deviceSignIn?.progress { return !model.holds }
            return false
        }
        let saved = try await store.read()
        XCTAssertNil(saved)
        XCTAssertNotEqual(model.compact, compact(.connected))
        let gets = await exchange.gets
        XCTAssertEqual(gets, 0)
        assertNothingRevealed()
    }

    func testTheGuestsOwnAccountIsNotSaved() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(profile: AbemaAccountReply(status: 200, body: #"{"profile":{"userId":"guest-1"}}"#))
        await exchange.set(pending: [], granted: Self.granted())
        let model = await open(exchange)
        model.connectDevice()
        await eventually {
            if case .failed = model.deviceSignIn?.progress { return !model.holds }
            return false
        }
        let saved = try await store.read()
        XCTAssertNil(saved)
    }

    func testWithoutAChallengeTheSignInFails() async throws {
        let exchange = FakeAbemaDevice()
        let model = await open(exchange, prepare: { nil })
        model.connectDevice()
        await eventually { model.deviceSignIn?.progress == .failed(failure: .temporary) }
        let posts = await exchange.posts
        XCTAssertTrue(posts.isEmpty)
        XCTAssertFalse(model.holds)
    }

    func testLeavingPausesTheSignInAndReturningResumesIt() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.granted())
        await exchange.hold(true)
        let model = await open(exchange)
        model.connectDevice()
        await eventually { await exchange.posts.count == 1 }
        // Leaving stops the poll in flight; the sign-in waits.
        model.leave()
        await eventually { model.deviceSignIn?.progress == .paused }
        await exchange.hold(false)
        let saved = try await store.read()
        XCTAssertNil(saved)
        model.enter()
        await eventually { model.deviceSignIn?.progress == .succeeded && !model.holds }
        let stored = try await store.read()
        XCTAssertNotNil(stored?.device)
        assertNothingRevealed()
    }

    func testCancelEndsTheSignInAndSavesNothing() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.granted())
        await exchange.hold(true)
        let model = await open(exchange)
        model.connectDevice()
        await eventually { await exchange.posts.count == 1 }
        XCTAssertTrue(model.holds)
        model.cancel()
        XCTAssertNil(model.deviceSignIn)
        XCTAssertFalse(model.holds)
        await exchange.hold(false)
        try await Task.sleep(for: .milliseconds(50))
        let saved = try await store.read()
        XCTAssertNil(saved)
        XCTAssertNil(model.deviceSignIn)
        XCTAssertEqual(model.compact, compact(.missing))
    }

    /// Apple TV has no web view for ABEMA's email sign-in (#2039): the help
    /// describes the QR code sign-in alone, with its progress, and the
    /// section knows while one is under way.
    func testWithoutTheEmailSignInTheHelpIsTheQRCodesAlone() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.granted())
        await exchange.hold(true)
        let model = await open(exchange, available: false)
        XCTAssertEqual(
            model.deviceHelp,
            abemaAccountDeviceHelpText(
                status: .missing, progress: .idle, device: nil, oneTime: nil, webView: false, oneTimePassword: false
            ).render())
        XCTAssertFalse(model.deviceHelp.contains("email"))
        XCTAssertFalse(model.deviceSigningIn)
        model.connectDevice()
        XCTAssertTrue(model.deviceSigningIn)
        await eventually { await exchange.posts.count == 1 }
        XCTAssertTrue(model.deviceSigningIn)
        XCTAssertTrue(model.deviceHelp.hasSuffix(abemaDeviceSignInProgressText(progress: .waiting).render()))
        XCTAssertFalse(model.deviceHelp.contains("email"))
        model.cancel()
        XCTAssertFalse(model.deviceSigningIn)
        await exchange.hold(false)
        try await Task.sleep(for: .milliseconds(50))
        let saved = try await store.read()
        XCTAssertNil(saved)
    }

    func testAnEmailSignInReplacesTheDeviceSignIn() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.granted())
        await exchange.hold(true)
        let model = await open(exchange)
        model.connectDevice()
        await eventually { await exchange.posts.count == 1 }
        model.connect(fresh: false)
        await eventually { model.signIn != nil }
        XCTAssertNil(model.deviceSignIn)
        await exchange.hold(false)
        try await Task.sleep(for: .milliseconds(50))
        let saved = try await store.read()
        XCTAssertNil(saved)
    }
}

/// A device session's renewal (#1989, #2039): one POST of the device ID with
/// the session cookie and no bearer, without a page, so a TV renews. Only
/// ABEMA refusing the renewed bearer for the account undoes it.
@MainActor
final class AbemaDeviceRenewalTests: XCTestCase {
    private let clock = RenewalClock()
    private let instance = UUID().uuidString.lowercased()
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private lazy var records = RecordStore(directory: directory, keys: FakeKeys())
    private let exchange = FakeAbemaDevice()
    private var lines: [String] = []
    private var opened = 0

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private static func bearer(_ user: String, exp: Int64) -> String {
        let claims = #"{"sub":"\#(user)","exp":\#(exp),"dev":"device-1"}"#
        let payload = Data(claims.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "CANARY-header.\(payload).CANARY-signature"
    }

    private func seconds(after: Int64) -> Int64 { (clock.clock.wallMs() + after) / 1000 }

    private var store: AbemaGrantStore { AbemaGrantStore(instance: instance, records: records) }

    /// Saves an account; with its device session unless `device` is nil.
    @discardableResult
    private func save(
        lifetimeMs: Int64, device: AbemaDeviceSessionValues? = .init(deviceId: "device-1", cookie: "user_session=CANARY-cookie-1")
    ) async throws -> AbemaSavedAccount {
        let exp = seconds(after: lifetimeMs)
        let saved = try await store.replace(
            AbemaCandidate(userId: "user_1-A", bearer: Self.bearer("user_1-A", exp: exp), expiresAtMs: exp * 1000), device: device,
            acceptedAtMs: clock.clock.wallMs(), gate: AbemaCommitGate())
        return try XCTUnwrap(saved?.saved)
    }

    /// Renewals that note each hidden page, which cannot open.
    private func make() -> AbemaRenewals {
        let renewals = AbemaRenewals(
            records: records, exchange: exchange, route: { _ in .system }, clock: clock.clock, ledger: MemoryRenewalLedger(),
            log: { [weak self] in self?.lines.append($0) })
        renewals.pages = { [weak self] _ in
            self?.opened += 1
            return nil
        }
        return renewals
    }

    private func renewed(_ bearer: String, cookies: [String]) -> AbemaDeviceReply {
        AbemaDeviceReply(status: 200, body: #"{"access_token":"\#(bearer)","token_type":"Bearer"}"#, cookies: cookies)
    }

    private func assertNothingRevealed(file: StaticString = #filePath, line: UInt = #line) {
        for logged in lines {
            XCTAssertFalse(logged.contains("CANARY"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("user_"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("device-1"), logged, file: file, line: line)
        }
    }

    func testADeviceSessionRenewsWithoutAPage() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let bearer = Self.bearer("user_1-A", exp: seconds(after: 7_200_000))
        await exchange.set(renewal: renewed(bearer, cookies: ["user_session=CANARY-cookie-2; Path=/; Max-Age=86400"]))
        let renewals = make()
        let refused = await renewals.viewer([instance]) { _ in }
        XCTAssertNil(refused)
        XCTAssertEqual(opened, 0)
        let read = try await store.read()
        let saved = try XCTUnwrap(read)
        XCTAssertEqual(saved.bearer, bearer)
        XCTAssertEqual(saved.device, AbemaDeviceSessionValues(deviceId: "device-1", cookie: "user_session=CANARY-cookie-2"))
        XCTAssertTrue(renewals.succeeds(saved, first, of: instance))
        // The device ID with the saved cookie, and no bearer.
        let posts = await exchange.posts
        XCTAssertEqual(
            posts,
            [
                .init(
                    url: abemaDeviceRenewalUrl(), body: #"{"device_id":"device-1"}"#, bearer: nil,
                    cookie: "user_session=CANARY-cookie-1")
            ])
        let gets = await exchange.gets
        XCTAssertEqual(gets, 2)
        assertNothingRevealed()
    }

    func testARenewalThatKeepsTheCookieSavesTheSameCookie() async throws {
        try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let bearer = Self.bearer("user_1-A", exp: seconds(after: 7_200_000))
        await exchange.set(renewal: renewed(bearer, cookies: []))
        let refused = await make().viewer([instance]) { _ in }
        XCTAssertNil(refused)
        let saved = try await store.read()
        XCTAssertEqual(saved?.device?.cookie, "user_session=CANARY-cookie-1")
    }

    func testASignedOutDeviceSessionNeedsTheUser() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        await exchange.set(renewal: AbemaDeviceReply(status: 401, body: nil, cookies: []))
        let refused = await make().viewer([instance]) { _ in }
        XCTAssertEqual(refused, abemaAccountReadinessText(readiness: .interactionRequired)?.render())
        let saved = try await store.read()
        XCTAssertEqual(saved, first)
        assertNothingRevealed()
    }

    func testADeletedSessionCookieNeedsTheUser() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let bearer = Self.bearer("user_1-A", exp: seconds(after: 7_200_000))
        await exchange.set(renewal: renewed(bearer, cookies: ["user_session=; Path=/; Max-Age=0"]))
        let refused = await make().viewer([instance]) { _ in }
        XCTAssertEqual(refused, abemaAccountReadinessText(readiness: .interactionRequired)?.render())
        let saved = try await store.read()
        XCTAssertEqual(saved, first)
    }

    func testARejectedProfileUndoesTheRenewal() async throws {
        let first = try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let bearer = Self.bearer("user_1-A", exp: seconds(after: 7_200_000))
        await exchange.set(renewal: renewed(bearer, cookies: ["user_session=CANARY-cookie-2; Path=/"]))
        await exchange.set(profile: AbemaAccountReply(status: 401, body: nil))
        let refused = await make().viewer([instance]) { _ in }
        XCTAssertNotNil(refused)
        let saved = try await store.read()
        XCTAssertEqual(saved, first)
    }

    func testAnInconclusiveCheckKeepsTheRenewal() async throws {
        try await save(lifetimeMs: 100_000)
        clock.advance(200_000)
        let bearer = Self.bearer("user_1-A", exp: seconds(after: 7_200_000))
        await exchange.set(renewal: renewed(bearer, cookies: ["user_session=CANARY-cookie-2; Path=/"]))
        await exchange.set(profile: AbemaAccountReply(status: 503, body: nil))
        let renewals = make()
        _ = await renewals.viewer([instance]) { _ in }
        // ABEMA may have replaced the cookie: the renewal it gave stays.
        let saved = try await store.read()
        XCTAssertEqual(saved?.bearer, bearer)
        XCTAssertEqual(saved?.device?.cookie, "user_session=CANARY-cookie-2")
    }

    func testAPageSignedInAccountStillRenewsOnItsPage() async throws {
        try await save(lifetimeMs: 100_000, device: nil)
        clock.advance(200_000)
        _ = await make().viewer([instance]) { _ in }
        XCTAssertGreaterThan(opened, 0)
        let posts = await exchange.posts
        XCTAssertTrue(posts.isEmpty)
    }
}
