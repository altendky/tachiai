import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// What a Debug build logs of an ABEMA episode's playlists (#1710). What may
/// be named at all is in the core's vectors (`hls-key-hosts.json`,
/// `hls-unused-tags.json`).
final class AbemaPlaylistNotesTests: XCTestCase {
    private final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        @Sendable func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    private static let address = URL(string: "https://cdn.example/program/test-1_s1_p1/playlist.m3u8?t=\(canaryToken)")!
    private static let playlist = """
        #EXTM3U
        #EXT-X-TARGETDURATION:4
        #EXT-X-CUE-OUT:\(canaryToken)
        #EXT-X-KEY:METHOD=AES-128,URI="https://license.example/key/test-1_s1_p1?t=\(canaryToken)",IV=0x1
        #EXT-X-BYTERANGE:100@0
        #EXTINF:4,
        segment-1.ts?t=\(canaryToken)

        """

    func testOnlyTheKeysServerAndTagNamesAreWrittenAndEachOnce() {
        let lines = Lines()
        let notes = AbemaPlaylistNotes(log: lines.add)
        notes.read(Self.address, Self.playlist)
        notes.read(Self.address, Self.playlist)
        XCTAssertEqual(
            lines.all,
            [
                "TachiaiCachedAbema KEY_HOST license.example", "TachiaiCachedAbema TAG_LEFT_OUT EXT-X-CUE-OUT",
                "TachiaiCachedAbema TAG_REFUSED EXT-X-BYTERANGE",
            ])
    }

    func testAKeyWithoutAServerToNameIsOnlySaidToHaveNone() {
        let lines = Lines()
        AbemaPlaylistNotes(log: lines.add).read(
            Self.address, "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"abematv-license://\(canaryToken)\"\n#EXTINF:4,\nsegment-1.ts\n")
        XCTAssertEqual(lines.all, ["TachiaiCachedAbema KEY_HOST_UNNAMED"])
    }
}
