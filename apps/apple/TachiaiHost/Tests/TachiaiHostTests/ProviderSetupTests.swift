import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Adding, naming, reordering and deleting provider instances, each with its
/// own account and streams. No request reaches Twitch.
@MainActor
final class ProviderSetupTests: XCTestCase {
    private let keys = FakeKeys()
    private let clock = FakeClock()
    private let server = FakeAccountServer()
    private let first = providerRegistryUncommittedDefault().instances[1].id
    private var directory: URL!
    private var records: RecordStore!
    private var accounts: TwitchAccounts!
    private var pages: ProviderPages!
    private var list: ProviderList!
    private var opened: [ProviderPage] = []

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: keys)
        accounts = TwitchAccounts(records: records, exchange: server, clock: clock.clock)
        await accounts.setForeground(true)
        let video = #"{"data":[{"id":"2300000000","stream_id":null,"user_id":"1","user_login":"c","user_name":"C","title":"Day 1","#
            + #""created_at":"2026-10-10T00:00:00Z","published_at":"2026-10-10T00:00:00Z","type":"archive","duration":"1h"}]}"#
        let answers = FakeTwitch.lists.merging(["/helix/videos": [.answer(200, video)]]) { $1 }
        pages = ProviderPages(accounts: accounts, records: records, routes: .test(records), api: FakeTwitch([], paths: answers), clock: clock.clock)
        list = pages.list()
        await list.read()
    }

    override func tearDown() async throws {
        for page in opened { page.closed() }
        try access(0o755)
        try? FileManager.default.removeItem(at: directory)
    }

    private func access(_ mode: Int) throws {
        guard FileManager.default.fileExists(atPath: directory.path) else { return }
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: directory.path)
    }

    private func names() -> [String] { list.rows?.map(\.name) ?? [] }

    private func addTwitch() async throws -> String {
        list.add(try XCTUnwrap(list.additions.last))
        XCTAssertFalse(list.actions)
        await list.settled()
        return try XCTUnwrap(list.rows?.last?.id)
    }

    private func open(_ id: String, connecting: Bool = false) async -> ProviderPage {
        let page = pages.page(id, .twitch)
        opened.append(page)
        await page.enter()
        await settle(page)
        if connecting {
            page.connect()
            await settle(page)
            XCTAssertEqual(page.account?.status, twitchAccountStatusText(status: .connected).render())
        }
        return page
    }

    private func settle(_ page: ProviderPage) async {
        await eventually { page.account?.busy != true && page.streams.map { $0.actions && $0.link?.loading != true } ?? false }
    }

    // MARK: The list

    func testAddingAndReordering() async throws {
        XCTAssertEqual(list.additions.map(\.title), ["Add ABEMA instance", "Add Twitch instance"])
        XCTAssertEqual(list.additions.map(\.enabled), [true, true])
        let second = try await addTwitch()
        XCTAssertEqual(names(), ["ABEMA", "Twitch", "Twitch 2"])
        XCTAssertNotEqual(second, first)
        list.move(second, by: -2)
        await list.settled()
        XCTAssertEqual(names(), ["Twitch 2", "ABEMA", "Twitch"])
        // Not past either end.
        list.move(second, by: -1)
        XCTAssertTrue(list.actions)
        // It stays where it was moved while that is saved.
        list.move(second, by: 1)
        XCTAssertEqual(names(), ["ABEMA", "Twitch 2", "Twitch"])
        await list.settled()
        list.move(second, by: 1)
        await list.settled()
        XCTAssertEqual(names(), ["ABEMA", "Twitch", "Twitch 2"])
        list.move(second, by: 0)
        XCTAssertTrue(list.actions)
        let again = pages.list()
        await again.read()
        XCTAssertEqual(again.rows, list.rows)
    }

    func testNoMoreThanTheLimitAreAdded() async throws {
        while list.additions.last?.enabled == true { _ = try await addTwitch() }
        XCTAssertEqual(list.rows?.count, Int(modelLimits().maxProviderInstances))
    }

    func testAChangeThatCannotBeSavedReplacesNothing() async throws {
        _ = try await addTwitch()
        try access(0o555)
        list.delete(first)
        await list.settled()
        XCTAssertEqual(list.message, settingsText(line: .providerSetupUnchanged).render())
        XCTAssertEqual(names(), ["ABEMA", "Twitch", "Twitch 2"])
        XCTAssertTrue(list.actions)
        list.move(first, by: -1)
        await list.settled()
        XCTAssertEqual(names(), ["ABEMA", "Twitch", "Twitch 2"])
        try access(0o755)
        list.delete(first)
        await list.settled()
        XCTAssertNil(list.message)
        XCTAssertEqual(names(), ["ABEMA", "Twitch 2"])
    }

    func testAnUnreadableSetupIsNotChanged() async throws {
        try await records.write(Data("{}".utf8), to: .providerRegistry)
        await list.read()
        XCTAssertEqual(list.message, settingsText(line: .providerSetupUnreadable).render())
        XCTAssertFalse(list.actions)
        list.delete(first)
        await list.settled()
        let stored = try await records.read(.providerRegistry)
        XCTAssertEqual(stored, Data("{}".utf8))
    }

    func testUnreadableRoutesHoldTheList() async throws {
        try await records.write(Data("{}".utf8), to: .routeInventory)
        await list.read()
        XCTAssertEqual(list.message, settingsText(line: .providerSetupUnreadable).render())
        XCTAssertFalse(list.actions)
    }

    // MARK: Several accounts

    func testEachInstanceHasItsOwnAccountAndDeletingForgetsIt() async throws {
        let second = try await addTwitch()
        let one = await open(first, connecting: true)
        let two = await open(second)
        XCTAssertEqual(two.account?.saved, false)
        two.connect()
        await settle(two)
        XCTAssertEqual(one.account?.saved, true)
        for page in [one, two] {
            page.streams?.openLink()
            page.streams?.submit("https://www.twitch.tv/videos/2300000000")
            await settle(page)
            page.streams?.submit("")
            await settle(page)
            XCTAssertEqual(page.streams?.rows?.count, 1)
            page.closed()
        }

        list.delete(second)
        await list.settled()
        XCTAssertEqual(names(), ["ABEMA", "Twitch"])
        // Its tokens are revoked, and nothing of it can be read.
        await eventually { await self.server.wasRevoked(2) }
        let streams = try await records.read(.streamList(second))
        XCTAssertNil(streams)
        let grants = TwitchGrantStore(instance: second, records: records, wallMs: clock.clock.wallMs)
        guard case .missing = try await grants.read() else { return XCTFail("The account is still stored") }
        let gone = pages.page(second, .twitch)
        await gone.enter()
        XCTAssertEqual(gone.message, settingsText(line: .instanceUnavailableReturn).render())
        XCTAssertNil(gone.streams)

        // The other one is as it was.
        let kept = await open(first)
        XCTAssertEqual(kept.account?.saved, true)
        XCTAssertEqual(kept.streams?.rows?.count, 1)
        let revoked = await server.wasRevoked(1)
        XCTAssertFalse(revoked)
    }

    // MARK: Names

    func testANameIsSavedAsItIsTyped() async throws {
        let page = await open(first)
        XCTAssertEqual(page.naming.defaultName, "Twitch")
        XCTAssertEqual(page.naming.draft, "")
        for draft in ["S", "Su", " Sumo "] { page.naming.change(draft) }
        XCTAssertTrue(page.naming.saving)
        XCTAssertTrue(page.holds)
        XCTAssertFalse(page.accountEnabled)
        XCTAssertEqual(page.naming.note, settingsText(line: .savingChanges).render())
        await page.naming.settled()
        XCTAssertFalse(page.holds)
        XCTAssertEqual(page.naming.draft, " Sumo ")
        XCTAssertEqual(page.names?.primary, "Sumo")
        XCTAssertEqual(page.names?.service, "Twitch")
        XCTAssertEqual(page.naming.note, settingsText(line: .changesSaveAutomatically).render())
        await list.read()
        XCTAssertEqual(list.rows?.last?.primary, "Sumo")
        // An empty name is the default one.
        page.naming.change("")
        await page.naming.settled()
        XCTAssertEqual(page.names?.primary, "Twitch")
    }

    func testANameInUseIsNotSaved() async throws {
        _ = try await addTwitch()
        let page = await open(first)
        page.naming.change("twitch 2")
        XCTAssertFalse(page.naming.valid)
        XCTAssertFalse(page.naming.saving)
        XCTAssertFalse(page.holds)
        XCTAssertEqual(page.naming.note, settingsText(line: .nameInvalid).render())
        // What is typed stays when the page is read again.
        await page.read()
        await settle(page)
        XCTAssertEqual(page.naming.draft, "twitch 2")
        XCTAssertEqual(page.names?.primary, "Twitch")
        page.naming.change("twitch 3")
        XCTAssertTrue(page.naming.valid)
        await page.naming.settled()
        XCTAssertEqual(page.names?.primary, "twitch 3")
    }

    func testANameThatCannotBeSavedHoldsThePage() async throws {
        _ = try await addTwitch()
        let page = await open(first)
        try access(0o555)
        page.naming.change("Sumo")
        await page.naming.settled()
        XCTAssertTrue(page.naming.failed)
        XCTAssertEqual(page.names?.primary, "Twitch")
        XCTAssertTrue(page.holds)
        var closes = await page.close()
        XCTAssertFalse(closes)
        XCTAssertNil(page.message)
        page.naming.retry()
        await page.naming.settled()
        XCTAssertTrue(page.naming.failed)

        try access(0o755)
        page.naming.retry()
        await page.naming.settled()
        XCTAssertFalse(page.naming.failed)
        XCTAssertEqual(page.names?.primary, "Sumo")

        try access(0o555)
        page.naming.change("Other")
        await page.naming.settled()
        page.naming.discard()
        XCTAssertEqual(page.naming.draft, "Sumo")
        closes = await page.close()
        XCTAssertTrue(closes)
        await list.read()
        XCTAssertEqual(list.rows?.first { $0.id == self.first }?.primary, "Sumo")
    }
}
