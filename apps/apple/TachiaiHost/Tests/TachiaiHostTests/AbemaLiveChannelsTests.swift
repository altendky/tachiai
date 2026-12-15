import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Preparing an ABEMA live channel for AVPlayer (#1733). Its page answers as
/// Android's page script does, without a web view or ABEMA, and its licence
/// helper with a made-up key.
final class AbemaLiveChannelsTests: XCTestCase {
    private static let channel = "abema-news"
    private static let selected = "https://\(DashFixture.host)/channel/abema-news/1080/playlist.mpd"
        + "?t=\(canaryToken)&enc=clear&dt=pc_chrome&ut=1"
    private static let list =
        #"{"channels":[{"id":"abema-news","name":"News","viewingOpened":true,"#
        + #""playback":{"dash":"https://\#(DashFixture.host)/channel/abema-news/1080/playlist.mpd"},"status":{"drm":false}}]}"#
    private static let nowS: Int64 = 1_800_000_000

    /// What the preparation noted, as names.
    private let notes = Lines()

    private func channels(_ page: FakeChannelPage, _ manifest: FakeManifest, clock: FakeClock = FakeClock()) -> AbemaLiveChannels {
        var channels = AbemaLiveChannels(
            helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, connection: manifest, clock: clock.clock)
        channels.notes = notes.add
        return channels
    }

    private func refusal(_ page: FakeChannelPage, _ manifest: FakeManifest) async -> FeedFailure? {
        do {
            _ = try await channels(page, manifest).source(Self.channel, through: .system)
            return nil
        } catch { return error.failure }
    }

    private static func manifest(keyId: String? = DashFixture.keyId) -> FakeManifest {
        FakeManifest(DashFixture.document(first: nowS - 20, count: 10, keyId: keyId))
    }

    func testAChannelGivesItsManifestAndItsKey() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let manifest = Self.manifest()
        let source = try await channels(page, manifest).source(Self.channel, through: .system)
        XCTAssertEqual(source.manifest, Self.selected)
        XCTAssertEqual(source.keyIds, [DashFixture.keyId])
        XCTAssertEqual(source.keys, [DashFixture.keyId: DashFixture.key])
        XCTAssertFalse("\(source)".contains(canaryToken))
        XCTAssertFalse("\(source)".contains("CANARY"))
        XCTAssertTrue(notes.all.isEmpty, "\(notes.all)")
        let ended = await page.ended
        XCTAssertEqual(ended, 1)
        let asked = await manifest.asked
        XCTAssertEqual(asked, [Self.selected])
        // ABEMA's helper is asked with ct=channel, as on Android.
        let license = await page.license
        XCTAssertEqual(license, abemaLicenseUrl(content: .channel(channelId: Self.channel), mediaToken: canaryToken))
        XCTAssertTrue(license?.contains("ct=channel") == true)
    }

    /// The page starts as Android's does for a configured channel, which asks
    /// ABEMA's selector for DASH.
    func testThePageIsStartedForTheChannel() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        _ = try await channels(page, Self.manifest()).source(Self.channel, through: .system)
        let start = await page.opened.first?.start
        XCTAssertTrue(start?.contains(", false, undefined, '\(Self.channel)', undefined,") == true, start ?? "")
        let policy = await page.opened.first?.policy
        XCTAssertTrue(policy?.contains("script-src 'none'") == true)
    }

    func testAChannelBetweenBroadcastsIsNotAiring() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let failure = await refusal(page, Self.manifest(keyId: nil))
        XCTAssertEqual(failure?.reason, .channelNotAiring)
        XCTAssertEqual(notes.all.count, 1)
        XCTAssertTrue(notes.all.first?.hasPrefix("INIT_REFUSED ") == true, notes.all.first ?? "")
        let asked = await page.asked
        XCTAssertFalse(asked.contains("begin"))
    }

    func testARefusedManifestNamesItsStatus() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let failure = await refusal(page, FakeManifest("", status: 403))
        XCTAssertEqual(failure?.reason, .httpRejected)
        XCTAssertEqual(failure?.httpStatus, 403)
        XCTAssertEqual(notes.all, ["MANIFEST_HTTP 403"])
    }

    /// The gateway could not serve it, so no key is asked for.
    func testAManifestTheGatewayCannotServeIsUnsupported() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let document = DashFixture.document(first: Self.nowS - 20, count: 10).replacingOccurrences(
            of: "type=\"dynamic\"", with: "type=\"static\"")
        let failure = await refusal(page, FakeManifest(document))
        XCTAssertEqual(failure?.reason, .unsupportedMedia)
        // The core names its rule, and nothing of the manifest.
        XCTAssertEqual(notes.all, ["PLAN_REFUSED static type"])
        let asked = await page.asked
        XCTAssertFalse(asked.contains("begin"))
    }

    /// Only the channel's own playlist, as the selector chose it, is played.
    func testAnotherSourceEndsThePreparation() async throws {
        for selected in [
            Self.selected.replacingOccurrences(of: "abema-news", with: "abema-anime"),
            "https://example.com/channel/abema-news/1080/playlist.mpd?t=\(canaryToken)&enc=clear&dt=pc_chrome&ut=1",
        ] {
            let page = FakeChannelPage(list: Self.list, selected: selected)
            let manifest = Self.manifest()
            let failure = await refusal(page, manifest)
            XCTAssertEqual(failure?.reason, .preparationFailed)
            XCTAssertEqual(notes.all.last, "SOURCE_REFUSED")
            let asked = await manifest.asked
            XCTAssertTrue(asked.isEmpty)
        }
    }

    func testALicenceThatFailsIsALicenceFailure() async throws {
        for phase in ["LICENSE", "READY"] {
            let lines = Lines()
            let page = FakeChannelPage(list: Self.list, selected: Self.selected, licence: .failed(phase: phase))
            do {
                _ = try await AbemaLiveChannels(
                    helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, connection: Self.manifest(),
                    clock: FakeClock().clock, log: lines.add
                ).source(Self.channel, through: .system)
                XCTFail("it was prepared")
            } catch { XCTAssertEqual(error.failure.reason, .licenseFailed, phase) }
            // A closed line, led by the playback kind.
            XCTAssertEqual(lines.all.count, 1)
            XCTAssertTrue(lines.all.first?.contains("LIVE") == true, lines.all.first ?? "")
            XCTAssertFalse(lines.all.joined().contains(canaryToken))
        }
    }

    /// A licence without the manifest's key gives no key.
    func testALicenceForAnotherKeyIsALicenceFailure() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected, licence: .otherKey)
        let failure = await refusal(page, Self.manifest())
        XCTAssertEqual(failure?.reason, .licenseFailed)
        XCTAssertEqual(notes.all, ["LICENSE_UNREAD"])
    }

    func testALicenceThatNeverComesEndsAtTheDeadline() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected, licence: .never)
        let clock = FakeClock()
        do {
            _ = try await channels(page, Self.manifest(), clock: clock).source(Self.channel, through: .system)
            XCTFail("it was prepared")
        } catch { XCTAssertEqual(error.failure.reason, .preparationTimeout) }
        XCTAssertEqual(clock.nowMs, abemaPreparationLimits().readinessMs)
        let ended = await page.ended
        XCTAssertEqual(ended, 1)
    }

    func testAnIdentityThatIsNotAChannelOpensNoPage() async throws {
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        do {
            _ = try await channels(page, Self.manifest()).source("x'); start('", through: .system)
            XCTFail("it was prepared")
        } catch { XCTAssertEqual(error.failure.reason, .preparationFailed) }
        let opened = await page.opened
        XCTAssertTrue(opened.isEmpty)
    }

    // MARK: Playback

    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let bridge = FakeRouteBridge()
    private lazy var records = RecordStore(directory: directory, keys: FakeKeys())

    private static let chosen = ChosenStream(
        instance: providerRegistryUncommittedDefault().instances[0].id, provider: providerDisplayNames(name: "ABEMA", service: .abema),
        title: "News",
        feed: PickerFeed(
            stream: 0, resource: CatalogResourceKey(provider: "abema", kind: "channel", identity: channel, intent: "CHANNEL"),
            playback: .abemaChannel, kind: pickerPlaybackKind(playback: .abemaChannel), collection: nil, episodeTitle: nil))

    #if canImport(Network)
    /// The player is given the app's own address, for a live feed.
    func testAChannelPlaysLiveThroughTheGateway() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let page = FakeChannelPage(list: Self.list, selected: Self.selected)
        let abema = FakeAbema()
        let playback = AbemaPlayback(
            episodes: AbemaEpisodes(helper: abema.parts.helper, code: abema, pages: page, clock: FakeClock().clock),
            channels: channels(page, Self.manifest()), routes: .test(records, bridge), clock: FakeClock().clock)
        let media = try await playback.media(for: Self.chosen)
        defer { media.gateway?.close() }
        XCTAssertNotNil(media.gateway)
        XCTAssertEqual(media.kind, .live)
        XCTAssertEqual(media.address.host, "127.0.0.1")
        XCTAssertFalse(media.address.absoluteString.contains(canaryToken))
        let available = await playback.available(Self.chosen)
        XCTAssertTrue(available)
    }
    #endif

    func testAChannelsGatewayAsksOnlyForItsManifestAndItsFiles() throws {
        let manifest = Self.selected
        let address = { (text: String) in try XCTUnwrap(URL(string: text)) }
        XCTAssertTrue(AbemaPlayback.allows(try address(manifest), .playlist, ofManifest: manifest))
        let file = "https://\(DashFixture.host)/channel/abema-news/1080/v0/1.m4s"
        XCTAssertTrue(AbemaPlayback.allows(try address(file), .segment, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address(file), .playlist, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address(file + "?t=1"), .segment, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address("https://example.com/v0/1.m4s"), .segment, ofManifest: manifest))
        XCTAssertFalse(AbemaPlayback.allows(try address(file), .key, ofManifest: manifest))
    }
}

private final class Lines: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    @Sendable func add(_ line: String) { lock.withLock { lines.append(line) } }
    var all: [String] { lock.withLock { lines } }
}

/// The chosen manifest, as ABEMA's CDN answers it.
private actor FakeManifest: AbemaConnecting {
    private let document: String
    private let status: Int32
    private(set) var asked: [String] = []

    init(_ document: String, status: Int32 = 200) {
        self.document = document
        self.status = status
    }

    func get(_ request: AbemaPublicRequest, through path: RoutePath) async throws -> AbemaPublicAnswer {
        asked.append(request.url)
        return AbemaPublicAnswer(
            status: status, contentType: "application/dash+xml", contentLength: nil, contentEncoding: nil, retryAfter: nil,
            body: Data(document.utf8))
    }
}

/// The channel steps of `native-bootstrap.js`, in their order, with ABEMA's
/// licence helper answering a Clear Key request with a made-up key.
private actor FakeChannelPage: AbemaPages, AbemaPage {
    enum Licence {
        case key
        case otherKey
        case failed(phase: String)
        case never
    }

    private let list: String
    private let selected: String
    private let licence: Licence
    private var next: String? = "token"
    private var replies: [String?] = []
    private var challenge: String?
    private var polls = 0
    private var phase = "READY"
    private(set) var opened: [AbemaPageContents] = []
    private(set) var asked: [String] = []
    private(set) var ended = 0
    private(set) var license: String?

    init(list: String, selected: String, licence: Licence = .key) {
        self.list = list
        self.selected = selected
        self.licence = licence
    }

    func open(_ contents: AbemaPageContents, through path: RoutePath) async throws -> any AbemaPage {
        opened.append(contents)
        return self
    }

    func close() async { ended += 1 }

    func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? {
        if ended > 0 { throw AbemaPageEnded() }
        asked.append(step.function)
        switch step {
        case .next: return next
        case .status: return status()
        case .locale: return #"{"language":"ja","timeZone":"Asia/Tokyo"}"#
        case .token: return take("token", #"{"token":"\#(canaryToken)"}"#, then: "mediaToken")
        case .mediaToken(let token, let version):
            guard next == "mediaToken", token == canaryToken, version == abemaAppVersion() else { return nil }
            next = "channels"
            return "ACCEPTED"
        case .channels: return take("channels", list, then: "channelSource")
        case .channelSource:
            guard next == "channelSource" else { return nil }
            next = "license"
            return #"{"uri":"\#(selected)"}"#
        case .license(let url):
            guard next == "license" else { return nil }
            next = "ready"
            license = url
            return #"{"uri":"\#(url)"}"#
        case .ready: return next == "ready" ? "READY" : nil
        case .begin(let request):
            challenge = request
            phase = "LICENSE"
            return "WORKING"
        case .take: return answer()
        case .reply(let handle):
            guard let text = replies[handle - 1] else { return nil }
            return #"{"state":"DONE","length":\#(text.utf16.count)}"#
        case .body(let handle, let from): return replies[handle - 1].map { String($0.utf16.dropFirst(from))! }
        case .metadata:
            let reported = if case .failed(let phase) = licence { phase } else { phase }
            return #"{"phase":"\#(reported)","modules":1,"lastModule":1,"http":0,"failure":"NONE"}"#
        default: return nil
        }
    }

    private func status() -> String? {
        guard challenge != nil else { return "WAITING_SESSION" }
        polls += 1
        switch licence {
        case .key, .otherKey: return polls < 3 ? "WORKING" : "RESPONSE"
        case .failed: return "FAILED"
        case .never: return "WORKING"
        }
    }

    /// The helper's normalized answer for the challenge's key IDs, as
    /// standard base64.
    private func answer() -> String? {
        guard let challenge, let body = Data(base64Encoded: challenge),
            let request = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
            let kids = request["kids"] as? [String]
        else { return nil }
        let other = "_ty6mHZUMhD-3LqYdlQyEA"
        let key = DashFixture.key.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let keys = kids.map { kid in
            #"{"kty":"oct","k":"\#(key)","kid":"\#(licenceKind == .otherKey ? other : kid)"}"#
        }
        return Data(#"{"keys":[\#(keys.joined(separator: ","))],"type":"temporary"}"#.utf8).base64EncodedString()
    }

    private var licenceKind: LicenceKind { if case .otherKey = licence { .otherKey } else { .key } }
    private enum LicenceKind { case key, otherKey }

    private func take(_ step: String, _ answer: String?, then following: String?) -> String? {
        guard next == step else { return nil }
        next = following
        replies.append(answer)
        return String(replies.count)
    }
}
