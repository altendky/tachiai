import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's provider page, with answers made up here. No request reaches ABEMA.
@MainActor
final class AbemaListingsTests: XCTestCase {
    private let clock = FakeClock()
    private let abema = FakeAbema()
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
            api: { _ in FakeTwitch([]) }, abema: abema.parts, clock: clock.clock
        ).page(instance.id, .abema)
    }

    override func tearDown() async throws {
        page.closed()
        try? FileManager.default.removeItem(at: directory)
    }

    private func settle(file: StaticString = #filePath, line: UInt = #line) async {
        await eventually(
            { page.streams.map { $0.actions && !$0.readingPage && $0.session.capabilities != nil } ?? false }, file: file, line: line)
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

    func testARefusedChannelListSaysWhenToTryAgain() async {
        await abema.set(channels: AbemaPublicAnswer(status: 429, retryAfter: "120"))
        await page.enter()
        await settle()
        XCTAssertEqual(streams.shown.failure?.failure, .rateLimited)
        XCTAssertEqual(streams.shown.failure?.retryAtMs, clock.clock.wallMs() + 120_000)
        XCTAssertFalse(streams.canRetry)
    }

    func testWhatIsNotTheChannelListIsATemporaryFailure() async {
        await abema.set(channels: AbemaPublicAnswer(status: 200, contentType: "text/html", body: Data("{}".utf8)))
        await page.enter()
        await settle()
        XCTAssertEqual(streams.shown.failure?.failure, .temporary)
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

    private func chooseRoute() async throws {
        var registry = try await records.providers()
        let index = registry.instances.firstIndex { $0.id == instance.id }!
        registry.instances[index].routes = [
            .saved(route: "11111111-1111-4111-8111-111111111111", nameSnapshot: "Home"), .system,
        ]
        try await records.write(providerRegistryToJson(registry: registry), to: .providerRegistry)
    }

    /// Nothing goes out without the route the user chose.
    func testWithASavedRouteNothingIsAskedOfAbema() async throws {
        try await chooseRoute()
        await page.enter()
        await settle()
        XCTAssertEqual(streams.shown.failure?.failure, .unsupported)
        streams.select(tab: "schedule")
        await settle()
        XCTAssertEqual(streams.shown.failure?.failure, .unsupported)
        streams.search("sumo")
        await settle()
        await add("https://abema.tv/channels/sumo/slots/S1")
        streams.refresh(streams.rows![0].id)
        await settle()
        let (publicRequests, opened) = (await abema.publicRequests, await abema.opened)
        XCTAssertEqual(publicRequests, [])
        XCTAssertEqual(opened.count, 0)
    }

    func testARouteChosenDuringAReadStopsItsRequests() async throws {
        await page.enter()
        await settle()
        let network = AbemaSystemNetwork(instance: instance.id, records: records, parts: abema.parts)
        let contents = AbemaPageContents(address: "", policy: "", scripts: [], start: "", name: "")
        let guest = try await network.open(contents)
        _ = try await guest.call(.guest)
        try await chooseRoute()
        do {
            _ = try await guest.call(.fetch(url: "", maximum: 1, timeoutMs: 1, item: false, bearer: true))
            XCTFail("the request was sent")
        } catch {}
        let (asked, ended) = (await abema.asked, await abema.ended)
        XCTAssertEqual(asked, [])
        XCTAssertEqual(ended, 1)
        do {
            _ = try await network.code()
            XCTFail("the code was read")
        } catch {}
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
                intent: .broadcast, action: nil, availability: .unknown, scheduledStartEpochMs: nil, durationSeconds: 7083)).render()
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
