import Foundation
@testable import TachiaiHost
import XCTest

final class AppGroupTests: XCTestCase {
    private let signed = "group.net.fstab.tachiai.ios"

    func testXtoolsPrefixNamesTheGroupForTheAppAndItsExtensions() {
        for bundle in ["XTL-8AA5LCKM.net.fstab.tachiai.ios", "XTL-8AA5LCKM.net.fstab.tachiai.ios.share"] {
            XCTAssertEqual(AppGroup.candidates(bundle: bundle), ["group.XTL-8AA5LCKM.net.fstab.tachiai.ios", signed])
        }
    }

    func testPlumesignsTeamSuffixNamesTheGroupForTheAppAndItsExtensions() {
        for bundle in ["net.fstab.tachiai.ios.ABCDE12345", "net.fstab.tachiai.ios.ABCDE12345.share"] {
            XCTAssertEqual(AppGroup.candidates(bundle: bundle), ["group.net.fstab.tachiai.ios.ABCDE12345", signed])
        }
    }

    func testAnUnchangedOrOtherIdentifierHasTheSignedGroupOnly() {
        for bundle in [
            nil, "net.fstab.tachiai.ios", "net.fstab.tachiai.ios.share", "net.fstab.tachiai.iosx",
            "XTL-8AA5LCKM.net.fstab.tachiai.tvos", "XTL-.net.fstab.tachiai.ios", "net.fstab.tachiai.ios.abcde12345",
        ] {
            XCTAssertEqual(AppGroup.candidates(bundle: bundle), [signed], String(describing: bundle))
        }
    }

    func testTheFirstGroupWithAContainerIsTheApps() {
        let container = URL(filePath: "/containers/shared")
        let renamed = AppGroup.find(bundle: "XTL-8AA5LCKM.net.fstab.tachiai.ios") { _ in container }
        XCTAssertEqual(renamed?.identifier, "group.XTL-8AA5LCKM.net.fstab.tachiai.ios")
        XCTAssertEqual(renamed?.container, container)
        let unchanged = AppGroup.find(bundle: "XTL-8AA5LCKM.net.fstab.tachiai.ios") { $0 == self.signed ? container : nil }
        XCTAssertEqual(unchanged?.identifier, signed)
        XCTAssertNil(AppGroup.find(bundle: "XTL-8AA5LCKM.net.fstab.tachiai.ios") { _ in nil })
    }
}
