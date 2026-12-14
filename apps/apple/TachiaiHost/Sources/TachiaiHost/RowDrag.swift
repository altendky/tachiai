import Foundation

/// A row being dragged to another place in its list (Android's
/// `ConfiguredStreamDrag`). The order is only a preview until it is dropped.
public struct RowDrag: Equatable, Sendable {
    public let id: String
    public private(set) var order: [String]
    /// The row was dropped and is in its place; its new order is being saved.
    public private(set) var dropped = false
    private let from: Int
    private let heights: [String: CGFloat]
    /// The row's middle when the drag began, from the top of the rows.
    private let start: CGFloat
    private var middle: CGFloat

    /// `heights` are those of the rows `ids`, which follow one another.
    public init?(_ id: String, in ids: [String], heights: [String: CGFloat]) {
        guard let from = ids.firstIndex(of: id), ids.allSatisfy({ heights[$0] != nil }) else { return nil }
        self.id = id
        self.from = from
        self.heights = heights
        order = ids
        start = Self.middles(of: ids, heights)[from]
        middle = start
    }

    /// How far the row is drawn from its place in `order`.
    public var offset: CGFloat { middle - Self.middles(of: order, heights)[index] }

    public mutating func drop() {
        dropped = true
        middle -= offset
    }

    /// How many places the row is from where it began.
    public var steps: Int { index - from }

    private var index: Int { order.firstIndex(of: id) ?? from }

    /// The row is `distance` below where it began. It changes places with the
    /// rows whose middles its own has passed.
    public mutating func move(_ distance: CGFloat) {
        middle = start + distance
        let index = index
        let passed = Self.middles(of: order, heights).enumerated().filter { other, place in
            other > index ? middle > place : other < index && middle < place
        }
        guard let to = passed.min(by: { abs($0.element - middle) < abs($1.element - middle) })?.offset else { return }
        order.insert(order.remove(at: index), at: to)
    }

    private static func middles(of ids: [String], _ heights: [String: CGFloat]) -> [CGFloat] {
        var top: CGFloat = 0
        return ids.map { id in
            let height = heights[id] ?? 0
            defer { top += height }
            return top + height / 2
        }
    }
}
