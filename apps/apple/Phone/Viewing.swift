import Foundation
import TachiaiCore
import TachiaiHost

/// What Watch opens the viewer with: the streams chosen for the feeds, and
/// what plays each of them.
@MainActor
struct Viewing {
    let streams: ChosenStreams
    let open: @MainActor (ChosenStream) -> any FeedSession
    /// Where a replay's seek previews come from, if it has any.
    var previews: (ChosenStream) -> (any ScrubPreviewSource)? = { _ in nil }
    /// Where the pair's offset and the replays' positions are kept.
    var memory: (any ViewingMemory)?

    /// Twitch streams, with the tokens of the accounts connected in Providers.
    static func twitch(_ streams: ChosenStreams, access: any TwitchAccess, memory: any ViewingMemory) -> Viewing {
        let twitch = TwitchPlayback(access: access, exchange: TwitchConnection())
        return Viewing(
            streams: streams,
            open: { stream in
                MediaFeedSession(
                    resolve: { () async throws(FeedRefusal) in try await twitch.media(for: stream) },
                    authorized: { await twitch.connected(stream) }, makePlayer: AVFeedPlayer.init)
            }, previews: { TwitchScrubPreviews($0, exchange: TwitchConnection(), files: PublicDownloads()) },
            memory: memory)
    }

    /// Its viewer, which ends by giving `finished` the line the streams screen
    /// shows.
    func viewer(finished: @escaping (String?) -> Void) -> ViewerModel {
        let start = ContinuousClock.now
        let clock: () -> Int64 = { Int64((ContinuousClock.now - start) / .milliseconds(1)) }
        let model = ViewerModel(
            Watch(streams, audio: DeviceAudio(), memory: memory, nowMs: clock, open: open), turns: Orientation.turns,
            previews: ScrubPreviewLoader(streams.previews(previews), decode: { ScrubSheetImage($0, largest: $1) }), nowMs: clock)
        model.finished = finished
        return model
    }
}

#if DEBUG
extension Viewing {
    /// The two feeds a UI test asks for with `-test-viewer <path>`, both
    /// playing the replay at that path.
    static let test = UserDefaults.standard.string(forKey: "test-viewer").map { path in
        func stream(_ title: String) -> ChosenStream {
            ChosenStream(
                instance: "test", provider: providerDisplayNames(name: "Twitch", service: .twitch), title: title,
                feed: PickerFeed(
                    stream: 0, resource: CatalogResourceKey(provider: "twitch", kind: "video", identity: "1", intent: "VIDEO"),
                    playback: .twitchVideo, kind: .replay, collection: nil, episodeTitle: nil))
        }
        return Viewing(streams: ChosenStreams(a: stream("Test A"), b: stream("Test B"))!) { _ in
            MediaFeedSession(
                resolve: { () async throws(FeedRefusal) in FeedMedia(address: URL(filePath: path), kind: .replay) },
                authorized: { true }, makePlayer: AVFeedPlayer.init)
        }
    }
}
#endif
