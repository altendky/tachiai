import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Preparing an ABEMA episode for AVPlayer. Its page answers as Android's page
/// script does, without a web view or ABEMA.
final class AbemaEpisodesTests: XCTestCase {
    private static let episode = "test-1_s1_p1"
    private static let playlist = "https://vod-abematv.akamaized.net/program/test-1_s1_p1/playlist.m3u8"

    private static let timeline = "https://image.p-c2-x.abema-tv.com/media/programs/test-1_s1_p1/rec_1/timeline"

    private static func program(free: Bool = true) -> String {
        #"{"id":"\#(episode)","playback":{"arin":"TEST_ARIN"},"label":{"free":\#(free)},"freeEndAt":1800000600,"#
            + #""terms":[{"onDemandType":3,"endAt":1800000660}],"timelineThumbComponent":{"urlPrefix":"\#(timeline)","extension":"png"}}"#
    }

    private static func selection(
        _ address: String = playlist, technology: String = "hls", rawKey: Bool = true
    ) -> String {
        #"{"uri":"\#(address)?t=\#(canaryToken)&enc=clear","advertised":"\#(address)","manifestQuery":[],"#
            + #""stream":{"technology":"\#(technology)","systemId":"81376844-f976-481e-a84e-cc25d39b0b33","rawKey":\#(rawKey),"adMode":"NONE"}}"#
    }

    private func prepare(
        _ page: FakeEpisodePage, _ episode: String = episode, clock: FakeClock = FakeClock(),
        account: (@Sendable () async throws(FeedRefusal) -> AbemaFeedGrant?)? = nil
    ) async throws -> AbemaEpisodeSource {
        try await AbemaEpisodes(helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, clock: clock.clock)
            .source(episode, account: account, through: .system)
    }

    private func refusal(
        _ page: FakeEpisodePage, _ episode: String = episode, clock: FakeClock = FakeClock()
    ) async -> FeedFailure? {
        do {
            _ = try await prepare(page, episode, clock: clock)
            return nil
        } catch { return (error as? FeedRefusal)?.failure }
    }

    private final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        @Sendable func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    func testAFreeEpisodeGivesItsPlaylist() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        let source = try await prepare(page)
        XCTAssertEqual(source.address, "\(Self.playlist)?t=\(canaryToken)&enc=clear")
        XCTAssertEqual(source.expiresAtMs, 1_800_000_600_000)
        XCTAssertFalse("\(source)".contains(canaryToken))
        let ended = await page.ended
        XCTAssertEqual(ended, 1)
    }

    /// Only the streams the core names are asked for.
    func testThePageIsToldWhatThePlayerPlays() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        _ = try await prepare(page)
        let start = await page.opened.first?.start
        let plays = abemaReplayDeliveryArgument(playable: [.hlsCustomRawKey])
        XCTAssertTrue(start?.hasSuffix(", \(plays));") == true)
        XCTAssertTrue(start?.contains("'\(Self.episode)'") == true)
    }

    private static let grant = AbemaFeedGrant(
        account: AbemaSavedAccount(
            userId: "user_1-A", bearer: AbemaAccountAccessTests.bearer, expiresAtMs: 2_000_000_000_000,
            acceptedAtMs: 1_800_000_000_000, generation: 1),
        deviceId: "device-1")

    /// The page waits for the feed's account, and is given it once (#1777).
    func testThePageIsGivenTheFeedsAccount() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        let source = try await prepare(page, account: { Self.grant })
        XCTAssertEqual(source.account, Self.grant)
        let start = await page.opened.first?.start
        let plays = abemaReplayDeliveryArgument(playable: [.hlsCustomRawKey])
        XCTAssertTrue(start?.hasSuffix("false, false, true, \(plays));") == true)
        let accounts = await page.accounts
        XCTAssertEqual(accounts.count, 1)
        let given = try XCTUnwrap(
            JSONSerialization.jsonObject(with: XCTUnwrap(Data(base64Encoded: XCTUnwrap(accounts.first)))) as? [String: Any])
        XCTAssertEqual(given.keys.sorted(), ["bearer", "deviceId", "expiresAtMs", "userId"])
        XCTAssertEqual(given["bearer"] as? String, AbemaAccountAccessTests.bearer)
        XCTAssertEqual(given["deviceId"] as? String, "device-1")
        XCTAssertEqual((given["expiresAtMs"] as? NSNumber)?.int64Value, 2_000_000_000_000)
        let asked = await page.asked
        XCTAssertEqual(asked.first, "account")
        XCTAssertFalse("\(source)".contains("CANARY"))
    }

    func testAPageWithoutAnAccountIsToldItPlaysAsAGuest() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        let source = try await prepare(page, account: { nil })
        XCTAssertNil(source.account)
        let accounts = await page.accounts
        XCTAssertEqual(accounts, ["GUEST"])
    }

    /// A failed account fails the feed: the page is not told to go on as a
    /// guest.
    func testAFailedAccountEndsThePreparation() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        let failed = abemaAccountFeedFailure(failure: .refused)
        var failure: FeedFailure?
        do {
            _ = try await prepare(page, account: { () async throws(FeedRefusal) -> AbemaFeedGrant? in throw FeedRefusal(failed) })
        } catch { failure = (error as? FeedRefusal)?.failure }
        XCTAssertEqual(failure, failed)
        let accounts = await page.accounts
        XCTAssertEqual(accounts, [])
        let asked = await page.asked
        XCTAssertFalse(asked.contains("next"))
        let ended = await page.ended
        XCTAssertEqual(ended, 1)
    }

    func testThePageLoadsNoScript() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        _ = try await prepare(page)
        let policy = await page.opened.first?.policy
        XCTAssertTrue(policy?.contains("script-src 'none'") == true)
        XCTAssertTrue(policy?.contains(abemaRequestUrl(request: .guest)!) == true)
    }

    /// Nothing else is played in its place.
    func testAnyOtherStreamEndsThePreparation() async throws {
        for selection in [
            Self.selection(technology: "dash"), Self.selection(rawKey: false),
            Self.selection("https://vod-abematv.akamaized.net/program/test-1_s1_p2/playlist.m3u8"),
            Self.selection("https://example.com/program/test-1_s1_p1/playlist.m3u8"), "{}",
        ] {
            let page = FakeEpisodePage(program: Self.program(), selection: selection)
            let failure = await refusal(page)
            XCTAssertEqual(failure?.reason, .preparationFailed, selection.replacingOccurrences(of: canaryToken, with: ""))
            let ended = await page.ended
            XCTAssertEqual(ended, 1)
        }
    }

    func testAnEpisodeThatIsNotFreeIsNotPrepared() async throws {
        let page = FakeEpisodePage(program: Self.program(free: false), selection: Self.selection())
        let failure = await refusal(page)
        XCTAssertEqual(failure?.reason, .abemaNotFree)
        let asked = await page.asked
        XCTAssertFalse(asked.contains("programSource"))
        XCTAssertTrue(asked.contains("refuse"))
    }

    func testARefusedRequestNamesItsStatus() async throws {
        let page = FakeEpisodePage(program: nil, selection: Self.selection(), http: 403)
        let failure = await refusal(page)
        XCTAssertEqual(failure?.reason, .httpRejected)
        XCTAssertEqual(failure?.httpStatus, 403)
    }

    /// What the journal and the device's log say of it: names and numbers.
    func testARefusedPreparationSaysWhereItStood() async throws {
        let lines = Lines()
        for (failure, clock, category) in [
            ("HTTP_REFUSED", FakeClock(), FailureJournalCategory.abemaCachedHttpRefused), ("NONE", FakeClock(), nil),
        ] {
            let page = FakeEpisodePage(program: nil, selection: Self.selection(), http: 403, failure: failure)
            let episodes = AbemaEpisodes(
                helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, clock: clock.clock, log: lines.add)
            do {
                _ = try await episodes.source(Self.episode, through: .system)
                XCTFail("it was prepared")
            } catch { XCTAssertEqual(error.category, category) }
        }
        XCTAssertEqual(lines.all.count, 2)
        for part in ["REPLAY", "CONTENT", "403", "HTTP_REFUSED"] { XCTAssertTrue(lines.all[0].contains(part), lines.all[0]) }
        XCTAssertFalse(lines.all.joined().contains(canaryToken))
    }

    func testARequestTheCoreRefusesIsNotSent() async throws {
        let page = FakeEpisodePage(
            program: Self.program(), selection: Self.selection(), language: String(repeating: "x", count: 5_000))
        let failure = await refusal(page)
        XCTAssertEqual(failure?.reason, .preparationFailed)
        let asked = await page.asked
        XCTAssertTrue(asked.contains("locale"))
        XCTAssertFalse(asked.contains("token"))
    }

    /// Whether the guest, or an answer, never comes.
    func testAPreparationEndsAtItsDeadline() async throws {
        for step in ["step", "token"] {
            let page = FakeEpisodePage(program: Self.program(), selection: Self.selection(), never: step)
            let clock = FakeClock()
            let failure = await refusal(page, clock: clock)
            XCTAssertEqual(failure?.reason, .preparationTimeout, step)
            XCTAssertEqual(clock.nowMs, abemaPreparationLimits().readinessMs, step)
            let ended = await page.ended
            XCTAssertEqual(ended, 1, step)
        }
    }

    func testAPageTheSystemEndedFailsAtOnce() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection(), never: "ended")
        let clock = FakeClock()
        let failure = await refusal(page, clock: clock)
        XCTAssertEqual(failure?.reason, .preparationFailed)
        XCTAssertEqual(clock.nowMs, 0)
    }

    func testCancellingAPreparationEndsItsPage() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection(), never: "token")
        // A clock that stands still, so that only cancelling ends it.
        let still = FakeClock().clock
        let clock = AccountClock(
            monotonicMs: still.monotonicMs, wallMs: still.wallMs, sleep: { _ in try await Task.sleep(for: .milliseconds(1)) })
        let episodes = AbemaEpisodes(helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, clock: clock)
        let episode = Self.episode
        let preparation = Task.detached { try await episodes.source(episode, through: .system) as AbemaEpisodeSource }
        await eventually { await page.asked.contains("reply") }
        preparation.cancel()
        let result = await preparation.result
        XCTAssertThrowsError(try result.get()) { XCTAssertEqual(($0 as? FeedRefusal)?.failure.reason, .stopped) }
        let ended = await page.ended
        XCTAssertGreaterThanOrEqual(ended, 1)
        let asked = await page.asked
        XCTAssertFalse(asked.contains("program"))
    }

    // MARK: Playback

    /// Nothing is saved there, so ABEMA uses the System network.
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let bridge = FakeRouteBridge()
    private lazy var records = RecordStore(directory: directory, keys: FakeKeys())

    private func playback(_ page: FakeEpisodePage, _ clock: FakeClock = FakeClock()) -> AbemaPlayback {
        let abema = FakeAbema()
        return AbemaParts(helper: abema.parts.helper, code: abema, pages: page, connection: abema)
            .playback(.test(records, bridge), clock.clock)
    }

    private static func stream(_ kind: String, _ identity: String, _ intent: String, _ playback: PickerPlayback) -> ChosenStream {
        ChosenStream(
            instance: providerRegistryUncommittedDefault().instances[0].id, provider: providerDisplayNames(name: "ABEMA", service: .abema), title: "Test",
            feed: PickerFeed(
                stream: 0, resource: CatalogResourceKey(provider: "abema", kind: kind, identity: identity, intent: intent),
                playback: playback, kind: pickerPlaybackKind(playback: playback), collection: nil, episodeTitle: nil))
    }
    private static let chosen = stream("episode", episode, "VIDEO", .abemaEpisode)

    /// The player is given the app's own address, without the token.
    func testAnEpisodePlaysThroughTheGatewayWhileItIsFree() async throws {
        let clock = FakeClock()
        let playback = playback(FakeEpisodePage(program: Self.program(), selection: Self.selection()), clock)
        let before = await playback.available(Self.chosen)
        XCTAssertFalse(before)
        let media = try await playback.media(for: Self.chosen)
        defer { media.gateway?.close() }
        XCTAssertNotNil(media.gateway)
        XCTAssertEqual(media.kind, .replay)
        XCTAssertEqual(media.address.host, "127.0.0.1")
        XCTAssertFalse(media.address.absoluteString.contains(canaryToken))
        let free = await playback.available(Self.chosen)
        XCTAssertTrue(free)
        clock.advance(600_000)
        let ended = await playback.available(Self.chosen)
        XCTAssertFalse(ended)
    }

    private func choose(_ route: String) async throws {
        var registry = providerRegistryUncommittedDefault()
        registry.instances[0].routes = [.saved(route: route, nameSnapshot: "Home"), .system]
        try await records.write(providerRegistryToJson(registry: registry), to: .providerRegistry)
    }

    func testAnEpisodeIsPreparedAndServedOnItsProvidersRoute() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let saved = try await SavedRoutes(records: records).add("Home", SavedRoutes.admit(Data(TestRoute.socks5.utf8)))
        try await choose(XCTUnwrap(saved.last?.id))
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        let media = try await playback(page).media(for: Self.chosen)
        defer { media.gateway?.close() }
        let paths = await page.paths
        XCTAssertEqual(paths.count, 1)
        XCTAssertNotNil(paths.first?.route)
        XCTAssertNotNil(media.gateway)
        XCTAssertNotNil(media.route?.path.route)
        let holds = await media.route?.holds()
        XCTAssertEqual(holds, true)
        await media.route?.ended()
        XCTAssertThrowsError(try paths.first?.proxies())
    }

    #if os(iOS)
    /// What the player asks the app for goes to the route's peer, here one that
    /// lets nothing through.
    func testAnEpisodesPlaylistIsAskedForThroughTheRoute() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let peer = try PeerProxy(.http)
        let port = try await peer.start()
        defer { peer.stop() }
        let saved = try await SavedRoutes(records: records)
            .add("Home", SavedRoutes.admit(Data("http://viewer:test-secret@127.0.0.1:\(port)".utf8)))
        try await choose(XCTUnwrap(saved.last?.id))
        let host = "route-test-abematv.akamaized.net"
        let page = FakeEpisodePage(
            program: Self.program(), selection: Self.selection("https://\(host)/program/test-1_s1_p1/playlist.m3u8"))
        let abema = FakeAbema()
        let routes = ProviderRoutes(
            records: records, owner: RouteEngineOwner(bridge: NativeRoutes(), idle: .milliseconds(50)) { _ in })
        let media = try await AbemaParts(helper: abema.parts.helper, code: abema, pages: page, connection: abema)
            .playback(routes, FakeClock().clock).media(for: Self.chosen)
        XCTAssertEqual(media.address.host, "127.0.0.1")
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let answer = try? await session.data(from: media.address).1 as? HTTPURLResponse
        XCTAssertNotEqual(answer?.statusCode, 200)
        XCTAssertEqual(Set(peer.take()), ["\(host):443"])
        media.gateway?.close()
        await media.route?.ended()
    }
    #endif

    func testOnlyAKeyIsAskedForAtTheLicenseServer() throws {
        let playlist = "https://vod-abematv.akamaized.net/program/\(Self.episode)/playlist.m3u8?t=TOKEN"
        let license = try XCTUnwrap(URL(string: "https://license.p-c3-e.abema-tv.com/fixture/key"))
        XCTAssertTrue(AbemaPlayback.allows(license, .key, of: playlist))
        for request in [GatewayRequest.playlist, .segment] { XCTAssertFalse(AbemaPlayback.allows(license, request, of: playlist)) }
    }

    /// The phone's own network does not stand in for a route that is gone.
    func testAnEpisodeWithoutItsProvidersRouteIsRefused() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        try await choose("11111111-1111-4111-8111-111111111111")
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        do {
            _ = try await playback(page).media(for: Self.chosen)
            XCTFail("it was prepared")
        } catch {
            XCTAssertEqual(error.failure.reason, .routeFailed)
            XCTAssertEqual(error.failure.routes, [.imported(title: "Home")])
        }
        let opened = await page.opened
        XCTAssertTrue(opened.isEmpty)
    }

    func testPreviewsAreReadOnceTheEpisodeIsPrepared() async throws {
        let playback = playback(FakeEpisodePage(program: Self.program(), selection: Self.selection()))
        let files = SheetFiles()
        let previews = try XCTUnwrap(AbemaScrubPreviews(Self.chosen, playback: playback, files: files))
        let early = await previews.layout()
        XCTAssertNil(early)
        let media = try await playback.media(for: Self.chosen)
        media.gateway?.close()
        let layout = await previews.layout()
        XCTAssertEqual(layout, abemaTimelineGeometry())
        let sheet = await previews.sheet(2)
        XCTAssertNotNil(sheet)
        let outside = await previews.sheet(-1)
        XCTAssertNil(outside)
        let read = await files.read
        XCTAssertEqual(read, [try XCTUnwrap(abemaTimelineSheetUrl(prefix: Self.timeline, index: 2))])
        XCTAssertNil(AbemaScrubPreviews(Self.stream("channel", "sumo", "CHANNEL", .abemaChannel), playback: playback, files: files))
    }

    func testAnIdentityThatIsNotAnEpisodeOpensNoPage() async throws {
        let page = FakeEpisodePage(program: Self.program(), selection: Self.selection())
        let failure = await refusal(page, "x'); start('")
        XCTAssertEqual(failure?.reason, .preparationFailed)
        let opened = await page.opened
        XCTAssertTrue(opened.isEmpty)
    }
}

/// The replay steps of `native-bootstrap.js`, in their order.
private actor FakeEpisodePage: AbemaPages, AbemaPage {
    private let program: String?
    private let selection: String
    private var http: Int
    private let failure: String
    private let language: String
    /// The step whose answer never comes, or "ended" for a page the system
    /// ended.
    private let never: String?
    private var phase = "CONTENT"
    private var next: String? = "token"
    private var replies: [String?] = []
    private var refused = false
    private(set) var opened: [AbemaPageContents] = []
    private(set) var paths: [RoutePath] = []
    private(set) var asked: [String] = []
    private(set) var accounts: [String] = []
    private(set) var ended = 0

    init(
        program: String?, selection: String, http: Int = 0, language: String = "ja", never: String? = nil, failure: String = "NONE"
    ) {
        self.failure = failure
        self.language = language
        self.never = never
        self.program = program
        self.selection = selection
        self.http = http
    }

    func open(_ contents: AbemaPageContents, through path: RoutePath) async throws -> any AbemaPage {
        paths.append(path)
        opened.append(contents)
        return self
    }

    func close() async { ended += 1 }

    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? {
        if ended > 0 || never == "ended" { throw AbemaPageEnded() }
        asked.append(step.function)
        if refused, step.function != "metadata" { return nil }
        switch step {
        case .next where never == "step": return nil
        case .reply where never == "token": return #"{"state":"PENDING"}"#
        case .next: return next
        case .status: return "WAITING_SESSION"
        case .locale: return #"{"language":"\#(language)","timeZone":"Asia/Tokyo"}"#
        case .token: return take("token", #"{"token":"\#(canaryToken)"}"#, then: "mediaToken")
        case .mediaToken(let token, let version):
            guard next == "mediaToken", token == canaryToken, version == abemaAppVersion() else { return nil }
            next = "program"
            return "ACCEPTED"
        case .program: return take("program", program, then: "programSource")
        case .programSource(let handle, let arin, _, _, _):
            guard handle == 2, arin == "TEST_ARIN" else { return nil }
            return take("programSource", selection, then: nil)
        case .reply(let handle):
            guard let text = replies[handle - 1] else {
                refused = true
                return nil
            }
            return #"{"state":"DONE","length":\#(text.utf16.count)}"#
        case .body(let handle, let from): return replies[handle - 1].map { String($0.utf16.dropFirst(from))! }
        case .refuse(let named, _, _):
            phase = named ?? phase
            refused = true
            return "REFUSED"
        case .metadata: return #"{"phase":"\#(phase)","modules":1,"lastModule":1,"http":\#(http),"failure":"\#(failure)"}"#
        case .account(let given):
            accounts.append(given)
            return "ACCEPTED"
        default: return nil
        }
    }

    private func take(_ step: String, _ answer: String?, then following: String?) -> String? {
        guard next == step else { return nil }
        next = following
        replies.append(answer)
        return String(replies.count)
    }
}

private actor SheetFiles: PublicFiles {
    private(set) var read: [String] = []

    func read(_ url: String, limit: Int, accept: String) async -> Data? {
        read.append(url)
        return Data([1])
    }
}
