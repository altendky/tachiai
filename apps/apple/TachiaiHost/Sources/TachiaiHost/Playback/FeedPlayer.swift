import TachiaiCore

/// What a feed's player last showed.
public struct FeedReading: Equatable, Sendable {
    /// Its clocks and state; nil until its media can be read and once it
    /// failed.
    public var sample: TimingSample?
    /// The video's width over its height, once known.
    public var aspect: Double?
    /// It waits for media although it was asked to play.
    public var buffering: Bool
    /// Its media played to the end.
    public var ended: Bool
    /// The newest segments of a live playlist, if the player names them. They
    /// tell whether a marked timeline goes on; never logged.
    public var liveSegments: [HlsTimelineSample] = []

    public init(sample: TimingSample? = nil, aspect: Double? = nil, buffering: Bool = false, ended: Bool = false) {
        self.sample = sample
        self.aspect = aspect
        self.buffering = buffering
        self.ended = ended
    }
}

/// One feed's player as the viewer drives it (Android's `NativePairMember`).
///
/// `reading` is the player's latest: AVPlayer's is taken as it is asked for,
/// while one that arrives later, such as a web view's, is the last to have
/// arrived, and `changed` says that a newer one has. A command's answer says
/// only that the player accepted it, never that it has happened. A reading
/// shows an accepted play or pause request at once.
@MainActor
public protocol FeedPlayer: AnyObject {
    var reading: FeedReading { get }
    /// What it plays and could play, as Status reads it; nil once it failed.
    var quality: QualityDetailsInput? { get }
    /// Why it stopped for good, if it did.
    var failure: FeedFailure? { get }
    /// How the request behind the failure failed, if one is known.
    var evidence: RequestEvidence? { get }
    /// Called when a reading or the failure changed.
    var changed: (() -> Void)? { get set }

    func setPlaying(_ playing: Bool) -> Bool
    /// The feed's own gain, 0 to 1; never the device's volume.
    func setVolume(_ volume: Double) -> Bool
    /// Asks for a quality of each kind, or Auto; `quality` says what came of
    /// it.
    func setQuality(video: QualityRequest, audio: QualityRequest) -> Bool
    /// Seeks to a position of `reading`'s sample, as far as the core's plan
    /// for that position allows.
    func seek(toMs targetMs: Int64) -> SeekPlan
    /// Moves a live feed to its live position.
    func seekLiveDefault() -> SeekPlan
    /// Stops and lets go of the media; whether that is confirmed.
    func close() -> Bool
    /// Its pictures for Translate text in video (#664); nil for a player
    /// whose pictures cannot be read.
    var frameTextVideo: (any FrameTextVideo)? { get }
}

extension FeedPlayer {
    public var frameTextVideo: (any FrameTextVideo)? { nil }
}

extension TimingSample {
    /// What the core's seek plans read of a sample.
    var seekContext: SeekContext {
        SeekContext(
            positionMs: positionMs, durationMs: durationMs, windowStartMs: windowStartMs,
            defaultPositionMs: defaultPositionMs, live: live, seekable: seekable, canSeekDefault: canSeekDefault,
            playingAd: playingAd)
    }
}

extension SeekPlan {
    /// The plan as the core's machines hear it reported.
    var outcome: SeekOutcome {
        switch self {
        case .requested: .requested
        case .clamped: .clamped
        case .noChange: .noChange
        case .unavailable: .unavailable
        case .unsupported: .unsupported
        case .adBlocked: .adBlocked
        case .outsideWindow: .outsideWindow
        }
    }

    var targetMs: Int64? {
        switch self {
        case .requested(let target), .clamped(let target), .noChange(let target): target
        case .unavailable, .unsupported, .adBlocked, .outsideWindow: nil
        }
    }

    /// Where the player moves, when the plan moves it.
    var movesToMs: Int64? {
        switch self {
        case .requested(let target), .clamped(let target): target
        case .noChange, .unavailable, .unsupported, .adBlocked, .outsideWindow: nil
        }
    }
}
