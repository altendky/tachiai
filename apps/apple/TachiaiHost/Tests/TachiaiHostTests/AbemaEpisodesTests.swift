import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Preparing an ABEMA episode for AVPlayer. Its page answers as Android's page
/// script does, without a web view or ABEMA.
final class AbemaEpisodesTests: XCTestCase {
    private static let episode = "test-1_s1_p1"
    private static let playlist = "https://vod-abematv.akamaized.net/program/test-1_s1_p1/playlist.m3u8"

    private static func program(free: Bool = true) -> String {
        #"{"id":"\#(episode)","playback":{"arin":"TEST_ARIN"},"label":{"free":\#(free)},"freeEndAt":1800000600,"#
            + #""terms":[{"onDemandType":3,"endAt":1800000660}]}"#
    }

    private static func selection(
        _ address: String = playlist, technology: String = "hls", rawKey: Bool = true
    ) -> String {
        #"{"uri":"\#(address)?t=\#(canaryToken)&enc=clear","advertised":"\#(address)","manifestQuery":[],"#
            + #""stream":{"technology":"\#(technology)","systemId":"81376844-f976-481e-a84e-cc25d39b0b33","rawKey":\#(rawKey),"adMode":"NONE"}}"#
    }

    private func prepare(_ page: FakeEpisodePage, _ episode: String = episode) async throws -> AbemaEpisodeSource {
        try await AbemaEpisodes(helper: FakeAbema().parts.helper, code: FakeAbema(), pages: page, clock: FakeClock().clock)
            .source(episode)
    }

    private func refusal(_ page: FakeEpisodePage, _ episode: String = episode) async -> FeedFailure? {
        do {
            _ = try await prepare(page, episode)
            return nil
        } catch { return (error as? FeedRefusal)?.failure }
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
        let start = await page.opened.first?.scripts.last
        let plays = abemaReplayDeliveryArgument(playable: [.hlsCustomRawKey])
        XCTAssertTrue(start?.hasSuffix(", \(plays));") == true)
        XCTAssertTrue(start?.contains("'\(Self.episode)'") == true)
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
        XCTAssertEqual(failure?.reason, .unsupportedMedia)
        let asked = await page.asked
        XCTAssertFalse(asked.contains("programSource"))
    }

    func testARefusedRequestNamesItsStatus() async throws {
        let page = FakeEpisodePage(program: nil, selection: Self.selection(), http: 403)
        let failure = await refusal(page)
        XCTAssertEqual(failure?.reason, .httpRejected)
        XCTAssertEqual(failure?.httpStatus, 403)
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
    private let http: Int
    private var next: String? = "token"
    private var replies: [String?] = []
    private var refused = false
    private(set) var opened: [AbemaPageContents] = []
    private(set) var asked: [String] = []
    private(set) var ended = 0

    init(program: String?, selection: String, http: Int = 0) {
        self.program = program
        self.selection = selection
        self.http = http
    }

    func open(_ contents: AbemaPageContents) async throws -> any AbemaPage {
        opened.append(contents)
        return self
    }

    func close() async { ended += 1 }

    func call(_ step: AbemaPageStep) async -> String? {
        asked.append(step.function)
        if refused, step.function != "metadata" { return nil }
        switch step {
        case .next: return next
        case .status: return "WAITING_SESSION"
        case .locale: return #"{"language":"ja","timeZone":"Asia/Tokyo"}"#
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
        case .metadata: return #"{"phase":"CONTENT","modules":1,"lastModule":1,"http":\#(http),"failure":"NONE"}"#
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
