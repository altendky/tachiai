import TachiaiCore

/// A feed that can start together with another.
@MainActor
protocol JointFeed: AnyObject {
    /// The host's clock in seconds, which every feed on a device shares.
    var hostNowS: Double { get }
    /// Whether it still waits for this start.
    func awaits(_ start: Int) -> Bool
    /// Loads what it starts with; whether it did. Ends early once its task is
    /// cancelled and `cancelPreroll` was called.
    func preroll() async -> Bool
    func cancelPreroll()
    /// Plays from that time on the host's clock, or as soon as it can.
    func start(atS: Double?)
    /// Tells the viewer that it started.
    func started()
}

/// Starts feeds at one moment that are told to play in the same turn (#1637).
/// An AVPlayer told to play starts when it is ready to, up to 0.4 s later than
/// another, although both were held exactly as far apart as they should play.
///
/// The feeds load what they need first and then get one time on the host's
/// clock. If one cannot in time, each starts by itself.
@MainActor
public final class JointStart {
    /// From giving the feeds their time until it comes.
    private static let leadS = 0.05

    private var asked: [(feed: any JointFeed, start: Int)] = []

    public init() {}

    /// Starts the feed soon, unless it is told otherwise before.
    func ask(_ feed: any JointFeed, start: Int) {
        if asked.isEmpty { Task { await go() } }
        asked.append((feed, start))
    }

    private func go() async {
        let starts = asked
        asked = []
        let ready = starts.count > 1 ? await prepared(starts.map(\.feed)) : false
        let left = starts.filter { $0.feed.awaits($0.start) }
        let time = ready && left.count == starts.count ? left[0].feed.hostNowS + Self.leadS : nil
        // All have their time before the viewer, which may take long, hears of
        // the first.
        for (feed, _) in left { feed.start(atS: time) }
        for (feed, _) in left { feed.started() }
    }

    /// Whether every feed has loaded what it starts with.
    private func prepared(_ feeds: [any JointFeed]) async -> Bool {
        let prerolls = feeds.map { feed in Task { await feed.preroll() } }
        let patience = Task {
            try await Task.sleep(for: .milliseconds(playbackLimits().jointStartMs))
            prerolls.forEach { $0.cancel() }
            feeds.forEach { $0.cancelPreroll() }
        }
        defer { patience.cancel() }
        var ready = true
        for preroll in prerolls where await !preroll.value { ready = false }
        return ready
    }
}
