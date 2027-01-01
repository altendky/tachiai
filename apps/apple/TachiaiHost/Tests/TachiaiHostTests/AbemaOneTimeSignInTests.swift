import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's TV sign-in by the account's ID and a one-time password (#2040)
/// without a screen: ABEMA's page prepares a fresh guest, whose bearer sends
/// the sign-in once; the core reads the answer, and the account passes the QR
/// sign-in's checks and is saved with its device session. Every answer,
/// bearer and password is made up; no line names a token, cookie, password
/// or account.
@MainActor
final class AbemaOneTimeSignInTests: XCTestCase {
    nonisolated private static let guestBearer = bearer("guest-1", exp: 1_900_000_000)
    nonisolated private static let guest = AbemaSignInGuest(guestId: "guest-1", guestBearer: guestBearer, deadlineMs: .max)
    private static let id = "user_1-A"
    private static let password = "CANARY1pw"
    private static let cookie = "user_session=CANARY-cookie-1; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Secure"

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

    /// ABEMA's sign-in of `user_1-A` on the guest's device.
    private static func signedIn(cookies: [String] = [cookie]) -> AbemaDeviceReply {
        AbemaDeviceReply(
            status: 200, body: #"{"access_token":"\#(bearer("user_1-A", exp: 2_000_000_000))","user_id":"user_1-A"}"#,
            cookies: cookies)
    }

    private var store: AbemaGrantStore {
        AbemaGrantStore(instance: instance, records: RecordStore(directory: directory, keys: keys))
    }

    /// Apple TV's section: no email sign-in, with the QR code and the ID and
    /// one-time password sign-ins.
    private func open(
        _ exchange: FakeAbemaDevice,
        guests: @escaping @Sendable () async -> AbemaSignInGuest? = { AbemaOneTimeSignInTests.guest }
    ) async -> AbemaAccountModel {
        let model = AbemaAccountModel(
            instance: instance, store: store, exchange: exchange, route: { _ in .system }, clock: clock.clock,
            available: false, deviceLinks: { nil }, oneTimeGuests: guests)
        self.model = model
        model.log = { [weak self] in self?.lines.append($0) }
        model.enter(checks: true)
        await eventually { model.controls(enabled: true).actionsEnabled }
        return model
    }

    private func compact(_ status: AbemaAccountStatus) -> String {
        abemaAccountCompactText(compact: .status(status: status)).render()
    }

    /// How the sign-in ended, once it has.
    private func ended(_ model: AbemaAccountModel) async -> AbemaOneTimeSignInProgress? {
        await eventually {
            switch model.deviceSignIn?.oneTime {
            case .succeeded, .failed: !model.holds
            default: false
            }
        }
        return model.deviceSignIn?.oneTime
    }

    private func assertNothingRevealed(file: StaticString = #filePath, line: UInt = #line) {
        for logged in lines {
            XCTAssertFalse(logged.contains("CANARY"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("user_"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("guest-1"), logged, file: file, line: line)
            XCTAssertFalse(logged.contains("device-1"), logged, file: file, line: line)
        }
    }

    /// The one sign-in request: the core's body, with the guest's bearer.
    private func assertSentOnce(_ exchange: FakeAbemaDevice, file: StaticString = #filePath, line: UInt = #line) async throws {
        let posts = await exchange.posts
        let body = try revealAbemaOneTimePasswordLoginBody(userId: Self.id, password: Self.password)
        XCTAssertEqual(
            posts,
            [.init(url: abemaRequestUrl(request: .oneTimePasswordLogin)!, body: body, bearer: Self.guestBearer, cookie: nil)],
            file: file, line: line)
    }

    // MARK: The guest

    func testAbemasPagePreparesAFreshGuest() async throws {
        let abema = FakeAbema()
        await abema.set(.profile(userId: FakeAbema.user), #"{"profile":{"userId":"\#(FakeAbema.user)"}}"#)
        let records = RecordStore(directory: directory, keys: keys)
        let prepare = abema.parts.signInGuests(providerRegistryUncommittedDefault().instances[0].id, .test(records), clock.clock)
        let prepared = await prepare()
        let guest = try XCTUnwrap(prepared)
        XCTAssertEqual(guest.guestId, FakeAbema.user)
        XCTAssertEqual(guest.guestBearer, canaryToken)
        XCTAssertGreaterThan(guest.deadlineMs, clock.clock.monotonicMs())
        // One page of its own, which ended with it.
        let opened = await abema.opened
        XCTAssertEqual(opened.count, 1)
        XCTAssertTrue(opened.first?.start.contains("PREPARE_ACCOUNT_VALIDATION") == true)
        let ended = await abema.ended
        XCTAssertEqual(ended, 1)
        XCTAssertFalse("\(guest)".contains("CANARY"))
    }

    func testAnotherGuestsProfileGivesNoGuest() async throws {
        let abema = FakeAbema()
        await abema.set(.profile(userId: FakeAbema.user), #"{"profile":{"userId":"guest-2"}}"#)
        let records = RecordStore(directory: directory, keys: keys)
        let prepare = abema.parts.signInGuests(providerRegistryUncommittedDefault().instances[0].id, .test(records), clock.clock)
        let guest = await prepare()
        XCTAssertNil(guest)
    }

    // MARK: Signing in

    func testASignedInAccountIsSavedWithItsDeviceSession() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.signedIn())
        let model = await open(exchange)
        XCTAssertTrue(model.oneTimeAvailable)
        XCTAssertEqual(model.compact, compact(.missing))
        model.connectOneTime(id: Self.id, password: Self.password)
        XCTAssertTrue(model.holds)
        let progress = await ended(model)
        XCTAssertEqual(progress, .succeeded)
        XCTAssertNil(model.deviceSignIn?.activation)
        XCTAssertEqual(model.compact, compact(.connected))
        let read = try await store.read()
        let saved = try XCTUnwrap(read)
        XCTAssertEqual(saved.userId, "user_1-A")
        XCTAssertEqual(saved.expiresAtMs, 2_000_000_000_000)
        XCTAssertEqual(saved.device, AbemaDeviceSessionValues(deviceId: "device-1", cookie: "user_session=CANARY-cookie-1"))
        try await assertSentOnce(exchange)
        // The account's profile and email were checked.
        let gets = await exchange.gets
        XCTAssertEqual(gets, 2)
        XCTAssertTrue(lines.contains(AbemaAccountLog.signIn(AbemaSignInStep.grantStored.rawValue)))
        assertNothingRevealed()
    }

    func testAWrongIdOrPasswordSavesNothing() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: AbemaDeviceReply(status: 404, body: nil, cookies: []))
        let model = await open(exchange)
        model.connectOneTime(id: Self.id, password: Self.password)
        let progress = await ended(model)
        XCTAssertEqual(progress, .failed(failure: .wrongCredentials))
        XCTAssertTrue(
            model.deviceHelp.hasSuffix(abemaOneTimeSignInProgressText(progress: .failed(failure: .wrongCredentials)).render()))
        let saved = try await store.read()
        XCTAssertNil(saved)
        try await assertSentOnce(exchange)
        let gets = await exchange.gets
        XCTAssertEqual(gets, 0)
        assertNothingRevealed()
    }

    func testAUsedPasswordSavesNothing() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: AbemaDeviceReply(status: 412, body: nil, cookies: []))
        let model = await open(exchange)
        model.connectOneTime(id: Self.id, password: Self.password)
        let progress = await ended(model)
        XCTAssertEqual(progress, .failed(failure: .passwordUsed))
        let saved = try await store.read()
        XCTAssertNil(saved)
    }

    /// ABEMA did not answer: the password may be spent, so nothing sends it
    /// again and the user is asked for a new one.
    func testAnUnansweredSignInIsNotSentAgain() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: AbemaDeviceReply(status: 503, body: nil, cookies: []))
        let model = await open(exchange)
        model.connectOneTime(id: Self.id, password: Self.password)
        let progress = await ended(model)
        XCTAssertEqual(progress, .failed(failure: .account(failure: .temporary)))
        try await assertSentOnce(exchange)
    }

    func testASignInWithoutTheSessionCookieSavesNothing() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.signedIn(cookies: []))
        let model = await open(exchange)
        model.connectOneTime(id: Self.id, password: Self.password)
        let progress = await ended(model)
        guard case .failed = progress else { return XCTFail("\(String(describing: progress))") }
        let saved = try await store.read()
        XCTAssertNil(saved)
        let gets = await exchange.gets
        XCTAssertEqual(gets, 0)
        assertNothingRevealed()
    }

    func testTheGuestsOwnAccountIsNotSaved() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(profile: AbemaAccountReply(status: 200, body: #"{"profile":{"userId":"guest-1"}}"#))
        await exchange.set(pending: [], granted: Self.signedIn())
        let model = await open(exchange)
        model.connectOneTime(id: Self.id, password: Self.password)
        let progress = await ended(model)
        guard case .failed = progress else { return XCTFail("\(String(describing: progress))") }
        let saved = try await store.read()
        XCTAssertNil(saved)
    }

    func testWithoutAGuestNothingIsSent() async throws {
        let exchange = FakeAbemaDevice()
        let model = await open(exchange, guests: { nil })
        model.connectOneTime(id: Self.id, password: Self.password)
        let progress = await ended(model)
        XCTAssertEqual(progress, .failed(failure: .account(failure: .temporary)))
        let posts = await exchange.posts
        XCTAssertTrue(posts.isEmpty)
    }

    func testCancelEndsTheSignInAndSavesNothing() async throws {
        let exchange = FakeAbemaDevice()
        await exchange.set(pending: [], granted: Self.signedIn())
        await exchange.hold(true)
        let model = await open(exchange)
        model.connectOneTime(id: Self.id, password: Self.password)
        await eventually { await exchange.posts.count == 1 }
        XCTAssertEqual(model.deviceSignIn?.oneTime, .signingIn)
        model.cancel()
        XCTAssertFalse(model.deviceSigningIn)
        await exchange.hold(false)
        try await Task.sleep(for: .milliseconds(50))
        let saved = try await store.read()
        XCTAssertNil(saved)
        assertNothingRevealed()
    }

    func testTheHelpDescribesTheOneTimePasswordSignIn() async throws {
        let model = await open(FakeAbemaDevice())
        XCTAssertEqual(
            model.deviceHelp,
            abemaAccountDeviceHelpText(
                status: .missing, progress: .idle, device: nil, oneTime: nil, webView: false, oneTimePassword: true
            ).render())
    }
}
