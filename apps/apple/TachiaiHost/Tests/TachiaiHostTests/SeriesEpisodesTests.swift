import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Picking a configured series' episodes on the streams screen, with answers
/// made up here. No request reaches ABEMA.
@MainActor
final class SeriesEpisodesTests: XCTestCase {
    private let clock = FakeClock()
    private let abema = FakeAbema()
    private let instance = providerRegistryUncommittedDefault().instances[0]
    private var records: RecordStore!
    private var directory: URL!
    private var picker: PickerModel!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: FakeKeys())
        for (kind, identity, title) in [("series", "S", "Grand Sumo"), ("episode", "E1", "An episode")] {
            _ = try await ConfiguredStreamStore(instance, records: records).write(.add(entry: FindStreamsEntry(
                key: CatalogResourceKey(
                    provider: "abema", kind: kind, identity: identity, intent: kind == "series" ? "COLLECTION" : "VIDEO"),
                title: title, availability: .unknown, scheduledStartMs: nil, durationSeconds: nil, broadcastTimes: nil)))
        }
        await abema.set(.seriesStructure(seriesId: "S"), #"{"id":"S","seasons":[{"id":"S_s1","name":"First","episodeGroups":["#
            + #"{"id":"S_eg1","name":"Main"},{"id":"S_eg2","name":"Highlights"}]}]}"#)
        for group in ["S_eg1", "S_eg2"] {
            await abema.set(.seriesSections(groupId: group, seasonId: "S_s1"), #"{"sections":[{"viewingTypes":[1,3]}]}"#)
        }
        await abema.set(Self.contents("S_eg1"), Self.days(1...20))
        await abema.set(Self.contents("S_eg1", offset: 20), Self.days(20...22))
        await abema.set(Self.contents("S_eg2"), Self.days(31...50))
        await abema.set(Self.contents("S_eg2", offset: 20), Self.days(51...52))
        await launch()
    }

    override func tearDown() async throws {
        await picker.settled()
        try? FileManager.default.removeItem(at: directory)
    }

    private func launch() async {
        picker = ProviderPages(
            accounts: TwitchAccounts(records: records, exchange: FakeAccountServer(), clock: clock.clock), records: records,
            routes: .test(records), api: { _ in FakeTwitch([]) }, abema: abema.parts, clock: clock.clock
        ).picker
        await picker.refresh()
    }

    private static func contents(_ group: String, offset: Int32 = 0) -> AbemaRequest {
        .seriesContents(groupId: group, seasonId: "S_s1", newest: true, offset: offset, viewingTypes: [1, 3])
    }
    private static func days(_ ids: ClosedRange<Int>) -> String {
        rows(ids.map { #"{"type":1,"id":"E\#($0)","episode":{"title":"Day \#($0)"},"info":{"duration":3600}}"# })
    }
    private static func rows(_ rows: [String]) -> String { #"{"episodeGroupContents":[\#(rows.joined(separator: ","))]}"# }

    private var series: PickerState.Stream { picker.state.providers.flatMap(\.streams).first { $0.title == "Grand Sumo" }! }
    private var shown: PickerEpisodes { picker.episodes(of: series)! }
    private func row(_ title: String) -> PickerEpisodes.Row { shown.rows.first { $0.title == title }! }

    private func settle(file: StaticString = #filePath, line: UInt = #line) async {
        await eventually(
            { shown.action != .loading && shown.action != .loadingMore && (shown.footer != nil || !shown.rows.isEmpty) },
            file: file, line: line)
    }

    private func open() async {
        picker.openEpisodes(of: series)
        await settle()
    }

    func testOnlyASeriesListsEpisodes() async {
        XCTAssertTrue(series.episodes)
        XCTAssertEqual(series.lines, [pickerText(line: .chooseEpisode).render()])
        let episode = picker.state.providers.flatMap(\.streams).first { $0.title == "An episode" }!
        XCTAssertFalse(episode.episodes)
        XCTAssertNil(picker.episodes(of: episode))
        picker.assign(series, to: .a, checked: true)
        XCTAssertFalse(picker.state.watch)
    }

    func testItsEpisodesAreReadInTheirGroups() async {
        picker.openEpisodes(of: series)
        XCTAssertEqual(shown.title, "Grand Sumo")
        XCTAssertEqual(shown.subtitle, pickerText(line: .episodeSubtitle(provider: "ABEMA")).render())
        XCTAssertEqual(shown.footer, collectionEpisodesFooterText(footer: .loading).render())
        await settle()
        XCTAssertEqual(shown.groups.map(\.title), ["Main", "Highlights"])
        XCTAssertEqual(shown.group, "S_eg1")
        XCTAssertEqual(shown.rows.count, 20)
        XCTAssertEqual(shown.rows.first?.title, "Day 1")
        XCTAssertEqual(shown.rows.first?.duration, catalogDurationText(duration: catalogDuration(seconds: 3600)!).render())
        picker.more(of: series)
        await settle()
        // An episode read twice is listed once.
        XCTAssertEqual(shown.rows.map(\.title), (1...22).map { "Day \($0)" })
        XCTAssertNil(shown.footer)

        picker.select("S_eg2", of: series)
        XCTAssertEqual(shown.rows, [])
        XCTAssertEqual(shown.group, "S_eg2")
        await settle()
        // A chosen group goes on too.
        picker.more(of: series)
        await settle()
        XCTAssertEqual(shown.rows.map(\.title), (31...52).map { "Day \($0)" })

        // What was read stays, and is not read again.
        let asked = await abema.asked.count
        picker.closeEpisodes()
        await open()
        let after = await abema.asked.count
        XCTAssertEqual(after, asked)
    }

    func testAnotherGroupReplacesAReadUnderWay() async {
        await open()
        await abema.hold(Self.contents("S_eg2"))
        picker.select("S_eg2", of: series)
        picker.select("S_eg1", of: series)
        await settle()
        XCTAssertEqual(shown.group, "S_eg1")
        XCTAssertEqual(shown.rows.first?.title, "Day 1")
        picker.more(of: series)
        await settle()
        XCTAssertEqual(shown.rows.count, 22)
    }

    func testAFailureCanBeRetried() async {
        await abema.set(.seriesStructure(seriesId: "S"), refused: "HTTP_503")
        await open()
        XCTAssertEqual(shown.lines, [collectionEpisodesFailureText(failure: collectionEpisodesFailure(failure: .temporary)).render()])
        XCTAssertEqual(shown.footer, collectionEpisodesFooterText(footer: .retry).render())
        await abema.set(.seriesStructure(seriesId: "S"), #"{"id":"S","seasons":[{"id":"S_s1","name":"First","episodeGroups":["#
            + #"{"id":"S_eg1","name":"Main"}]}]}"#)
        picker.more(of: series)
        await settle()
        XCTAssertEqual(shown.lines, [])
        XCTAssertEqual(shown.rows.count, 20)
    }

    func testAnEpisodeIsChosenForAFeedAndKept() async throws {
        await open()
        XCTAssertEqual(row("Day 2").feeds.map(\.label), ["Assign Day 2 to feed A", "Assign Day 2 to feed B"])
        picker.assign(row("Day 2"), of: series, to: .a, checked: true)
        picker.assign(row("Day 3"), of: series, to: .b, checked: true)
        XCTAssertEqual(row("Day 2").feeds.map(\.selected), [true, false])
        XCTAssertEqual(series.lines, ["A: Day 2", "B: Day 3"])
        XCTAssertEqual(series.feeds.map(\.selected), [true, true])
        XCTAssertTrue(picker.state.watch)
        let a = try XCTUnwrap(picker.state.chosen?.a)
        XCTAssertEqual(a.title, "Day 2")
        XCTAssertEqual(a.feed.playback, .abemaEpisode)
        XCTAssertEqual(a.feed.resource.identity, "E2")
        await picker.settled()

        await launch()
        XCTAssertEqual(series.lines, ["A: Day 2", "B: Day 3"])
        await open()
        XCTAssertEqual(row("Day 3").feeds.map(\.selected), [false, true])
        picker.assign(row("Day 2"), of: series, to: .a, checked: false)
        XCTAssertEqual(series.lines, ["B: Day 3"])
        XCTAssertNil(picker.state.chosen?.a)
    }

    /// Each page goes through the provider-data store (#1995), and a saved
    /// episode takes its newer title, which the picker shows from its next
    /// read.
    func testAPageIsKeptInTheProviderDataStoreAndUpdatesASavedEpisode() async throws {
        await open()
        let streams = ConfiguredStreamStore(instance, records: records)
        await eventually {
            (try? await streams.read().shown.first { $0.entry.key.identity == "E1" }?.entry.title) == "Day 1"
        }
        let stored = try await records.read(.providerData)
        let data = providerDataLoad(json: stored.map { String(decoding: $0, as: UTF8.self) })
        let day20 = Resource(kind: "episode", identity: "E20", intent: .video)
        let title = providerDataLookup(store: data, instance: instance.id, resource: day20)?.title
        guard case .present("Day 20", _)? = title else { return XCTFail("\(String(describing: title))") }
        await picker.refresh()
        XCTAssertNotNil(picker.state.providers.flatMap(\.streams).first { $0.title == "Day 1" })
    }

    /// A listed broadcast gets its replay's real length, and says that it
    /// cannot be played here yet.
    func testABroadcastShowsItsRealLength() async throws {
        let ended = clock.clock.wallMs() / 1000 - 10_000
        let times = #""startAt":\#(ended - 7200),"endAt":\#(ended)"#
        await abema.set(Self.contents("S_eg1"), Self.rows([
            #"{"type":3,"id":"B1","episode":{"title":"Broadcast"},"slot":{"channelId":"sumo",\#(times)}}"#,
        ]))
        await abema.set(.mediaToken(language: "en-US", timeZone: "Asia/Tokyo"), #"{"token":"\#(canaryToken)"}"#)
        await abema.set(.slot(slotId: "B1"), #"{"slot":{"id":"B1","channelId":"sumo","title":"Day",\#(times),"#
            + #""flags":{"timeshift":true},"playback":{"dash":"https://vod-abematv.akamaized.net/slot/B1/playlist.mpd"}}}"#)
        await abema.answer(
            FakeAbema.manifest("B1", canaryToken),
            .body(#"<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1H58M3S"><Period/></MPD>"#))
        await open()
        XCTAssertEqual(shown.rows.map(\.title), ["Broadcast"])
        let length = catalogDurationText(duration: catalogDuration(seconds: 7083)!).render()
        await eventually { self.shown.rows.first?.duration == length }
        // It plays (#1747).
        picker.assign(row("Broadcast"), of: series, to: .a, checked: true)
        XCTAssertTrue(picker.state.watch)
        XCTAssertEqual(picker.state.chosen?.a?.feed.playback, .abemaSlot)
    }
}
