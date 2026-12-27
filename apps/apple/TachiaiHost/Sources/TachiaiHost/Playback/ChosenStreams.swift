import TachiaiCore

/// A stream chosen for a feed, ready to be watched: the core's picker
/// selection (`pickerSelection`) with the names the viewer shows.
public struct ChosenStream: Equatable, Sendable {
    /// The provider instance, whose account the feed plays with.
    public let instance: String
    /// Its display names (the model's `providerDisplayNames`).
    public let provider: ProviderDisplayNames
    /// As supplied; the viewer shows its translation once ready (#643).
    public let title: String
    public let feed: PickerFeed
    /// Its id among the instance's streams, where its settings are saved.
    let id: String?
    /// The title's provider text, or nil when Tachiai made it.
    let titleSource: ProviderTextSource?
    /// The provider of text in its video, with all the stream's names (its
    /// configured title, episode title, resource and collection), which
    /// choose the glossary (#664, #1752); nil where none is known.
    let textSource: ProviderTextSource?

    public init(
        instance: String, provider: ProviderDisplayNames, title: String, feed: PickerFeed, id: String? = nil,
        titleSource: ProviderTextSource? = nil, textSource: ProviderTextSource? = nil
    ) {
        self.id = id
        self.titleSource = titleSource
        self.textSource = textSource
        self.instance = instance
        self.provider = provider
        self.title = title
        self.feed = feed
    }

    var playback: FeedPlaybackKind {
        switch feed.kind {
        case .live: .live
        case .replay: .replay
        }
    }

    public var service: FeedProvider {
        switch feed.playback {
        case .abemaEpisode, .abemaChannel, .abemaSlot: .abema
        case .twitchVideo, .twitchBroadcaster: .twitch
        }
    }

    public var isAbema: Bool { service == .abema }

    /// The feed's label in the viewer: "A · Twitch · Title", with the title
    /// as shown.
    func label(_ side: FeedSide, title shown: String? = nil) -> String {
        viewerFeedLabel(
            feed: side.letter,
            sourceLabel: viewerSourceLabel(primary: provider.primary, provider: provider.service, title: shown ?? title))
    }
}

/// The streams to watch: a pair, or one in either feed.
public struct ChosenStreams: Equatable, Sendable {
    public let a: ChosenStream?
    public let b: ChosenStream?

    /// Nil without any stream.
    public init?(a: ChosenStream?, b: ChosenStream?) {
        guard a != nil || b != nil else { return nil }
        self.a = a
        self.b = b
    }

    subscript(side: FeedSide) -> ChosenStream? { side == .a ? a : b }
}

extension FeedSide {
    /// Both feeds, in order.
    static let both: [FeedSide] = [.a, .b]

    var other: FeedSide { self == .a ? .b : .a }

    var letter: String { self == .a ? "A" : "B" }
}
