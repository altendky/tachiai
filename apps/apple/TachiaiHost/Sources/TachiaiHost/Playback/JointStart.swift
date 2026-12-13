#if canImport(AVFoundation)
import AVFoundation

/// Starts feeds at one moment that are told to play in the same turn (#1637).
/// An AVPlayer told to play starts when it is ready to, up to 0.4 s later than
/// another, although both were held exactly as far apart as they should play.
///
/// The feeds load what they need first and then get one time on the host's
/// clock. If one cannot in time, each starts by itself.
@MainActor
public final class JointStart {
    /// From giving the feeds their time until it comes.
    private static let lead = CMTime(value: 50, timescale: 1_000)
    private static let patience = Duration.seconds(1)

    private var asked: [(feed: AVFeedPlayer, start: Int)] = []

    public init() {}

    /// Starts the feed soon, unless it is told otherwise before.
    func ask(_ feed: AVFeedPlayer, start: Int) {
        if asked.isEmpty { Task { await go() } }
        asked.append((feed, start))
    }

    private func go() async {
        let starts = asked
        asked = []
        let ready = starts.count > 1 ? await prepared(starts.map(\.feed)) : false
        let left = starts.filter { $0.feed.awaits($0.start) }
        let time = ready && left.count == starts.count ? CMClock.hostTimeClock.time + Self.lead : nil
        for (feed, _) in left { feed.start(at: time) }
    }

    /// Whether every feed has loaded what it starts with.
    private func prepared(_ feeds: [AVFeedPlayer]) async -> Bool {
        let patience = Task {
            try await Task.sleep(for: Self.patience)
            feeds.forEach { $0.cancelPreroll() }
        }
        defer { patience.cancel() }
        var ready = true
        for preroll in feeds.map({ feed in Task { await feed.preroll() } }) {
            if await !preroll.value { ready = false }
        }
        return ready
    }
}
#endif
