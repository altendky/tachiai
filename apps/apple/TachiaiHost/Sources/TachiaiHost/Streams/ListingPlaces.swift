import Observation

/// Where one step of a provider's page is scrolled to as its listing changes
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
        public init(_ streams: StreamManagement, listing: Int64) {
            self.init(streams: ObjectIdentifier(streams), privacy: streams.privacy, listing: listing)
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
    /// The listing a tab replaced the shown one with, in place.
    @ObservationIgnored private var tabbed: Int64?

    /// The page starts at the controls, not at its top.
    @ObservationIgnored private let atControls: Bool

    /// `step` is the page's; one opened from a listing starts at the controls.
    public init(step: Int = 0) { atControls = step > 0 }

    /// The page still has to go to `place`.
    public var pending: Bool { target != nil }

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
        guard let before else {
            if atControls { go(to: now) }
            return
        }
        let at = target ?? offset
        if now != before, at >= before - 1 { go(to: at + now - before) }
    }

    /// Another tab's listing replaces the shown one in place.
    public func select(tab: String, in streams: StreamManagement) {
        replace(in: streams) { streams.select(tab: tab) }
    }

    /// So does another of a parent's groups.
    public func select(group: String, in streams: StreamManagement) {
        replace(in: streams) { streams.select(group: group) }
    }

    private func replace(in streams: StreamManagement, _ select: () -> Void) {
        let before = streams.shown.id
        select()
        if streams.shown.id != before { tabbed = streams.shown.id }
    }

    /// `now` is shown. A listing starts at the controls. A link's stream, a
    /// new reading of the page or changed access shows the page from its top.
    public func show(_ now: Shown?) {
        let before = shown
        shown = now
        guard let now, let before, now.streams == before.streams, now.privacy == before.privacy else {
            tabbed = nil
            if now == nil { controls = nil } else { go(to: before == nil && atControls ? controls ?? 0 : 0) }
            return
        }
        guard now.listing != before.listing else { return }
        if tabbed == now.listing {
            go(to: offset)
        } else if let controls {
            go(to: controls)
        }
        tabbed = nil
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
