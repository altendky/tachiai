import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's provider page, with answers made up here. No request reaches ABEMA.
@MainActor
final class AbemaListingsTests: XCTestCase {
    private let clock = FakeClock()
    private let abema = FakeAbema()
    private let bridge = FakeRouteBridge()
    private let instance = providerRegistryUncommittedDefault().instances[0]
    private var records: RecordStore!
    private var directory: URL!
    private var page: ProviderPage!

    private var streams: StreamManagement { page.streams! }

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: FakeKeys())
        await abema.set(channels: [("abema-news", "ABEMA NEWS"), ("sumo", "Sumo")])
        open()
    }

    private func open() {
        page = ProviderPages(
            accounts: TwitchAccounts(records: records, exchange: FakeAccountServer(), clock: clock.clock), records: records,
            routes: .test(records, bridge), api: { _ in FakeTwitch([]) }, abema: abema.parts, clock: clock.clock
        ).page(instance.id, .abema)
    }

    override func tearDown() async throws {
        page.closed()
        try? FileManager.default.removeItem(at: directory)
    }

    private func settle(file: StaticString = #filePath, line: UInt = #line) async {
        await eventually(
            { page.streams.map {
                $0.actions && !$0.readingPage && ($0.session.capabilities != nil || $0.shown.failure != nil)
            } ?? false }, file: file, line: line)
    }

    private func titles() -> [String] { streams.entries(streams.shown).map { streams.result($0).title } }

    private func browse(_ title: String) async {
        streams.browse(streams.entries(streams.shown).first { $0.entry.title == title }!)
        await settle()
    }

    private static let series = #"{"id":"S","seasons":[{"id":"S_s1","name":"First","episodeGroups":["#
        + #"{"id":"S_eg1","name":"Main"},{"id":"S_eg2","name":"Highlights"}]}]}"#
    private static func contents(_ ids: ClosedRange<Int>) -> String {
        let rows = ids.map { #"{"type":1,"id":"E\#($0)","episode":{"title":"Day \#($0)"},"info":{"duration":3600}}"# }
        return #"{"episodeGroupContents":[\#(rows.joined(separator: ","))]}"#
    }
    private static func contents(_ group: String, offset: Int32 = 0) -> AbemaRequest {
        .seriesContents(groupId: group, seasonId: "S_s1", newest: true, offset: offset, viewingTypes: [1, 3])
    }
    private static func search(_ rows: String, total: Int, group: String = "package") -> String {
        #"{"modules":[\#(module(rows, total: total, group: group))]}"#
    }
    private static func module(_ rows: String, total: Int, group: String) -> String {
        #"{"id":"\#(group)","moduleType":"MODULE_TYPE_CONTENT","displayName":"Group","#
            + #""items":{"content":{"results":[\#(rows)]}},"totalItemCount":\#(total)}"#
    }
    private static let found = #"{"contentId":"S","contentType":3,"contentData":{"videoSeries":{"title":"Grand Sumo"}}}"#

    /// Finds a series and opens it.
    private func openSeries() async {
        await abema.set(.search(query: "sumo", moduleId: nil, offset: 0), Self.search(Self.found, total: 1))
        await abema.set(.seriesStructure(seriesId: "S"), Self.series)
        for group in ["S_eg1", "S_eg2"] {
            await abema.set(.seriesSections(groupId: group, seasonId: "S_s1"), #"{"sections":[{"viewingTypes":[1,3]}]}"#)
        }
        await abema.set(Self.contents("S_eg1"), Self.contents(1...20))
        await abema.set(Self.contents("S_eg1", offset: 20), Self.contents(20...22))
        await abema.set(Self.contents("S_eg2"), Self.contents(31...32))
        await page.enter()
        await settle()
        streams.search("sumo")
        await settle()
        await browse("Grand Sumo")
    }

    // MARK: The page

    func testThePageHasNoAccountAndListsTheChannels() async {
        await page.enter()
        await settle()
        XCTAssertNil(page.account)
        XCTAssertFalse(page.holds)
        XCTAssertEqual(titles(), ["ABEMA NEWS", "Sumo"])
        XCTAssertEqual(streams.tabs.map(\.title).first, abemaCatalogLabels().browseTitle)
        XCTAssertEqual(streams.tabs.map(\.available), [true, true, false, false])
        XCTAssertTrue(streams.help.hasSuffix(settingsText(line: .abemaCatalogHelp).render()))
        XCTAssertEqual(streams.result(streams.entries(streams.shown)[0]).action, abemaCatalogLabels().children[0].label)
        let requests = await abema.publicRequests
        XCTAssertEqual(requests.map(\.url), [abemaRequestUrl(request: .channels)!])
        let opened = await abema.opened
        XCTAssertTrue(opened.isEmpty, "the channel list needs no guest")
    }

    func testChannelsComeTwentyAtATime() async {
        await abema.set(channels: (1...23).map { ("c\($0)", "Channel \($0)") })
        await page.enter()
        await settle()
        XCTAssertEqual(titles().count, 20)
        streams.appeared(streams.entries(streams.shown)[19])
        await settle()
        XCTAssertEqual(titles().last, "Channel 23")
        let requests = await abema.publicRequests
        XCTAssertEqual(requests.count, 1)
    }

    private func readChannels(_ answer: AbemaPublicAnswer) async -> CatalogRefusal? {
        await abema.set(channels: answer)
        let channels = AbemaChannels(
            instance: instance.id, routes: .test(records, bridge), connection: abema, wallMs: clock.clock.wallMs)
        do {
            _ = try await channels.read()
            return nil
        } catch { return error }
    }

    func testARefusedChannelListSaysWhenToTryAgain() async {
        let refused = await readChannels(AbemaPublicAnswer(status: 429, retryAfter: "120"))
        XCTAssertEqual(refused, CatalogRefusal(failure: .rateLimited, retryAtMs: clock.clock.wallMs() + 120_000))
    }

    func testWhatIsNotTheChannelListIsATemporaryFailure() async {
        let refused = await readChannels(AbemaPublicAnswer(status: 200, contentType: "text/html", body: Data("{}".utf8)))
        XCTAssertEqual(refused, CatalogRefusal(failure: .temporary))
    }

    // MARK: The guest's page

    func testTheScheduleIsReadThroughOnePageOfItsOwn() async {
        await abema.set(
            .timetable,
            #"{"slots":[{"id":"s1","channelId":"sumo","title":"Day 1","startAt":1765152000,"endAt":1765159200}],"#
                + #""channels":[{"id":"sumo","name":"Sumo"}],"availableDates":["20261208"]}"#)
        await page.enter()
        await settle()
        streams.select(tab: "schedule")
        await settle()
        XCTAssertEqual(titles(), ["Day 1"])
        let key = streams.entries(streams.shown)[0].entry.key
        XCTAssertEqual(key, CatalogResourceKey(provider: "abema", kind: "slot", identity: "sumo/s1", intent: "BROADCAST"))
        // The row shows when the broadcast airs (#1754).
        let times = CatalogBroadcastTimes(startEpochMs: 1_765_152_000_000, endEpochMs: 1_765_159_200_000)
        XCTAssertEqual(streams.entries(streams.shown)[0].entry.broadcastTimes, times)
        let details = catalogEntryDetailsText(
            details: CatalogEntryDetails(
                intent: .broadcast, action: nil, availability: .unknown, scheduledStartEpochMs: nil, durationSeconds: 7200,
                broadcastTimes: times, nowEpochMs: streams.nowWallMs())
        ).render()
        XCTAssertEqual(streams.result(streams.entries(streams.shown)[0]).details, details)
        let (opened, ended) = (await abema.opened, await abema.ended)
        XCTAssertEqual(opened.count, 1)
        XCTAssertEqual(ended, 1)
        let contents = opened[0]
        XCTAssertEqual(contents.address, abemaMetadataRuntime().pageUrl)
        XCTAssertEqual(contents.scripts.count, 5)
        XCTAssertEqual(Array(contents.scripts[1...4]), ["support", "utilities", "application", "legacy"])
        XCTAssertEqual(contents.scripts[0], "control \(abemaRequestLimits().requestMs) \(dashManifestLimits().bytes)")
        let nonce = contents.name.dropFirst("__tachiaiGuest_".count)
        XCTAssertEqual(contents.start, "start('\(nonce)', 'FETCH_SCHEDULE')")
        XCTAssertEqual(nonce.count, 32)
        XCTAssertTrue(contents.policy.contains(abemaRequestUrl(request: .timetable)!))
        XCTAssertTrue(contents.policy.contains("script-src 'none'"), "the page loads no script")
        XCTAssertFalse("\(contents)".contains(nonce))
    }

    /// A channel's programs show their times against the device's clock
    /// (#1754): the one on air now is marked, and today's show no weekday.
    /// ABEMA's timetable starts seven Tokyo days back, so the same hour a
    /// week ago is listed too, unmarked and with its weekday and date.
    func testAChannelsProgramsShowTheirTimesAgainstTheClock() async {
        // ABEMA's times are epoch seconds; the fake clock's wall time is
        // 1,800,000,000,000 ms.
        let now: Int64 = 1_800_000_000
        let week = now - 7 * 86_400
        await abema.set(
            .timetable,
            #"{"slots":[{"id":"s0","channelId":"sumo","title":"A week ago","startAt":\#(week - 1800),"endAt":\#(week + 1800)},"#
                + #"{"id":"s1","channelId":"sumo","title":"On now","startAt":\#(now - 1800),"endAt":\#(now + 1800)},"#
                + #"{"id":"s2","channelId":"sumo","title":"Next","startAt":\#(now + 1800),"endAt":\#(now + 3600)}],"#
                + #""channels":[{"id":"sumo"}],"availableDates":[]}"#)
        await page.enter()
        await settle()
        await browse("Sumo")
        let rows = streams.entries(streams.shown).map { streams.result($0).details }
        func expected(_ start: Int64, _ end: Int64) -> String {
            catalogEntryDetailsText(
                details: CatalogEntryDetails(
                    intent: .broadcast, action: nil, availability: .unknown, scheduledStartEpochMs: nil,
                    durationSeconds: end - start,
                    broadcastTimes: CatalogBroadcastTimes(startEpochMs: start * 1000, endEpochMs: end * 1000),
                    nowEpochMs: now * 1000)
            ).render()
        }
        XCTAssertEqual(
            rows, [expected(week - 1800, week + 1800), expected(now - 1800, now + 1800), expected(now + 1800, now + 3600)])
        let formats = LocalTextFormats()
        XCTAssertFalse(rows[0].contains("Scheduled now"), rows[0])
        let weekStart = (week - 1800) * 1000
        XCTAssertTrue(
            rows[0].contains(" · \(formats.weekday(weekStart)) \(formats.date(weekStart)) \(formats.time(weekStart))–"), rows[0])
        XCTAssertTrue(rows[1].contains(" · Scheduled now · "), rows[1])
        XCTAssertFalse(rows[2].contains("Scheduled now"), rows[2])
        XCTAssertTrue(rows[2].contains(" · \(formats.time((now + 1800) * 1000))–"), rows[2])
    }

    func testAChannelsProgramsAreItsOwn() async {
        await abema.set(
            .timetable,
            #"{"slots":[{"id":"s1","channelId":"sumo","title":"Day 1"},{"id":"n1","channelId":"abema-news","title":"News"}],"#
                + #""channels":[{"id":"sumo"},{"id":"abema-news"}],"availableDates":[]}"#)
        await page.enter()
        await settle()
        await browse("Sumo")
        XCTAssertEqual(titles(), ["Day 1"])
        XCTAssertEqual(streams.steps, 1)
        streams.back()
        XCTAssertEqual(titles(), ["ABEMA NEWS", "Sumo"])
    }

    func testASearchGoesThroughItsGroups() async {
        let rows = (1...8).map {
            #"{"contentId":"E\#($0)","contentType":1,"contentData":{"videoEpisode":{"title":"Found \#($0)"}}}"#
        }
        let more = (9...10).map {
            #"{"contentId":"E\#($0)","contentType":1,"contentData":{"videoEpisode":{"title":"Found \#($0)"}}}"#
        }
        await abema.set(
            .search(query: "sumo", moduleId: nil, offset: 0),
            Self.search(rows.joined(separator: ","), total: 10, group: "episode"))
        await abema.set(
            .search(query: "sumo", moduleId: "episode", offset: 0),
            #"{"module":\#(Self.module((rows + more).joined(separator: ","), total: 10, group: "episode"))}"#)
        await page.enter()
        await settle()
        streams.search("sumo")
        await settle()
        XCTAssertEqual(titles().count, 8)
        streams.appeared(streams.entries(streams.shown)[7])
        await settle()
        XCTAssertEqual(titles(), (1...10).map { "Found \($0)" })
        let opened = await abema.opened
        XCTAssertEqual(opened.count, 2, "each page has a guest of its own")
    }

    func testASeriesHasGroupsAndGoesOn() async {
        await openSeries()
        XCTAssertEqual(streams.groups(streams.shown).map(\.title), ["Main", "Highlights"])
        XCTAssertEqual(streams.shown.group, "S_eg1")
        XCTAssertEqual(titles().count, 20)
        streams.appeared(streams.entries(streams.shown)[19])
        await settle()
        // One came again, as when a new one is added meanwhile.
        XCTAssertEqual(titles(), (1...22).map { "Day \($0)" })
        let asked = await abema.asked
        XCTAssertEqual(asked.last, abemaRequestUrl(request: Self.contents("S_eg1", offset: 20)))

        streams.select(group: "S_eg2")
        await settle()
        XCTAssertEqual(titles(), ["Day 31", "Day 32"])
        XCTAssertEqual(streams.shown.group, "S_eg2")
        XCTAssertEqual(streams.steps, 1)
    }

    func testARefusedRequestIsNamedByItsStatus() async {
        for (status, failure) in [("HTTP_404", CatalogPageFailure.notFound), ("HTTP_5XX", .temporary), ("HTTP_429", .rateLimited)] {
            await abema.set(.timetable, refused: status)
            page.closed()
            open()
            await page.enter()
            await settle()
            streams.select(tab: "schedule")
            await settle()
            XCTAssertEqual(streams.shown.failure?.failure, failure, status)
        }
        let (opened, ended) = (await abema.opened, await abema.ended)
        XCTAssertEqual(opened.count, ended)
    }

    func testAnAnswerThatNeverComesEndsWithItsPage() async {
        await abema.hold(.timetable)
        await page.enter()
        await settle()
        streams.select(tab: "schedule")
        await settle()
        XCTAssertEqual(streams.shown.failure?.failure, .temporary)
        XCTAssertGreaterThanOrEqual(clock.nowMs, Int64(abemaRequestLimits().metadataRunMs) - 100)
        let ended = await abema.ended
        XCTAssertEqual(ended, 1)
    }

    func testAPageTheSystemEndedFailsAtOnce() async {
        await abema.crash()
        await page.enter()
        await settle()
        let began = clock.nowMs
        streams.select(tab: "schedule")
        await settle()
        XCTAssertEqual(streams.shown.failure?.failure, .temporary)
        XCTAssertEqual(clock.nowMs, began)
    }

    // MARK: Routes

    private func choose(_ route: String, then others: [RouteRef] = []) async throws {
        var registry = try await records.providers()
        let index = registry.instances.firstIndex { $0.id == instance.id }!
        registry.instances[index].routes = [.saved(route: route, nameSnapshot: "Home")] + others
        try await records.write(providerRegistryToJson(registry: registry), to: .providerRegistry)
    }

    /// Reads a list of each kind, and what a configured stream needs.
    private func readEverything() async {
        await page.enter()
        await settle()
        streams.select(tab: "schedule")
        await settle()
        streams.search("sumo")
        await settle()
        await add("https://abema.tv/channels/sumo/slots/S1")
        guard let added = streams.rows?.first else { return }
        streams.refresh(added.id)
        await settle()
    }

    func testEveryRequestTakesTheProvidersRoute() async throws {
        try await choose(saveRoute())
        await readEverything()
        let paths = await abema.paths
        XCTAssertGreaterThanOrEqual(paths.count, 9)
        XCTAssertTrue(paths.allSatisfy { $0.route != nil })
    }

    /// Nothing goes out without the route the user chose.
    func testWithoutItsRouteNothingIsAskedOfAbema() async throws {
        try await choose("11111111-1111-4111-8111-111111111111")
        await readEverything()
        XCTAssertNotNil(streams.shown.failure)
        let paths = await abema.paths
        XCTAssertEqual(paths.count, 0)
    }

    private func saveRoute() async throws -> String {
        let saved = try await SavedRoutes(records: records).add("Home", SavedRoutes.admit(Data(TestRoute.socks5.utf8)))
        return try XCTUnwrap(saved.last?.id)
    }

    /// As Android's page does: the channels show which route works, and are
    /// the first list.
    func testThePageUsesTheFirstRouteThatReachesAbema() async throws {
        try await choose(saveRoute(), then: [.system])
        await page.enter()
        await settle()
        XCTAssertEqual(page.connectionStatus, "Using Home")
        XCTAssertEqual(titles(), ["ABEMA NEWS", "Sumo"])
        var asked = await abema.publicRequests.count
        XCTAssertEqual(asked, 1)
        page.closed()

        await abema.fail(.saved)
        open()
        await page.enter()
        await settle()
        XCTAssertEqual(page.connectionStatus, "Using System network")
        XCTAssertEqual(titles(), ["ABEMA NEWS", "Sumo"])
        asked = await abema.publicRequests.count
        XCTAssertEqual(asked, 3)
        await abema.set(.timetable, #"{}"#)
        streams.select(tab: "schedule")
        await settle()
        let last = await abema.paths.last
        XCTAssertNil(last?.route)
    }

    func testNothingMoreIsAskedWhenNoRouteReachesAbema() async throws {
        try await choose(saveRoute(), then: [.system])
        await abema.fail(.all)
        await page.enter()
        await settle()
        XCTAssertEqual(page.connectionStatus, "All configured routes failed")
        XCTAssertEqual(streams.shown.failure?.failure, .notVerified)
        streams.select(tab: "schedule")
        await settle()
        let paths = await abema.paths
        XCTAssertEqual(paths.map { $0.route != nil }, [true, false])
    }

    func testRetryLooksForARouteAgain() async throws {
        try await choose(saveRoute(), then: [.system])
        await abema.fail(.all)
        await page.enter()
        await settle()
        let notice = streams.notice
        XCTAssertEqual(streams.retryLabel, settingsText(line: .retryCatalog).render())
        XCTAssertTrue(streams.canRetry)
        // Both look in the same search.
        streams.retry()
        streams.retry()
        XCTAssertTrue(streams.loading)
        XCTAssertNil(streams.notice)
        await settle()
        XCTAssertEqual(streams.notice, notice)
        XCTAssertEqual(page.connectionStatus, "All configured routes failed")
        var paths = await abema.paths
        XCTAssertEqual(paths.map { $0.route != nil }, [true, false, true, false])

        await abema.fail(.saved)
        let before = streams
        streams.retry()
        await settle()
        XCTAssertTrue(streams === before)
        XCTAssertEqual(page.connectionStatus, "Using System network")
        XCTAssertEqual(titles(), ["ABEMA NEWS", "Sumo"])
        XCTAssertNil(streams.retryLabel)
        paths = await abema.paths
        XCTAssertEqual(paths.count, 6)
        await abema.set(.timetable, #"{}"#)
        streams.select(tab: "schedule")
        await settle()
        let last = await abema.paths.last
        XCTAssertNil(last?.route)
    }

    func testAnotherListOrClosingThePageStopsTheSearchForARoute() async throws {
        await abema.fail(.all)
        await page.enter()
        await settle()
        let status = page.connectionStatus
        await abema.fail(nil)
        await abema.hold(channels: true)
        streams.retry()
        await eventually { await self.abema.publicRequests.count == 2 }
        XCTAssertFalse(page.accountRead)
        streams.select(tab: "schedule")
        await settle()
        await eventually { self.page.accountRead }
        XCTAssertEqual(page.connectionStatus, status)
        XCTAssertEqual(streams.shown.failure?.failure, .notVerified)

        streams.retry()
        await eventually { await self.abema.publicRequests.count == 3 }
        page.closed()
        await abema.hold(channels: false)
        for _ in 0..<20 { await Task.yield() }
        XCTAssertNil(page.streams)
        let asked = await abema.publicRequests.count
        XCTAssertEqual(asked, 3)

        open()
        await abema.fail(.all)
        await page.enter()
        await settle()
        await abema.fail(nil)
        streams.retry()
        await settle()
        XCTAssertEqual(titles(), ["ABEMA NEWS", "Sumo"])
    }

    func testClosingThePageEndsTheGuest() async {
        await abema.hold(.timetable)
        await page.enter()
        await settle()
        streams.select(tab: "schedule")
        await eventually { await self.abema.asked.count == 1 }
        page.closed()
        await eventually { await self.abema.ended == 1 }
    }

    // MARK: Links and configured streams

    private func add(_ link: String) async {
        streams.openLink()
        streams.submit(link)
        await eventually { streams.link?.title != nil || streams.link?.error != nil }
        guard streams.link?.title != nil else { return }
        streams.submit(link)
        await eventually { streams.link == nil }
    }

    func testAddLinkTakesEveryAbemaLink() async {
        await page.enter()
        await settle()
        let before = await abema.publicRequests.count
        await add("https://abema.tv/video/episode/394-72_s10_p8529")
        await add("https://abema.tv/video/title/189-85")
        let opened = await abema.opened
        XCTAssertTrue(opened.isEmpty)
        // Its replay's length is read once it is added.
        await add("https://abema.tv/channels/sumo/slots/S1")
        let after = await abema.publicRequests.count
        XCTAssertEqual(before, after, "these need no request")
        await add("https://abema.tv/channels/sumo")
        XCTAssertEqual(streams.rows?.last?.title, "Sumo")
        XCTAssertEqual(streams.rows?.map { $0.browse != nil }, [false, true, false, true])
        streams.openLink()
        streams.submit("https://example.com/1")
        await eventually { streams.link?.error != nil }
    }

    func testRefreshReadsTheTitleOfEachKind() async {
        await page.enter()
        await settle()
        await add("https://abema.tv/video/episode/E1")
        await add("https://abema.tv/channels/sumo/slots/S1")
        await add("https://abema.tv/channels/sumo")
        await abema.set(.program(episodeId: "E1"), #"{"id":"E1","episode":{"title":"Day one"}}"#)
        await abema.set(.slot(slotId: "S1"), #"{"slot":{"id":"S1","channelId":"sumo","title":"Day two"}}"#)
        await abema.set(channels: [("sumo", "Sumo now")])
        for row in streams.rows! {
            streams.refresh(row.id)
            await settle()
        }
        XCTAssertEqual(streams.rows?.map(\.title), ["Day one", "Day two", "Sumo now"])
        await abema.set(.program(episodeId: "E1"), refused: "HTTP_404")
        streams.refresh(streams.rows![0].id)
        await settle()
        XCTAssertEqual(streams.notice, catalogFailureText(notice: catalogFailureNotice(failure: .notFound, retryAtEpochMs: nil)).render())
    }

    /// A refresh saves the length it read, and keeps one it did not read
    /// (#1990).
    func testRefreshReadsTheLengthAndKeepsWhatItDidNotRead() async {
        await page.enter()
        await settle()
        await add("https://abema.tv/video/episode/E1")
        await add("https://abema.tv/channels/sumo/slots/S1")
        let before = streams.rows!.map(\.details)
        await abema.set(.program(episodeId: "E1"), #"{"id":"E1","episode":{"title":"Day one"},"info":{"duration":5400}}"#)
        await abema.set(
            .slot(slotId: "S1"),
            #"{"slot":{"id":"S1","channelId":"sumo","title":"Day two","startAt":1700000000,"endAt":1700007200}}"#)
        for row in streams.rows! {
            streams.refresh(row.id)
            await settle()
        }
        let read = streams.rows!.map(\.details)
        XCTAssertNotEqual(read[0], before[0])
        XCTAssertNotEqual(read[1], before[1])
        await abema.set(.program(episodeId: "E1"), #"{"id":"E1","episode":{"title":"Day one"}}"#)
        await abema.set(.slot(slotId: "S1"), #"{"slot":{"id":"S1","channelId":"sumo","title":"Day two"}}"#)
        for row in streams.rows! {
            streams.refresh(row.id)
            await settle()
        }
        XCTAssertEqual(streams.rows!.map(\.details), read)
    }

    // MARK: Replay lengths

    private func replayable(_ slot: String) -> String {
        let ended = clock.clock.wallMs() / 1000 - 10_000
        return #"{"slot":{"id":"\#(slot)","channelId":"sumo","title":"Day","startAt":\#(ended - 3600),"endAt":\#(ended),"#
            + #""flags":{"timeshift":true},"playback":{"dash":"https://vod-abematv.akamaized.net/slot/\#(slot)/playlist.mpd"}}}"#
    }

    func testAConfiguredBroadcastLearnsItsReplaysLength() async {
        await page.enter()
        await settle()
        await add("https://abema.tv/channels/sumo/slots/S1")
        // Adding it starts a read, which ends without an answer.
        await eventually { await self.abema.ended == 1 }
        await abema.set(.mediaToken(language: "en-US", timeZone: "Asia/Tokyo"), #"{"token":"\#(canaryToken)"}"#)
        await abema.set(.slot(slotId: "S1"), replayable("S1"))
        await abema.answer(
            FakeAbema.manifest("S1", canaryToken),
            .body(#"<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1H58M3S"><Period/></MPD>"#))
        page.closed()
        open()
        await page.enter()
        let length = catalogEntryDetailsText(
            details: CatalogEntryDetails(
                intent: .broadcast, action: nil, availability: .unknown, scheduledStartEpochMs: nil, durationSeconds: 7083,
                broadcastTimes: nil, nowEpochMs: 0)).render()
        await eventually { page.streams?.rows?.first?.details == length }
        let selected = await abema.selected
        XCTAssertEqual(selected, [#"{"dash":"https://vod-abematv.akamaized.net/slot/S1/playlist.mpd"}"#])
        // It is saved with the stream, so nothing asks again.
        let store = ConfiguredStreamStore(instance, records: records)
        await eventually { (try? await store.read().streams.first?.replayLengthSeconds) == 7083 }
        let asked = await abema.asked.count
        page.closed()
        open()
        await page.enter()
        await settle()
        XCTAssertEqual(page.streams?.rows?.first?.details, length)
        let after = await abema.asked.count
        XCTAssertEqual(asked, after)
    }
}
