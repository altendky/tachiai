import Foundation
import TachiaiCore
import TachiaiHost
import XCTest

final class LicenseNoticesTests: XCTestCase {
    private var resources: URL!

    override func setUp() {
        resources = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: resources)
    }

    private func ship(_ path: String, _ content: Data) throws {
        let file = resources.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try content.write(to: file)
    }

    func testEveryShippedFileIsListed() async throws {
        try ship("tachiai-core-licenses/tachiai/LICENSE-MIT", Data())
        try ship("tachiai-core-licenses/rust/b-1.0.0/LICENSE", Data())
        try ship("tachiai-core-licenses/rust/a-1.0.0/nested/COPYING", Data())
        try ship("routebridge-licenses/WIREGUARD-MIT.txt", Data())
        try ship("elsewhere/LICENSE", Data())
        let groups = try await LicenseNotices(resources: resources).groups()
        XCTAssertEqual(groups.map(\.name), ["routebridge-licenses", "tachiai-core-licenses"])
        XCTAssertEqual(groups.first?.files.map(\.path), ["routebridge-licenses/WIREGUARD-MIT.txt"])
        XCTAssertEqual(groups.last?.files.map(\.label),
            ["rust/a-1.0.0/nested/COPYING", "rust/b-1.0.0/LICENSE", "tachiai/LICENSE-MIT"])
        XCTAssertEqual(groups.last?.files.last?.path, "tachiai-core-licenses/tachiai/LICENSE-MIT")
    }

    func testANoticeIsReadVerbatim() async throws {
        try ship("tachiai-core-licenses/NOTICE", Data("Ünicode  \n\n\ttext ".utf8) + Data([0xff]))
        let text = try await LicenseNotices(resources: resources).text(of: "tachiai-core-licenses/NOTICE")
        XCTAssertEqual(text, "Ünicode  \n\n\ttext \u{FFFD}")
    }

    func testMissingNoticesAreAnError() async {
        let notices = LicenseNotices(resources: resources)
        do {
            _ = try await notices.groups()
            XCTFail("listed notices that are not there")
        } catch {}
        do {
            _ = try await notices.text(of: "tachiai-core-licenses/NOTICE")
            XCTFail("read a notice that is not there")
        } catch {}
    }
}
