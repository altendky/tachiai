import Foundation
import TachiaiCore

/// The licence notices the app ships (#879). Reading them leaves the caller's
/// actor: the tree has many directories.
public struct LicenseNotices: Sendable {
    // The core's Rust dependencies' and Tachiai's own, where Android ships them.
    private static let root = "tachiai-core-licenses"

    private let resources: URL

    /// `resources` is the folder holding the notice tree: the app's resources.
    public init(resources: URL) {
        self.resources = resources
    }

    /// Every shipped notice, labelled, grouped and ordered by the shared core.
    public func groups() async throws -> [LicenseGroup] {
        let tree = resources.appendingPathComponent(Self.root)
        let files = try FileManager.default.subpathsOfDirectory(atPath: tree.path).filter { path in
            var directory: ObjCBool = false
            return FileManager.default.fileExists(atPath: tree.appendingPathComponent(path).path, isDirectory: &directory)
                && !directory.boolValue
        }
        return licenseGroups(files: files.map { licenseFile(path: "\(Self.root)/\($0)") })
    }

    /// One notice's UTF-8 text, verbatim; malformed bytes become replacement
    /// characters.
    public func text(of path: String) async throws -> String {
        String(decoding: try Data(contentsOf: resources.appendingPathComponent(path)), as: UTF8.self)
    }
}
