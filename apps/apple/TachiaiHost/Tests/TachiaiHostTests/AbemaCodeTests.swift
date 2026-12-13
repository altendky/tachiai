import CryptoKit
import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// ABEMA's public code is used only as the core knows it. No request reaches
/// ABEMA.
final class AbemaCodeTests: XCTestCase {
    func testUnknownCodeIsNeitherKeptNorUsed() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let abema = FakeAbema()
        await abema.set(channels: AbemaPublicAnswer(status: 200, contentType: "text/javascript", body: Data("changed".utf8)))
        let bundles = AbemaBundles(directory: directory, connection: abema)
        do {
            _ = try await bundles.code()
            XCTFail("the code was used")
        } catch {}
        let asked = Set(await abema.publicRequests.map(\.url))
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
            try Data("changed".utf8).write(to: directory.appending(path: "application-\(bundle.sha256).js"))
        }
        let abema = FakeAbema()
        let bundles = AbemaBundles(directory: directory, connection: abema)
        do {
            _ = try await bundles.code()
            XCTFail("the code was used")
        } catch {}
        let asked = await abema.publicRequests
        XCTAssertFalse(asked.isEmpty)
    }
}
