import TachiaiCore

/// The watch's feeds as their routes move them.
extension Watch: RoutedFeeds {
    func startRoutes(_ routes: ViewerRoutes) async {
        await routes.start(self)
        guard active else { return }
        for side in selected where feeds[side]?.failure == nil && feeds[side]?.session == nil { prepare(side) }
        changed?()
    }

    func fail(_ sides: [FeedSide], with failure: FeedFailure) {
        for side in sides {
            // The engine's failure replaces the feed's own.
            feeds[side]?.failure = nil
            fail(side, failure, byRoutes: true)
        }
    }

    func retire(_ sides: [FeedSide]) async -> Bool {
        fail(sides.filter { feeds[$0]?.failure?.reason != .routeSwitching }, with: .reason(.routeSwitching))
        var confirmed = true
        for side in sides {
            if let closing = feeds[side]?.closing, await !closing.value { confirmed = false }
        }
        return confirmed
    }

    func reopen(_ sides: [FeedSide], _ retry: RetryKind) {
        for side in sides where feeds[side]?.failure != nil { self.retry(side, origin: .user) }
    }

    func announce(_ text: String) { announced?(text) }

    func stop(_ reason: ViewerStop) { ended?(viewerStopNotice(stop: reason, playbackRetiring: false)) }

    /// The Status panel's line for the feed's route.
    func routeLine(_ side: FeedSide) -> RouteStatusLine? {
        guard let routes else {
            return routeStatusLine(route: .systemNetwork, switching: false, exhausted: false, trying: nil)
        }
        return routes.lines(side).status
    }
}
