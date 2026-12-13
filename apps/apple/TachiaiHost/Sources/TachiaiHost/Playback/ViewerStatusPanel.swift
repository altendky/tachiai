import TachiaiCore

/// The viewer's Status panel: the play status, the requested adjustment, and
/// each feed's route and quality, in the core's words.
extension ViewerModel {
    public struct Status: Equatable, Sendable {
        public let details: String
        public let spoken: String
        public let note: String

        /// What Copy copies: all the panel shows.
        public var copied: String { "\(details)\n\(note)" }
    }

    func shownStatus() -> Status {
        let pair = watch.pair
        // Every feed uses the device's own network until there are routes
        // (#1607).
        let route = routeStatusLine(route: .systemNetwork, switching: false, exhausted: false, trying: nil)
        let details = viewerStatusDetailsText(
            details: ViewerStatusDetails(
                volumeFailed: watch.volumeFailed, status: watch.status,
                adjustment: pairAdjustment(
                    paired: pair != nil, valid: pair?.requestedValid == true, requestedMs: pair?.requestedMs ?? 0),
                routes: sides.compactMap { side in
                    route.map { ViewerFeedText(side: side, text: routeStatusLineText(line: $0).render()) }
                },
                quality: sides.compactMap { side in
                    watch.transport.players[side]?.quality.map {
                        ViewerFeedText(side: side, text: qualityDetailsText(details: qualityDetails(input: $0)).render())
                    }
                })
        ).render()
        return Status(
            details: details, spoken: viewerText(line: .statusDescription(details: details)).render(),
            note: viewerText(line: .statusNote).render())
    }
}
