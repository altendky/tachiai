import Foundation
import TachiaiCore
import TachiaiHost

/// What Watch opens the viewer with: the streams chosen for the feeds, and
/// what plays each of them.
@MainActor
struct Viewing {
    let streams: ChosenStreams
    let open: @MainActor (ChosenStream, _ asksStart: Bool) -> any FeedSession
    /// Where a replay's seek previews come from, if it has any.
    var previews: (ChosenStream) -> (any ScrubPreviewSource)? = { _ in nil }
    /// What tries the providers' routes before the viewer opens and moves its
    /// feeds between them; nil where no provider is asked.
    var routes: ViewerRoutes?
    /// A live ABEMA channel's airing programmes, for the glossary of text in
    /// its video (#1752).
    var airing: (@Sendable (ChosenStream, Int64) async -> [GlossaryProgram]?)?
    private let start = ContinuousClock.now
    /// Why feeds failed and how they played, for a developer to read.
    static let journals = Journals(directory: .applicationSupportDirectory.appending(path: "diagnostics"))

    /// The streams chosen on the streams screen.
    static func chosen(
        _ streams: ChosenStreams, access: TwitchAccounts, abema: AbemaPlayback, routes: ProviderRoutes
    ) -> Viewing {
        #if DEBUG
        if let path = testAccounts { return playing(path, for: streams, abema: abema) }
        #endif
        return providers(streams, access: access, abema: abema, routes: routes)
    }

    /// Twitch streams, with the tokens of the accounts connected in Providers,
    /// and ABEMA's free episodes and channels, with the account connected in
    /// Providers or as a guest, with every request on the provider's route.
    static func providers(
        _ streams: ChosenStreams, access: TwitchAccounts, abema: AbemaPlayback, routes: ProviderRoutes
    ) -> Viewing {
        let routes = routes.separate()
        let twitch = TwitchPlayback(access: access, exchange: { RoutedTwitch($0, routes: routes) })
        let joint = JointStart()
        var viewing = Viewing(
            streams: streams,
            open: { stream, asksStart in
                if stream.isAbema {
                    return MediaFeedSession(
                        resolve: { () async throws(FeedRefusal) in try await abema.media(for: stream) },
                        authorized: { await abema.available(stream) }, accountLost: { await abema.accountLost(stream) },
                        makePlayer: { AVFeedPlayer($0, joint: joint, display: Orientation.display) })
                }
                return MediaFeedSession(
                    resolve: { () async throws(FeedRefusal) in
                        try await routes.playback(stream.instance, service: stream.service) { () async throws(FeedRefusal) in
                            try await twitch.media(for: stream, asksStart: asksStart)
                        }
                    },
                    authorized: { await twitch.connected(stream) }, makePlayer: { AVFeedPlayer($0, joint: joint, display: Orientation.display) })
            },
            previews: { stream in
                let files = RoutedFiles(stream.instance, routes: routes)
                if stream.isAbema { return AbemaScrubPreviews(stream, playback: abema, files: files) }
                return TwitchScrubPreviews(stream, exchange: RoutedTwitch(stream.instance, routes: routes), files: files)
            })
        viewing.airing = { stream, now in await abema.airing(stream, nowEpochMs: now) }
        // Each provider's account is read on the routes it is tried on.
        let abemaInstances = Set([streams.a, streams.b].compactMap { $0 }.filter(\.isAbema).map(\.instance))
        viewing.routes = ViewerRoutes(streams, routes: routes, nowMs: viewing.clock) { instance in
            if abemaInstances.contains(instance) { return await abema.startup(instance) }
            return await access.startup(instance)
        }
        return viewing
    }

    private var clock: () -> Int64 { { [start] in Int64((ContinuousClock.now - start) / .milliseconds(1)) } }

    /// Its viewer, which ends by giving `finished` the line the streams screen
    /// shows. `memory` keeps the pair's offset and the replays' positions, and
    /// `recovery` holds the next viewer until this one ended.
    func viewer(
        memory: any ViewingMemory, recovery: PlaybackRecovery, translation: ProviderTextTranslation? = nil,
        finished: @escaping (String?) -> Void
    ) -> ViewerModel {
        let watch = Watch(
            streams, audio: DeviceAudio(), memory: memory, routes: routes, recovery: recovery,
            diagnostics: WatchDiagnostics(Self.journals), nowMs: clock, open: open)
        watch.translation = translation
        // Translate text in video's defaults as last saved (#664).
        translation?.refresh()
        #if os(tvOS)
        let television = true
        #else
        let television = false
        #endif
        let model = ViewerModel(
            watch, turns: Orientation.turns, television: television,
            previews: ScrubPreviewLoader(streams.previews(previews), decode: { ScrubSheetImage($0, largest: $1) }), nowMs: clock)
        model.finished = finished
        model.frameTextAiring = airing
        model.media = DeviceMediaControls()
        return model
    }
}

#if DEBUG
extension Viewing {
    /// The two feeds a UI test asks for with `-test-viewer <path>`, both
    /// playing the replay at that path.
    static let test = UserDefaults.standard.string(forKey: "test-viewer").map { path in
        func stream(_ title: String, video: String) -> ChosenStream {
            ChosenStream(
                instance: "test", provider: providerDisplayNames(name: "Twitch", service: .twitch), title: title,
                feed: PickerFeed(
                    stream: 0, resource: CatalogResourceKey(provider: "twitch", kind: "video", identity: video, intent: "VIDEO"),
                    playback: .twitchVideo, kind: .replay, collection: nil, episodeTitle: nil))
        }
        return playing(path, for: ChosenStreams(a: stream("Test A", video: "1"), b: stream("Test B", video: "2"))!)
    }

    /// The replay that stands in for every stream when a UI test asks for
    /// accounts that reach no provider, with `-test-accounts <path>`.
    static let testAccounts = UserDefaults.standard.string(forKey: "test-accounts")

    /// An ABEMA episode is first prepared as the app does, with answers made up
    /// in `ProviderPages.test`.
    private static func playing(_ path: String, for streams: ChosenStreams, abema: AbemaPlayback? = nil) -> Viewing {
        let joint = JointStart()
        return Viewing(streams: streams) { stream, _ in
            MediaFeedSession(
                resolve: { () async throws(FeedRefusal) in
                    if stream.isAbema { try await abema?.prepareOnly(stream) }
                    return FeedMedia(address: URL(filePath: path), kind: .replay)
                },
                authorized: { true }, makePlayer: { AVFeedPlayer($0, joint: joint, display: Orientation.display) })
        }
    }
}
#endif
