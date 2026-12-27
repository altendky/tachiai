import CryptoKit
import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Answers with a file of the right size and kind, and the wrong content.
private actor Lookalikes: AbemaConnecting {
    static func file(_ bundle: AbemaPublicBundle) -> Data { Data(repeating: 0x20, count: Int(bundle.size)) }

    private(set) var asked: [String] = []

    func get(_ request: AbemaPublicRequest, through path: RoutePath) async throws -> AbemaPublicAnswer {
        asked.append(request.url)
        return AbemaPublicAnswer(
            status: 200, contentType: "text/javascript",
            body: abemaPublicBundles().first { $0.url == request.url }.map(Self.file))
    }
}

/// ABEMA's public code is used only as the core knows it. No request reaches
/// ABEMA.
final class AbemaCodeTests: XCTestCase {
    func testUnknownCodeOfTheRightSizeIsNeitherKeptNorUsed() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let connection = Lookalikes()
        let bundles = AbemaBundles(directory: directory, connection: connection)
        do {
            _ = try await bundles.code(through: .system)
            XCTFail("the code was used")
        } catch {}
        let asked = Set(await connection.asked)
        let known = Dictionary(uniqueKeysWithValues: abemaPublicBundles().map { ($0.role, $0.url) })
        XCTAssertFalse(asked.isEmpty)
        XCTAssertTrue(asked.isSubset(of: ["application", "support", "legacy", "utilities"].compactMap { known[$0] }))
        XCTAssertEqual((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [], [])
    }

    func testAChangedFileIsReadAgain() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for bundle in abemaPublicBundles() {
            try Lookalikes.file(bundle).write(to: directory.appending(path: "application-\(bundle.sha256).js"))
        }
        let connection = Lookalikes()
        let bundles = AbemaBundles(directory: directory, connection: connection)
        do {
            _ = try await bundles.code(through: .system)
            XCTFail("the code was used")
        } catch {}
        let asked = await connection.asked
        XCTAssertFalse(asked.isEmpty)
    }
}
