import TachiaiCore
@testable import TachiaiHost
import XCTest

/// What a Twitch feed may request (#1658), with made-up addresses.
final class TwitchMediaScopeTests: XCTestCase {
    private let first = URL(string: "https://usher.ttvnw.net/vod/v2/1.m3u8")!
    private let quality = URL(string: "https://dexample0made1.cloudfront.net/made_up_1/chunked/index-dvr.m3u8")!
    private let segment = URL(string: "https://dexample0made1.cloudfront.net/made_up_1/chunked/0.ts")!

    func testAReplayMayRequestOnlyWhatItsPlaylistsNamed() {
        let scope = TwitchMediaScope(.replay)
        XCTAssertTrue(scope.admits(first))
        XCTAssertFalse(scope.admits(quality))
        scope.read(first, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n\(quality.absoluteString)\n")
        XCTAssertTrue(scope.admits(quality))
        XCTAssertTrue(scope.admits(segment))
        for other in [
            "https://dexample0made1.cloudfront.net/made_up_2/chunked/0.ts", "https://dexample0made2.cloudfront.net/made_up_1/chunked/0.ts",
            "http://dexample0made1.cloudfront.net/made_up_1/chunked/0.ts", "https://provider.example/made_up_1/chunked/0.ts",
        ] { XCTAssertFalse(scope.admits(URL(string: other)!), other) }
        // Another replay has its own.
        XCTAssertFalse(TwitchMediaScope(.replay).admits(quality))
    }

    func testALiveFeedMayNotRequestReplayStorage() {
        let scope = TwitchMediaScope(.live)
        XCTAssertTrue(scope.admits(first))
        scope.read(first, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n\(quality.absoluteString)\n")
        XCTAssertFalse(scope.admits(quality))
    }
}
