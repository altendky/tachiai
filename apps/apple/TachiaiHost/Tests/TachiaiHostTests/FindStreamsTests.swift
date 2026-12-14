import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Find streams on a Twitch provider's page. No request reaches Twitch.
@MainActor
final class FindStreamsTests: XCTestCase {
    private let clock = FakeClock()
    private let server = FakeAccountServer()
    private let api = FakeTwitch([], paths: FakeTwitch.lists)
    private let twitch = providerRegistryUncommittedDefault().instances[1]
    private var directory: URL!
    private var page: ProviderPage!

    private let following = "following"
    private let continues = twitchContinueWatchingPolicy().collectionId

    private var streams: StreamManagement { page.streams! }

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let records = RecordStore(directory: directory, keys: FakeKeys())
        let accounts = TwitchAccounts(records: records, exchange: server, clock: clock.clock)
        await accounts.setForeground(true)
        page = ProviderPages(accounts: accounts, records: records, routes: .test(records), api: api, clock: clock.clock)
            .page(twitch.id, .twitch)
    }

    override func tearDown() async throws {
        page.closed()
        try? FileManager.default.removeItem(at: directory)
    }

    /// Opens the page of a connected account.
    private func open() async {
        await page.enter()
        await settle()
        page.connect()
        await settle()
    }

    private func settle(file: StaticString = #filePath, line: UInt = #line) async {
        await eventually(
            { !page.account!.busy && page.streams.map { $0.actions && !$0.readingPage } ?? false }, file: file, line: line)
    }

    private func titles() -> [String] { streams.entries.map { streams.result($0).title } }

    private static func channel(_ id: Int, _ name: String) -> String {
        #"{"broadcaster_id":"\#(id)","broadcaster_login":"c\#(id)","broadcaster_name":"\#(name)","followed_at":"2022-05-24T22:22:08Z"}"#
    }
    private static func live(_ id: Int, _ name: String) -> String {
        #"{"id":"9\#(id)","user_id":"\#(id)","user_login":"c\#(id)","user_name":"\#(name)","type":"live","title":"Now"}"#
    }
    private static func video(_ id: Int, of channel: Int) -> String {
        #"{"id":"\#(id)","stream_id":null,"user_id":"\#(channel)","user_login":"c\#(channel)","user_name":"C","title":"Day \#(id)","#
            + #""created_at":"2026-10-10T00:00:00Z","published_at":"2026-10-10T00:00:00Z","type":"archive","duration":"3m21s"}"#
    }
    private static func found(_ id: Int, _ name: String, live: Bool) -> String {
        #"{"id":"\#(id)","broadcaster_login":"c\#(id)","display_name":"\#(name)","is_live":\#(live),"title":"Now"}"#
    }
    private static func list(_ rows: [String], next: String? = nil) -> FakeTwitch.Step {
        let cursor = next.map { #"{"cursor":"\#($0)"}"# } ?? "{}"
        return .answer(200, #"{"data":[\#(rows.joined(separator: ","))],"pagination":\#(cursor)}"#)
    }
    private static func watched(_ id: Int) -> FakeTwitch.Step {
        .answer(
            200,
            #"{"data":{"currentUser":{"id":"9000","viewedVideos":{"edges":[{"history":{"position":50,"updatedAt":1799999000000},"#
                + #""node":{"id":"\#(id)","title":"Video \#(id)","lengthSeconds":100,"owner":{"id":"42","login":"c42"}}}]}}}}"#)
    }

    private func follow() async {
        await api.answer("/helix/channels/followed", [Self.list([Self.channel(1, "Beta"), Self.channel(2, "Gamma"), Self.channel(3, "Alpha")])])
        await api.answer("/helix/streams/followed", [Self.list([Self.live(2, "Gamma")])])
    }

    // MARK: Following and a channel's videos

    func testFollowedChannelsAreListedFirstAndCanBeAdded() async {
        await follow()
        await open()
        XCTAssertEqual(streams.tabs.map(\.title), ["Live channels", "Following", "History", "Continue watching"])
        XCTAssertEqual(streams.tabs.map(\.available), [true, true, false, true])
        XCTAssertEqual(streams.selectedTab, following)
        XCTAssertNil(streams.notice)
        // Live channels first, each group by name.
        XCTAssertEqual(titles(), ["Gamma", "Alpha", "Beta"])
        let users = await api.queries("/helix/channels/followed").map { $0.first { $0.name == "user_id" }?.value }
        XCTAssertEqual(users, ["9000"])

        let entry = streams.entries[0]
        XCTAssertTrue(streams.result(entry).canAdd)
        XCTAssertFalse(streams.result(entry).added)
        streams.add(entry)
        await settle()
        XCTAssertEqual(streams.rows?.map(\.title), ["Gamma"])
        XCTAssertTrue(streams.result(entry).added)
        XCTAssertFalse(streams.result(entry).canAdd)
        XCTAssertEqual(titles(), ["Gamma", "Alpha", "Beta"])
    }

    func testNothingIsListedAfterACancelledCheckUntilTheAccountIsChecked() async {
        await follow()
        await open()
        let checks = await server.count(.validate)
        let requests = await api.sent.count
        await server.next(.validate, .heldBefore)
        page.validate()
        await eventually { await server.holds == 1 }
        page.cancel()
        await settle()
        // As on Android: though the check before it still holds.
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        XCTAssertEqual(streams.tabs.map(\.available), [false, false, false, false])
        XCTAssertEqual(streams.notice, catalogFailureText(notice: catalogFailureNotice(failure: .notVerified, retryAtEpochMs: nil)).render())
        XCTAssertNil(streams.retryLabel)
        streams.select(tab: StreamManagement.browseTab)
        streams.search("sumo")
        streams.select(tab: following)
        await settle()
        XCTAssertEqual(streams.entries, [])
        try? await Task.sleep(for: .milliseconds(50))
        var after = await server.count(.validate)
        XCTAssertEqual(after, checks)
        let sent = await api.sent.count
        XCTAssertEqual(sent, requests)

        // Where a notice does offer Retry, that checks the account, too.
        streams.retry()
        await eventually { page.streams?.tabs.contains(where: \.available) == true }
        await settle()
        after = await server.count(.validate)
        XCTAssertEqual(after, checks + 1)
        XCTAssertNil(streams.notice)
        XCTAssertEqual(titles(), ["Gamma", "Alpha", "Beta"])
    }

    func testAChannelsVideosAreListedAndBackReturns() async throws {
        await follow()
        await api.answer("/helix/videos", [Self.list([Self.video(11, of: 3), Self.video(12, of: 3)])])
        await open()
        let root = streams.shown.id
        let alpha = streams.entries[1]
        XCTAssertNotNil(streams.result(alpha).action)
        streams.browse(alpha)
        await settle()
        XCTAssertNotEqual(streams.shown.id, root)
        XCTAssertEqual(streams.heading, "Videos from Alpha")
        XCTAssertNotNil(streams.shown.backLabel)
        XCTAssertEqual(titles(), ["Day 11", "Day 12"])
        let video = streams.entries[0]
        XCTAssertNil(streams.result(video).action)
        XCTAssertTrue(streams.result(video).details.contains("3m"), streams.result(video).details)
        streams.add(video)
        await settle()
        XCTAssertEqual(streams.rows?.map(\.title), ["Day 11"])
        XCTAssertNil(streams.rows?.first?.browse)

        // The list stays below it, and it goes off screen as it is.
        XCTAssertEqual(streams.steps, 1)
        let videos = streams.shown
        XCTAssertEqual(streams.listing(at: 0).id, root)
        XCTAssertEqual(streams.listing(at: 1), videos)
        streams.back(to: 1)
        XCTAssertEqual(streams.steps, 1)
        streams.back(to: 0)
        await settle()
        XCTAssertEqual(streams.steps, 0)
        XCTAssertEqual(streams.listing(at: 0), streams.shown)
        XCTAssertEqual(streams.listing(at: 1).id, videos.id)
        XCTAssertEqual(streams.shown.id, root)
        XCTAssertEqual(titles(), ["Gamma", "Alpha", "Beta"])
        XCTAssertNil(streams.shown.backLabel)
        let reads = await api.queries("/helix/channels/followed").count
        XCTAssertEqual(reads, 1)

        // A configured channel lists its videos too.
        streams.add(streams.entries[1])
        await settle()
        let row = try XCTUnwrap(streams.rows?.last)
        XCTAssertNotNil(row.browse)
        streams.browse(row)
        await settle()
        XCTAssertEqual(streams.heading, "Videos from Alpha")
    }

    func testAnotherChannelsVideosAreRefused() async {
        await follow()
        await api.answer("/helix/videos", [Self.list([Self.video(11, of: 4)])])
        await open()
        streams.browse(streams.entries[1])
        await settle()
        XCTAssertEqual(streams.entries, [])
        XCTAssertNotNil(streams.notice)
        XCTAssertNil(streams.empty)
    }

    func testATabKeepsThePagesPlace() async {
        await follow()
        await api.answer("/helix/streams", [Self.list([Self.live(1, "One")])])
        await open()
        let places = ListingPlaces()
        places.scrolled(to: 0)
        places.controls(at: 400)
        places.show(ListingPlaces.Shown(streams, listing: streams.shown.id))
        places.scrolled(to: 700)
        places.select(tab: StreamManagement.browseTab, in: streams)
        places.show(ListingPlaces.Shown(streams, listing: streams.shown.id))
        XCTAssertEqual(places.leastHeight(600), 1300)
        await settle()
        XCTAssertEqual(titles(), ["One"])
        streams.browse(streams.entries[0])
        places.show(ListingPlaces.Shown(streams, listing: streams.shown.id))
        XCTAssertEqual(places.place, 400)
        XCTAssertEqual(places.moves, 1)
    }

    // MARK: Paging

    func testTheNextPageIsReadNearTheEnd() async {
        await open()
        XCTAssertNotNil(streams.empty)
        await api.answer("/helix/streams", [
            Self.list((1...12).map { Self.live($0, "Channel \($0)") }, next: "one"),
            // The twelfth again, and then no further page.
            Self.list([Self.live(12, "Channel 12"), Self.live(13, "Channel 13")]),
        ])
        streams.select(tab: StreamManagement.browseTab)
        await settle()
        XCTAssertEqual(streams.entries.count, 12)
        streams.appeared(streams.shown)
        streams.appeared(streams.entries[0])
        await settle()
        XCTAssertNil(streams.end)
        var pages = await api.queries("/helix/streams")
        XCTAssertEqual(pages.count, 1)

        streams.appeared(streams.entries[11])
        XCTAssertTrue(streams.readingPage)
        await settle()
        XCTAssertEqual(streams.entries.count, 13)
        XCTAssertEqual(streams.end?.failed, false)
        pages = await api.queries("/helix/streams")
        XCTAssertEqual(pages.map { $0.first { $0.name == "after" }?.value }, [nil, "one"])
    }

    func testAFailedPageShowsAtTheEndAndIsRepeated() async {
        await open()
        await api.answer("/helix/streams", [
            Self.list([Self.live(1, "One")], next: "one"),
            .answer(400, "{}"),
            // Reading the list again from its beginning.
            Self.list([Self.live(1, "One")], next: "two"),
            Self.list([Self.live(2, "Two")]),
        ])
        streams.select(tab: StreamManagement.browseTab)
        await settle()
        streams.appeared(streams.entries[0])
        await settle()
        XCTAssertEqual(titles(), ["One"])
        XCTAssertEqual(streams.end?.failed, true)
        XCTAssertNil(streams.notice)
        guard streams.end?.retry == true else { return XCTFail("Retry is not offered") }
        XCTAssertTrue(streams.canRetryPage)
        streams.retryPage()
        await eventually { page.streams?.entries.count == 2 }
        await settle()
        XCTAssertEqual(titles(), ["One", "Two"])
        XCTAssertEqual(streams.end?.failed, false)
    }

    // MARK: Search

    func testSearching() async {
        await follow()
        await open()
        await api.answer("/helix/search/channels", [Self.list([Self.found(5, "Sumo", live: false), Self.found(6, "Sumo two", live: true)])])
        XCTAssertFalse(streams.canSearch("  "))
        let before = streams.shown.id
        streams.search(" sumo ")
        await settle()
        XCTAssertNil(streams.selectedTab)
        XCTAssertNotEqual(streams.shown.id, before)
        XCTAssertEqual(streams.heading, "Search results")
        // As on Android, the results are no step: Back leaves the page.
        XCTAssertEqual(streams.steps, 0)
        XCTAssertEqual(titles(), ["Sumo", "Sumo two"])
        let asked = await api.queries("/helix/search/channels").map { $0.first { $0.name == "query" }?.value }
        XCTAssertEqual(asked, ["sumo"])
        streams.add(streams.entries[0])
        await settle()
        XCTAssertEqual(streams.rows?.map(\.title), ["Sumo"])

        // The tab shows its list again, without reading it.
        streams.select(tab: following)
        await settle()
        XCTAssertEqual(titles(), ["Gamma", "Alpha", "Beta"])
        XCTAssertNil(streams.heading)
    }

    func testARateLimitSaysWhenToTryAgain() async throws {
        await open()
        await api.answer("/helix/search/channels", [.answer(429, "", rateReset: "1800000060"), Self.list([Self.found(5, "Sumo", live: true)])])
        streams.search("sumo")
        await settle()
        let notice = try XCTUnwrap(streams.notice)
        XCTAssertNotEqual(notice, catalogFailureText(notice: catalogFailureNotice(failure: .rateLimited, retryAtEpochMs: nil)).render())
        XCTAssertNotNil(streams.retryLabel)
        XCTAssertFalse(streams.canRetry)
        clock.advance(120_000)
        await eventually { page.streams?.canRetry == true }
        streams.retry()
        await settle()
        XCTAssertEqual(titles(), ["Sumo"])
    }

    // MARK: Continue watching

    private func proofs() async -> Int { await api.sent.filter { $0.authorization?.hasSuffix(twitchContinueWatchingPolicy().sentinelToken) == true }.count }
    private func shelves() async -> Int { await api.queries("/gql").count }

    func testContinueWatchingIsProvenBeforeItIsOffered() async {
        await api.answer("/gql", [Self.watched(21)])
        await open()
        var count = await proofs()
        XCTAssertEqual(count, 1)
        XCTAssertEqual(streams.tabs.last?.available, true)

        // Following was read since, so the proof's own answer is not shown.
        streams.select(tab: continues)
        await settle()
        XCTAssertEqual(titles(), ["Video 21"])
        XCTAssertNil(streams.notice)
        count = await proofs()
        XCTAssertEqual(count, 1)
        streams.add(streams.entries[0])
        await settle()
        XCTAssertEqual(streams.rows?.map(\.title), ["Video 21"])

        // An old proof is made again, and its answer is the list.
        clock.advance(twitchContinueWatchingPolicy().deadlineMs)
        let before = await shelves()
        streams.select(tab: continues)
        await settle()
        XCTAssertEqual(titles(), ["Video 21"])
        count = await proofs()
        XCTAssertEqual(count, 2)
        let after = await shelves()
        XCTAssertEqual(after, before + 2)
    }

    func testContinueWatchingIsNotOfferedWithoutItsProof() async {
        let refused: [[String: [FakeTwitch.Step]]] = [
            // The made-up token was accepted, or the account's was not.
            [FakeTwitch.sentinel: [.answer(200, FakeTwitch.unwatched)]],
            ["/gql": [.answer(401, "{}")]],
            ["/gql": [.answer(200, FakeTwitch.unwatched, contentType: "text/html")]],
            ["/gql": [.answer(200, FakeTwitch.unwatched.replacingOccurrences(of: "9000", with: "9001"))]],
            ["/gql": [.unanswered]],
        ]
        await open()
        for answers in refused {
            for (path, steps) in FakeTwitch.lists.merging(answers, uniquingKeysWith: { $1 }) { await api.answer(path, steps) }
            await page.read()
            await settle()
            XCTAssertEqual(streams.tabs.map(\.available), [true, true, false, false])
            // The account itself is as before.
            XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
            XCTAssertNil(streams.notice)
        }
    }

    func testContinueWatchingsFailures() async {
        await open()
        await api.answer("/gql", [.unanswered])
        streams.select(tab: continues)
        await settle()
        XCTAssertEqual(streams.notice, StreamManagement.text(FindStreamsFailure(failure: .temporary, retryAtMs: nil)))
        await api.answer("/gql", [.answer(403, "{}")])
        streams.retry()
        await settle()
        XCTAssertEqual(streams.notice, StreamManagement.text(FindStreamsFailure(failure: .notVerified, retryAtMs: nil)))
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
    }

    // MARK: Access

    func testNothingIsReadWithoutAnAccount() async {
        await page.enter()
        await settle()
        XCTAssertEqual(streams.tabs.map(\.available), [false, false, false, false])
        XCTAssertEqual(streams.notice, StreamManagement.text(FindStreamsFailure(failure: .accessRequired, retryAtMs: nil)))
        XCTAssertTrue(streams.findHelp.contains("Following: "))
        XCTAssertEqual(streams.entries, [])
        XCTAssertNil(streams.empty)
        let sent = await api.sent.count
        XCTAssertEqual(sent, 0)
    }

    func testHistoryIsNeverAskedFor() async {
        await open()
        let before = await api.sent.count
        streams.select(tab: "history")
        await settle()
        XCTAssertEqual(streams.notice, StreamManagement.text(FindStreamsFailure(failure: .notVerified, retryAtMs: nil)))
        let after = await api.sent.count
        XCTAssertEqual(after, before)
    }

    func testTheAccountsTokenIsNotShown() {
        let holder = TwitchHolder(userId: "9000", generation: "1", token: TwitchToken(canaryToken))
        var shown = "\(holder) \(String(reflecting: holder))"
        dump(holder, to: &shown)
        XCTAssertFalse(shown.contains(canaryToken))
    }
}

extension StreamManagement {
    fileprivate var heading: String? { heading(shown) }
    fileprivate var empty: String? { empty(shown) }
    fileprivate var entries: [Listed] { entries(shown) }
    fileprivate var end: End? { end(shown) }
}
