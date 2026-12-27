import Foundation
import TachiaiCore

/// What one Twitch feed may request (Android's `TwitchMediaScope`): a live
/// feed the core's media families; a replay also the storage directories its
/// own playlists named (#1658), so each playlist is read here before anything
/// it names is asked for. One for each feed, never shared.
final class TwitchMediaScope: @unchecked Sendable {
    private let replay: Bool
    private let lock = NSLock()
    private var places: [String] = []

    init(_ kind: FeedPlaybackKind) { replay = kind == .replay }

    func admits(_ address: URL) -> Bool {
        guard replay else { return twitchMediaAdmitted(kind: .live, url: address.absoluteString) }
        return lock.withLock { twitchReplayMediaAdmitted(url: address.absoluteString, places: places) }
    }

    func read(_ playlist: URL, _ text: String) {
        guard replay else { return }
        lock.withLock { places = twitchReplayPlaces(places: places, playlistUrl: playlist.absoluteString, text: text) }
    }
}
