import Observation

/// Where a provider's page is scrolled to as Find streams' listing changes
/// (Android's `DiscoveryListPosition` and `DiscoveryTabTransition`). The page
/// reports its measures, in points from its top, and goes to `place` whenever
/// `moves` changes.
@MainActor
@Observable
public final class ListingPlaces {
    /// The shown listing, of one reading of the page.
    public struct Shown: Equatable {
        let streams: ObjectIdentifier
        let privacy: Int64
        let listing: Int64

        @MainActor
        public init(_ streams: StreamManagement) {
            self.init(streams: ObjectIdentifier(streams), privacy: streams.privacy, listing: streams.listing)
        }

        init(streams: ObjectIdentifier, privacy: Int64, listing: Int64) {
            self.streams = streams
            self.privacy = privacy
            self.listing = listing
        }
    }

    public private(set) var place = 0.0
    public private(set) var moves = 0
    /// A changed listing keeps its place however short it is: the page is as
    /// tall as that needs, and no taller once the user scrolls back up.
    private var floor: Double?

    @ObservationIgnored private var offset = 0.0
    /// Where Find streams' controls begin.
    @ObservationIgnored private var controls: Double?
    /// The page is on its way there.
    @ObservationIgnored private var target: Double?
    @ObservationIgnored private var shown: Shown?
    /// The listings left, and where the controls were then.
    @ObservationIgnored private var left: [Int64: (offset: Double, controls: Double?)] = [:]
    /// The listing a tab replaced the shown one with, in place.
    @ObservationIgnored private var tabbed: Int64?

    public init() {}

    /// The page's least height on a screen that shows `height` of it.
    public func leastHeight(_ height: Double) -> Double? { floor.map { $0 + height } }

    public func scrolled(to offset: Double) {
        self.offset = offset
        if let target {
            if abs(offset - target) < 1 { self.target = nil }
        } else if let floor, offset < floor {
            self.floor = offset > 0 ? offset : nil
        }
    }

    /// The controls begin at `now`. What is above them grows as a stream is
    /// added: the rows the user sees stay where they are.
    public func controls(at now: Double) {
        let before = controls
        controls = now
        if let before, now != before, target == nil, offset >= before - 1 { go(to: offset + now - before) }
    }

    /// Another tab's listing replaces the shown one in place.
    public func select(tab: String, in streams: StreamManagement) {
        let before = streams.listing
        streams.select(tab: tab)
        if streams.listing != before { tabbed = streams.listing }
    }

    /// `now` is shown. A listing starts at the controls, and one returned to
    /// is where it was left. A link's stream, a new reading of the page or
    /// changed access shows the page from its top.
    public func show(_ now: Shown?) {
        let before = shown
        shown = now
        guard let now, let before, now.streams == before.streams, now.privacy == before.privacy else {
            left = [:]
            tabbed = nil
            if now == nil { controls = nil } else { go(to: 0) }
            return
        }
        guard now.listing != before.listing else { return }
        left[before.listing] = (offset, controls)
        let place = left.removeValue(forKey: now.listing)
        if tabbed == now.listing {
            go(to: offset)
        } else if let place {
            go(to: place.offset + shift(since: place))
        } else if let controls {
            go(to: controls)
        }
        tabbed = nil
    }

    /// How far the controls moved, when the place is below their beginning.
    private func shift(since place: (offset: Double, controls: Double?)) -> Double {
        guard let before = place.controls, let controls, place.offset >= before - 1 else { return 0 }
        return controls - before
    }

    private func go(to place: Double) {
        floor = place > 0 ? place : nil
        target = nil
        guard abs(place - offset) >= 1 else { return }
        target = place
        self.place = place
        moves += 1
    }
}
