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
    convenience init(window: Int = LiveServer.window, first: Int = 0, longer: Int? = nil, forgets: Bool = false) throws {
        try self.init(clips: TestMedia.directory, window: window, first: first, longer: longer, forgets: forgets)
    }
}
#endif
