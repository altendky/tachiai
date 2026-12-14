import Foundation
import TachiaiHost
import XCTest

final class RowDragTests: XCTestCase {
    private let heights: [String: CGFloat] = ["a": 72, "b": 100, "c": 72]

    private func drag(_ id: String) throws -> RowDrag {
        try XCTUnwrap(RowDrag(id, in: ["a", "b", "c"], heights: heights))
    }

    func testARowChangesPlacesPastTheOthersMiddle() throws {
        var drag = try drag("a")
        XCTAssertEqual(drag.offset, 0)
        // b's middle is 86 below a's.
        drag.move(86)
        XCTAssertEqual(drag.order, ["a", "b", "c"])
        XCTAssertEqual(drag.offset, 86)
        XCTAssertEqual(drag.steps, 0)
        drag.move(87)
        XCTAssertEqual(drag.order, ["b", "a", "c"])
        // The row stays under the finger: its place moved down by b's height.
        XCTAssertEqual(drag.offset, -13)
        XCTAssertEqual(drag.steps, 1)
        drag.move(86)
        XCTAssertEqual(drag.order, ["b", "a", "c"])
        drag.move(0)
        XCTAssertEqual(drag.order, ["a", "b", "c"])
        XCTAssertEqual(drag.offset, 0)
    }

    func testAFastDragPassesSeveralRows() throws {
        var drag = try drag("a")
        drag.move(1_000)
        XCTAssertEqual(drag.order, ["b", "c", "a"])
        XCTAssertEqual(drag.steps, 2)
        drag.move(-1_000)
        XCTAssertEqual(drag.order, ["a", "b", "c"])
        XCTAssertEqual(drag.offset, -1_000)
        XCTAssertEqual(drag.steps, 0)
        var last = try self.drag("c")
        last.move(-1_000)
        XCTAssertEqual(last.order, ["c", "a", "b"])
        XCTAssertEqual(last.steps, -2)
    }

    func testADroppedRowIsInItsPlace() throws {
        var drag = try drag("a")
        drag.move(100)
        XCTAssertFalse(drag.dropped)
        XCTAssertEqual(drag.offset, 0)
        drag.move(110)
        XCTAssertEqual(drag.offset, 10)
        drag.drop()
        XCTAssertTrue(drag.dropped)
        XCTAssertEqual(drag.offset, 0)
        XCTAssertEqual(drag.order, ["b", "a", "c"])
    }

    func testOnlyAKnownRowIsDragged() {
        XCTAssertNil(RowDrag("d", in: ["a", "b", "c"], heights: heights))
        XCTAssertNil(RowDrag("a", in: ["a", "d"], heights: heights))
    }
}
