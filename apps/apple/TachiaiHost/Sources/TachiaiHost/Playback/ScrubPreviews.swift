import Foundation
import TachiaiCore

/// A replay's seek previews: sheets of small pictures in order.
public protocol ScrubPreviewSource: Sendable {
    /// How the sheets are laid out; nil when there are none, or none now.
    func layout() async -> ScrubSheetGeometry?
    /// One sheet's image file.
    func sheet(_ index: Int) async -> Data?
}

/// A decoded sheet.
public protocol ScrubSheet: AnyObject, Sendable {
    /// In pixels.
    var width: Int { get }
    var height: Int { get }
    /// The memory it takes.
    var bytes: Int { get }
}

/// The picture at a scrub's pending position: its place in a sheet.
public struct ScrubPreview: Equatable, Sendable {
    public let sheet: any ScrubSheet
    public let bounds: ScrubTileBounds

    public static func == (a: ScrubPreview, b: ScrubPreview) -> Bool { a.sheet === b.sheet && a.bounds == b.bounds }
}

/// Fetches preview sheets while scrubbing (Android's `ScrubPreviewLoader`):
/// the pending position's sheet first, then its neighbours one at a time.
/// Decoded sheets stay in a small memory cache; nothing is written to disk. A
/// failure only means no picture, and the next scrub may try again. The layout
/// of the sheets, which to fetch and the limits are the core's.
@MainActor
public final class ScrubPreviewLoader {
    /// Decodes a sheet of at most so many pixels each way.
    public typealias Decode = @Sendable (Data, Int) -> (any ScrubSheet)?

    private struct Key: Hashable {
        let side: FeedSide
        let index: Int32
    }

    private struct Target {
        let side: FeedSide
        let positionMs: Int64
        let durationMs: Int64
    }

    /// Told the pending position's picture, or nil while there is none.
    var changed: ((ScrubPreview?) -> Void)?

    private let sources: [FeedSide: any ScrubPreviewSource]
    private let decode: Decode
    private let limits = scrubPreviewLimits()
    private var layouts: [FeedSide: ScrubSheetGeometry] = [:]
    private var unavailable: Set<FeedSide> = []
    private var resolving: Set<FeedSide> = []
    /// The decoded sheets, the last used last.
    private var sheets: [(key: Key, sheet: any ScrubSheet)] = []
    private var failed: Set<Key> = []
    private var loading: Set<Key> = []
    private var target: Target?

    public init(_ sources: [FeedSide: any ScrubPreviewSource], decode: @escaping Decode) {
        self.sources = sources
        self.decode = decode
    }

    func request(_ side: FeedSide, positionMs: Int64, durationMs: Int64) {
        target = Target(side: side, positionMs: positionMs, durationMs: durationMs)
        changed?(picture())
        fetch()
    }

    /// The scrub ended: nothing more is fetched for it.
    func stop() {
        target = nil
        unavailable = []
        failed = []
        changed?(nil)
    }

    /// The viewer ended: everything is forgotten.
    func clear() {
        stop()
        layouts = [:]
        sheets = []
    }

    /// The target's picture, when its sheet is here.
    private func picture() -> ScrubPreview? {
        guard let target, let layout = layouts[target.side],
            let cell = scrubTileAt(geometry: layout, positionMs: target.positionMs, durationMs: target.durationMs),
            let at = sheets.firstIndex(where: { $0.key == Key(side: target.side, index: cell.sheet) })
        else { return nil }
        let used = sheets.remove(at: at)
        sheets.append(used)
        return scrubTileBounds(
            geometry: layout, column: cell.column, row: cell.row, imageWidth: Int32(used.sheet.width),
            imageHeight: Int32(used.sheet.height)
        ).map { ScrubPreview(sheet: used.sheet, bounds: $0) }
    }

    private func fetch() {
        guard let target, let source = sources[target.side] else { return }
        let side = target.side
        guard let layout = layouts[side] else {
            guard !unavailable.contains(side), resolving.insert(side).inserted else { return }
            Task { [weak self] in
                let found = await source.layout()
                self?.resolved(side, found)
            }
            return
        }
        let wanted = scrubSheetsToFetch(geometry: layout, positionMs: target.positionMs, durationMs: target.durationMs)
            .map { Key(side: side, index: $0) }
        guard let next = wanted.first(where: { key in !failed.contains(key) && !sheets.contains { $0.key == key } }),
            // A neighbour waits, so that a new target can start beside it.
            loading.count < (next == wanted.first ? Int(limits.workers) : 1), loading.insert(next).inserted
        else { return }
        let (decode, largest) = (decode, Int(limits.maxSheetPixels))
        Task { [weak self] in
            let sheet = await Self.load(source, Int(next.index), largest, decode)
            self?.loaded(next, sheet)
        }
    }

    /// Decodes off the main actor.
    private nonisolated static func load(
        _ source: any ScrubPreviewSource, _ index: Int, _ largest: Int, _ decode: Decode
    ) async -> (any ScrubSheet)? {
        await source.sheet(index).flatMap { decode($0, largest) }
    }

    private func resolved(_ side: FeedSide, _ layout: ScrubSheetGeometry?) {
        resolving.remove(side)
        if let layout, scrubSheetGeometryValid(geometry: layout) { layouts[side] = layout } else { unavailable.insert(side) }
        fetch()
    }

    private func loaded(_ key: Key, _ sheet: (any ScrubSheet)?) {
        loading.remove(key)
        if let sheet, sheet.bytes <= Int(limits.cacheBytes) {
            sheets.append((key, sheet))
            while sheets.reduce(0, { $0 + $1.sheet.bytes }) > Int(limits.cacheBytes) { sheets.removeFirst() }
            if let picture = picture() { changed?(picture) }
        } else {
            failed.insert(key)
        }
        fetch()
    }
}

extension ChosenStreams {
    /// Each feed's previews from `source`.
    public func previews(_ source: (ChosenStream) -> (any ScrubPreviewSource)?) -> [FeedSide: any ScrubPreviewSource] {
        var found: [FeedSide: any ScrubPreviewSource] = [:]
        for side in FeedSide.both { found[side] = self[side].flatMap(source) }
        return found
    }
}
