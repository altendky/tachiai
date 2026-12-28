import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The Twitch provider's page: its account section, Add link and the
/// configured streams. No request reaches Twitch.
@MainActor
final class ProviderPageTests: XCTestCase {
    private let keys = FakeKeys()
    private let clock = FakeClock()
    private let twitch = providerRegistryUncommittedDefault().instances[1]
    private var directory: URL!
    private var page: ProviderPage!
    private var api: FakeTwitch!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() async throws {
        page?.closed()
        try? FileManager.default.removeItem(at: directory)
    }

    private func open(_ server: FakeAccountServer, settles: Bool = true) async -> TwitchAccounts {
        let records = RecordStore(directory: directory, keys: keys)
        let accounts = TwitchAccounts(records: records, exchange: server, clock: clock.clock)
        await accounts.setForeground(true)
        api = FakeTwitch([], paths: FakeTwitch.lists)
        page = ProviderPages(accounts: accounts, records: records, routes: .test(records), api: api, clock: clock.clock)
            .page(twitch.id, .twitch)
        await page.enter()
        if settles { await settle() }
        return accounts
    }

    /// Waits until the page is doing nothing.
    private func settle(file: StaticString = #filePath, line: UInt = #line) async {
        await eventually(
            { !page.account!.busy && page.streams.map { $0.actions && $0.link?.loading != true } ?? false }, file: file, line: line)
    }

    private func connect() async {
        page.connect()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
    }

    private func addLink(_ link: String) async {
        page.streams?.openLink()
        page.streams?.submit(link)
        await settle()
    }

    // MARK: The account

    func testConnectingShowsItsCodeUntilItEnds() async throws {
        let server = FakeAccountServer()
        _ = await open(server)
        XCTAssertEqual(page.names?.primary, "Twitch")
        XCTAssertFalse(page.account!.saved)
        XCTAssertEqual(page.account!.controls, TwitchAccountControls(connect: true, validate: false, forget: false, cancel: false))

        await server.next(.token, .heldBefore)
        page.connect()
        XCTAssertNil(page.streams)
        XCTAssertEqual(page.message, settingsText(line: .updatingProviderAccess).render())
        XCTAssertTrue(page.offersRetry)
        await page.read()
        XCTAssertNil(page.streams)
        await eventually { page.account!.activation != nil }
        XCTAssertEqual(page.account!.activation?.userCode, "ABCDWXYZ")
        let waiting = twitchSignInProgressText(progress: .waiting).render()
        await eventually { page.account!.progressLine == waiting }
        // The browser covers the app and the user returns.
        page.leave()
        await page.enter()
        XCTAssertNotNil(page.account!.activation)
        await server.release()
        await settle()
        XCTAssertNil(page.account!.activation)
        // The account was read again, which leaves no line of the sign-in.
        XCTAssertNil(page.account!.progressLine)
        XCTAssertNil(page.account!.message)
        XCTAssertTrue(page.account!.saved)
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        XCTAssertEqual(page.account!.controls, TwitchAccountControls(connect: true, validate: true, forget: true, cancel: false))
    }

    func testCancellingASignInKeepsTheEarlierAccount() async {
        let server = FakeAccountServer()
        _ = await open(server)
        for status in [TwitchAccountStatus.missing, .connected] {
            await server.next(.token, .heldBefore)
            let held = await server.holds
            page.connect()
            await eventually { await server.holds == held + 1 }
            XCTAssertNotNil(page.account!.activation)
            page.cancel()
            await settle()
            XCTAssertNil(page.account!.activation)
            XCTAssertEqual(page.account!.saved, status == .connected)
            XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: status).render())
            XCTAssertNil(page.account!.progressLine)
            XCTAssertNil(page.account!.message)
            if status == .missing { await connect() }
        }
    }

    func testForgettingLeavesNoLineOfTheSignIn() async {
        _ = await open(FakeAccountServer())
        await connect()
        page.forget()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .missing).render())
        XCTAssertNil(page.account!.progressLine)
        XCTAssertNil(page.account!.message)
    }

    func testCancellingTheAutomaticCheckShowsTheSavedAccountAndChecksNoMore() async {
        let server = FakeAccountServer()
        _ = await open(server)
        await connect()
        // Twitch is not well while the page looks for a route, so it checks again.
        await server.next(.validate, .status(500))
        await server.next(.validate, .heldBefore)
        let before = await server.count(.validate) + 1
        page.leave()
        await page.enter()
        await eventually { await server.holds == 1 }
        page.cancel()
        XCTAssertNil(page.streams)
        XCTAssertFalse(page.account!.busy)
        // Twitch never answers the stopped check.
        await settle()
        XCTAssertNotNil(page.streams)
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        XCTAssertTrue(page.accountRead)
        XCTAssertTrue(page.account!.saved)
        XCTAssertEqual(page.account!.controls, TwitchAccountControls(connect: true, validate: true, forget: true, cancel: false))
        try? await Task.sleep(for: .milliseconds(50))
        var after = await server.count(.validate)
        XCTAssertEqual(after, before)
        // The user returns to the page.
        page.leave()
        await page.enter()
        await settle()
        after = await server.count(.validate)
        XCTAssertEqual(after, before + 1)
        XCTAssertNil(page.account!.progressLine)
    }

    /// Twitch does not answer while the page looks for a route.
    func testLeavingEndsTheSearchForARoute() async {
        let server = FakeAccountServer()
        _ = await open(server)
        await connect()
        page.leave()
        await server.next(.validate, .heldBefore)
        let page = page!
        let entering = Task { await page.enter() }
        await eventually { await server.holds == 1 }
        XCTAssertNil(page.streams)
        XCTAssertFalse(page.accountRead)
        XCTAssertFalse(page.accountEnabled)
        page.leave()
        await entering.value
        XCTAssertNil(page.streams)
        await page.enter()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
    }

    /// The first check after a launch: no earlier one says what is allowed.
    func testCancellingTheFirstCheckAfterALaunchSendsNoOther() async {
        let server = FakeAccountServer()
        _ = await open(server)
        await connect()
        page.closed()
        let before = await server.count(.validate) + 1
        await server.next(.validate, .status(500))
        await server.next(.validate, .heldBefore)
        _ = await open(server, settles: false)
        await eventually { await server.holds == 1 }
        page.cancel()
        await settle()
        try? await Task.sleep(for: .milliseconds(50))
        let after = await server.count(.validate)
        XCTAssertEqual(after, before)
        XCTAssertTrue(page.account!.saved)
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .needsValidation).render())
        XCTAssertEqual(page.streams?.canRefresh, false)
        XCTAssertEqual(page.streams?.canAddLink, true)

        page.validate()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        XCTAssertEqual(page.streams?.canRefresh, true)
    }

    func testCancellingASignInChecksTheEarlierAccountAgain() async {
        let server = FakeAccountServer()
        _ = await open(server)
        await connect()
        let before = await server.count(.validate)
        await server.next(.device, .heldBefore)
        page.connect()
        await eventually { await server.holds == 1 }
        page.cancel()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        let after = await server.count(.validate)
        XCTAssertEqual(after, before + 1)
    }

    func testAForgetThatCouldNotClearHoldsThePage() async {
        let server = FakeAccountServer()
        _ = await open(server)
        await connect()
        keys.refuse(.keyUnavailable(status: -25308))
        page.forget()
        await settle()
        XCTAssertTrue(page.holds)
        var closes = await page.close()
        XCTAssertFalse(closes)
        XCTAssertEqual(page.message, settingsText(line: .accountChangesUnconfirmed).render())
        XCTAssertTrue(page.offersRetry)
        await page.read()
        await settle()
        XCTAssertTrue(page.holds)
        XCTAssertEqual(page.account!.controls, TwitchAccountControls(connect: false, validate: false, forget: true, cancel: false))

        keys.refuse(nil)
        page.forget()
        await settle()
        XCTAssertFalse(page.holds)
        XCTAssertFalse(page.account!.saved)
        closes = await page.close()
        XCTAssertTrue(closes)
    }

    /// The disk refuses the mark of a Forget.
    func testAForgetThatCouldNotBeginIsRememberedAndRepeated() async throws {
        let server = FakeAccountServer()
        let accounts = await open(server)
        await connect()
        func access(_ mode: Int) throws {
            try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: directory.path)
        }
        try access(0o555)
        defer { try? access(0o755) }
        page.forget()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .notCleared).render())
        XCTAssertEqual(page.account!.controls, TwitchAccountControls(connect: false, validate: false, forget: true, cancel: false))
        XCTAssertTrue(page.holds)
        do {
            _ = try await accounts.token(for: twitch.id, refused: nil)
            XCTFail("A forgotten account's token was given")
        } catch {}

        try access(0o755)
        page.forget()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .missing).render())
        XCTAssertFalse(page.holds)
    }

    func testCancellingAgainAndAgainStopsEachChosenCheck() async {
        let server = FakeAccountServer()
        _ = await open(server)
        await connect()
        let before = await server.count(.validate)
        for _ in 0..<5 { await server.next(.validate, .heldAfter) }
        for stopped in 1...5 {
            page.validate()
            await eventually { await server.count(.validate) == before + stopped }
            page.cancel()
            // No answer came, and no check follows until the user's next one.
            await settle()
            let after = await server.count(.validate)
            XCTAssertEqual(after, before + stopped)
        }
        // A check that ends is followed by the page's own.
        page.validate()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        let after = await server.count(.validate)
        XCTAssertEqual(after, before + 7)
    }

    func testForgetDoesNotWaitForACancelledCheck() async {
        let server = FakeAccountServer()
        _ = await open(server)
        await connect()
        let before = await server.count(.validate)
        for _ in 0..<2 { await server.next(.validate, .heldBefore) }
        page.validate()
        await eventually { await server.holds == 1 }
        page.cancel()
        await settle()
        // The user's next check waits for Twitch.
        page.validate()
        await eventually { await server.holds == 2 }
        page.forget()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .missing).render())
        let after = await server.count(.validate)
        XCTAssertEqual(after, before)
        let revoked = await server.wasRevoked(1)
        XCTAssertTrue(revoked)
    }

    func testTheLogNamesHowASignInEnded() async {
        _ = await open(FakeAccountServer(pending: ["access_denied"]))
        var log: [String] = []
        page.account!.log = { log.append($0) }
        page.connect()
        await settle()
        XCTAssertTrue(log.contains("TachiaiTwitchAuth phase=DENIED failure=NONE"), "\(log)")
        XCTAssertTrue(log.contains("TachiaiTwitchAuth state=MISSING failure=NONE"), "\(log)")
        XCTAssertFalse(log.joined().contains(canaryToken))
        XCTAssertFalse(log.joined().contains("ABCDWXYZ"))
        // Every name is one the core writes as it is.
        let failures: [TwitchAuthFailure] = [
            .invalidResponse, .rejected, .clientMismatch, .userMismatch, .scopeMismatch, .expired, .network,
        ]
        let lines = [.activationExpired, .invalidCode].map(TwitchAccountLog.signInFailed)
            + failures.map { TwitchAccountLog.signInFailed(.auth(failure: $0)) }
        XCTAssertFalse(lines.joined().contains("REDACTED"), "\(lines)")
        XCTAssertTrue(lines.contains("TachiaiTwitchAuth phase=AUTH failure=INVALID_RESPONSE"), "\(lines)")
    }

    // MARK: Streams

    func testAVideoLinkNeedsNoAccount() async throws {
        _ = await open(FakeAccountServer())
        XCTAssertEqual(page.streams?.rows, [])
        XCTAssertEqual(page.streams?.canAddLink, true)
        XCTAssertEqual(page.streams?.canRefresh, false)
        XCTAssertEqual(page.streams?.notice, catalogFailureText(notice: catalogFailureNotice(failure: .accessRequired, retryAtEpochMs: nil)).render())

        await addLink("https://www.twitch.tv/midnightsumo")
        XCTAssertNotNil(page.streams?.link?.error)
        XCTAssertNil(page.streams?.link?.title)

        page.streams?.submit(" https://www.twitch.tv/videos/2300000000 ")
        await settle()
        let title = twitchUncheckedVideoTitle(id: "2300000000")
        XCTAssertEqual(page.streams?.link?.title, title)
        page.streams?.submit("")
        await settle()
        XCTAssertNil(page.streams?.link)
        XCTAssertEqual(page.streams?.rows?.map(\.title), [title])
        let sent = await api.sent.count
        XCTAssertEqual(sent, 0)

        // The same link again cannot be added.
        await addLink("https://www.twitch.tv/videos/2300000000")
        XCTAssertEqual(page.streams?.link?.canSubmit, false)
        XCTAssertEqual(page.streams?.link?.error, catalogNoticeText(notice: .alreadyConfigured).render())
    }

    func testAChannelLinkIsLookedUpWithTheAccount() async throws {
        let server = FakeAccountServer()
        let accounts = await open(server)
        await connect()
        await api.more([
            .answer(200, FakeTwitch.user), .answer(200, FakeTwitch.liveStream), .answer(404, #"{"status":404,"message":"none"}"#),
        ])
        await addLink("https://www.twitch.tv/midnightsumo")
        XCTAssertNil(page.streams?.link?.error)
        XCTAssertEqual(page.streams?.link?.title, "MidnightSumo")
        page.streams?.submit("")
        await settle()
        let row = try XCTUnwrap(page.streams?.rows?.first)
        XCTAssertEqual(row.title, "MidnightSumo")
        let token = try await accounts.token(for: twitch.id, refused: nil)
        let authorized = await api.sent.filter { $0.url.contains("/helix/") }.allSatisfy { $0.authorization == "Bearer \(token.reveal())" }
        XCTAssertTrue(authorized)

        // Saved for the next launch; Refresh keeps the same stream.
        await api.more([.answer(200, FakeTwitch.nothing)])
        page.streams?.refresh(row.id)
        await settle()
        XCTAssertEqual(page.streams?.rows?.map(\.id), [row.id])
        XCTAssertEqual(page.streams?.rows?.first?.title, twitchUnavailableTitle(video: false, identity: "40934651"))
        let saved = try await RecordStore(directory: directory, keys: keys).read(.streamList(twitch.id))
        XCTAssertNotNil(saved)
        page.streams?.remove(row.id)
        await settle()
        XCTAssertEqual(page.streams?.rows, [])
    }

    func testStreamsAreReordered() async throws {
        _ = await open(FakeAccountServer())
        for id in ["2300000001", "2300000002"] {
            await addLink("https://www.twitch.tv/videos/\(id)")
            page.streams?.submit("")
            await settle()
        }
        let rows = try XCTUnwrap(page.streams?.rows)
        page.streams?.move(rows[1].id, by: -1)
        await settle()
        XCTAssertEqual(page.streams?.rows?.map(\.id), [rows[1].id, rows[0].id])
        // A drag's order is saved once this returns.
        await page.streams?.reorder(rows.map(\.id))
        XCTAssertEqual(page.streams?.rows, rows)
        XCTAssertEqual(page.streams?.actions, true)
    }

    func testAnUnreadableListIsNotChanged() async throws {
        let store = RecordStore(directory: directory, keys: keys)
        try await store.write(Data("{}".utf8), to: .streamList(twitch.id))
        let records = RecordStore(directory: directory, keys: keys)
        let accounts = TwitchAccounts(
            records: records, exchange: FakeAccountServer(), clock: clock.clock)
        await accounts.setForeground(true)
        page = ProviderPages(accounts: accounts, records: records, routes: .test(records), api: FakeTwitch([]), clock: clock.clock)
            .page(twitch.id, .twitch)
        await page.enter()
        await eventually { page.streams?.notice != nil }
        XCTAssertEqual(page.streams?.notice, catalogNoticeText(notice: .streamsUnreadable).render())
        XCTAssertNotNil(page.streams?.retryLabel)
        XCTAssertEqual(page.streams?.canAddLink, false)
        let stored = try await store.read(.streamList(twitch.id))
        XCTAssertEqual(stored, Data("{}".utf8))
    }

    // MARK: The streams screen

    func testConfiguredChannelsShowWhetherTheyAreLive() async throws {
        let server = FakeAccountServer()
        let accounts = await open(server)
        await connect()
        let records = RecordStore(directory: directory, keys: keys)
        _ = try await ConfiguredStreamStore(twitch, records: records).write(.add(entry: FindStreamsEntry(
            key: CatalogResourceKey(provider: "twitch", kind: "broadcaster", identity: "40934651", intent: "CHANNEL"),
            title: "MidnightSumo", availability: .offline, scheduledStartMs: nil, durationSeconds: nil, broadcastTimes: nil)))
        let api = FakeTwitch([.answer(200, FakeTwitch.liveStream)])
        let picker = ProviderPages(accounts: accounts, records: records, routes: .test(records), api: api, clock: clock.clock).picker
        await picker.refresh()
        picker.visible(true, watching: false)
        let live = pickerLiveStatusText(status: .live).render()
        await eventually { picker.state.providers[1].streams.first?.lines == [live] }
    }

    // MARK: The provider-data store (#1995)

    private func saveChannel(_ identity: String, _ title: String, in records: RecordStore) async throws {
        _ = try await ConfiguredStreamStore(twitch, records: records).write(.add(entry: FindStreamsEntry(
            key: CatalogResourceKey(provider: "twitch", kind: "broadcaster", identity: identity, intent: "CHANNEL"),
            title: title, availability: .offline, scheduledStartMs: nil, durationSeconds: nil, broadcastTimes: nil)))
    }

    private func savedStreams() async throws -> [FindStreamsStream] {
        try await ConfiguredStreamStore(twitch, records: RecordStore(directory: directory, keys: keys)).read().shown
    }

    private func providerData() async throws -> [ProviderDataRecord] {
        let stored = try await RecordStore(directory: directory, keys: keys).read(.providerData)
        return providerDataRecords(store: providerDataLoad(json: stored.map { String(decoding: $0, as: UTF8.self) }))
    }

    func testAListingUpdatesTheSavedStreamAndItsRow() async throws {
        try await saveChannel("2", "Old name", in: RecordStore(directory: directory, keys: keys))
        _ = await open(FakeAccountServer())
        XCTAssertEqual(page.streams?.rows?.map(\.title), ["Old name"])
        let channel = #"{"broadcaster_id":"2","broadcaster_login":"c2","broadcaster_name":"Gamma","followed_at":"2022-05-24T22:22:08Z"}"#
        let live = #"{"id":"92","user_id":"2","user_login":"c2","user_name":"Gamma","type":"live","title":"Now"}"#
        await api.answer("/helix/channels/followed", [.answer(200, #"{"data":[\#(channel)],"pagination":{}}"#)])
        await api.answer("/helix/streams/followed", [.answer(200, #"{"data":[\#(live)],"pagination":{}}"#)])
        await connect()
        await eventually { page.streams?.rows?.map(\.title) == ["Gamma"] }
        let saved = try await savedStreams()
        XCTAssertEqual(saved.map(\.entry.title), ["Gamma"])
        XCTAssertEqual(saved.map(\.entry.availability), [.live])
        let records = try await providerData()
        XCTAssertEqual(records.map(\.resource.identity), ["2"])
        guard case .present("Gamma", _)? = records.first?.title else { return XCTFail("\(records)") }
    }

    func testALiveCheckOnTheStreamsScreenUpdatesTheSavedChannelAndItsRowInPlace() async throws {
        let server = FakeAccountServer()
        let records = RecordStore(directory: directory, keys: keys)
        try await saveChannel("40934651", "MidnightSumo", in: records)
        let accounts = TwitchAccounts(records: records, exchange: server, clock: clock.clock)
        await accounts.setForeground(true)
        api = FakeTwitch([], paths: FakeTwitch.lists)
        let pages = ProviderPages(accounts: accounts, records: records, routes: .test(records), api: api, clock: clock.clock)
        page = pages.page(twitch.id, .twitch)
        await page.enter()
        await settle()
        await connect()
        let offline = try XCTUnwrap(page.streams?.rows?.first)
        await api.answer("/helix/streams", [.answer(200, FakeTwitch.liveStream)])
        await pages.picker.refresh()
        pages.picker.visible(true, watching: false)
        // The row on screen takes the live status without being read again.
        await eventually { page.streams?.rows?.first?.details != offline.details }
        XCTAssertEqual(page.streams?.rows?.map(\.id), [offline.id])
        XCTAssertEqual(page.streams?.rows?.first?.title, "MidnightSumo")
        let saved = try await savedStreams()
        XCTAssertEqual(saved.map(\.entry.availability), [.live])
        let stored = try await providerData()
        XCTAssertEqual(stored.map(\.title), [.neverRead])
        pages.picker.visible(false, watching: false)
        guard case .present(.live, _)? = stored.first?.availability else { return XCTFail("\(stored)") }
    }

    func testTheProvidersPageListsTheInstances() async throws {
        let accounts = await open(FakeAccountServer())
        let records = RecordStore(directory: directory, keys: keys)
        let pages = ProviderPages(accounts: accounts, records: records, routes: .test(records), api: FakeTwitch([]), clock: clock.clock)
        let list = pages.list()
        await list.read()
        XCTAssertEqual(list.rows?.map(\.name), ["ABEMA", "Twitch"])
        XCTAssertNil(list.message)
        try await records.write(Data("{}".utf8), to: .providerRegistry)
        let unreadable = pages.list()
        await unreadable.read()
        XCTAssertEqual(unreadable.message, settingsText(line: .providerSetupUnreadable).render())
    }
}
