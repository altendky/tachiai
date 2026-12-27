#if canImport(Network)
import Foundation
@testable import TachiaiHost

/// The clips in `TestMedia`, read from the repository: a Simulator reads the
/// Mac's files.
enum TestMedia {
    static let directory = URL(filePath: #filePath).deletingLastPathComponent()
        .appending(path: "../../../TestMedia").standardizedFileURL
    static let replay = directory.appending(path: "replay.mp4")
}

extension LiveServer {
    convenience init(
        window: Int = LiveServer.window, first: Int = 0, longer: Int? = nil, forgets: Bool = false, loops: Bool = false
    ) throws {
        try self.init(
            clips: TestMedia.directory, window: window, first: first, longer: longer, forgets: forgets, loops: loops)
    }

    /// A choice of two qualities: the clip, and the same test pattern four
    /// times as large, as finished recordings or both live.
    func serveQualities(live: Bool = false) throws -> URL {
        let media = try Data(contentsOf: TestMedia.directory.appending(path: "large.mpegts"))
        let playlist = try String(contentsOf: TestMedia.directory.appending(path: "large.m3u8"), encoding: .utf8)
        var segments: [Data] = []
        for line in playlist.split(separator: "\n") where line.hasPrefix("#EXT-X-BYTERANGE:") {
            let parts = line.split(separator: ":")[1].split(separator: "@").compactMap { Int($0) }
            segments.append(media.subdata(in: parts[1]..<parts[0] + parts[1]))
            serve("/large.mpegts/\(parts[1])", "video/mp2t", segments.last!)
        }
        serveLarge(segments)
        var listed = "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-PLAYLIST-TYPE:VOD\n"
        for line in playlist.split(separator: "\n") where line.hasPrefix("#EXT-X-BYTERANGE:") {
            listed += "#EXTINF:1.000,\nlarge.mpegts/\(line.split(separator: "@")[1])\n"
        }
        serve("/large.m3u8", "application/vnd.apple.mpegurl", Data((listed + "#EXT-X-ENDLIST\n").utf8))
        let codecs = "CODECS=\"avc1.42C00D,mp4a.40.2\""
        let choice = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180,\(codecs)\n\(live ? "large-live.m3u8" : "large.m3u8")\n"
            + "#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=160x90,\(codecs)\n\(live ? "live.m3u8" : "recording.m3u8")\n"
        serve("/qualities.m3u8", "application/vnd.apple.mpegurl", Data(choice.utf8))
        return recording.deletingLastPathComponent().appending(path: "qualities.m3u8")
    }
}
#endif
