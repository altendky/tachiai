import Foundation
import TachiaiCore
@testable import TachiaiHost

/// Canaries: no test may find these in anything printed or shown.
let canaryToken = "canary0token0canary0token0canary"
let canarySignature = "CANARY-signature"

@MainActor
final class FakePlayer: FeedPlayer {
    var reading: FeedReading
    var quality: QualityDetailsInput?
    var failure: FeedFailure?
    var evidence: RequestEvidence?
    var changed: (() -> Void)?
    /// Every play (true) and pause asked of it.
    var plays: [Bool] = []
    var volumes: [Double] = []
    var seeks: [Int64] = []
    var liveSeeks = 0
    /// A seek leaves it waiting for media until a test says it is ready.
    var loadsAfterSeeks = false
    var acceptsPlay = true
    /// The video and sound of every quality asked of it.
    var qualities: [[QualityRequest]] = []
    var acceptsQuality = true
    var closesCleanly = true
    private(set) var closed = false
    /// Its pictures for Translate text in video; none by default.
    var frameTextVideo: (any FrameTextVideo)?

    init(_ sample: TimingSample? = .replay(), aspect: Double? = nil) {
        reading = FeedReading(sample: sample, aspect: aspect)
    }

    var asked: Bool { reading.sample?.playRequested == true }

    func setPlaying(_ playing: Bool) -> Bool {
        plays.append(playing)
        guard acceptsPlay || !playing else { return false }
        reading.sample?.playRequested = playing
        reading.sample?.playing = playing
        return true
    }

    func setVolume(_ volume: Double) -> Bool {
        volumes.append(volume)
        return true
    }

    func setQuality(video: QualityRequest, audio: QualityRequest) -> Bool {
        qualities.append([video, audio])
        return acceptsQuality
    }

    func seek(toMs targetMs: Int64) -> SeekPlan {
        seeks.append(targetMs)
        reading.sample?.positionMs = targetMs
        if loadsAfterSeeks { reading.sample?.ready = false }
        return .requested(targetMs: targetMs)
    }

    func seekLiveDefault() -> SeekPlan {
        liveSeeks += 1
        guard let target = reading.sample?.defaultPositionMs else { return .unavailable }
        reading.sample?.positionMs = target
        if loadsAfterSeeks { reading.sample?.ready = false }
        return .requested(targetMs: target)
    }

    func close() -> Bool {
        closed = true
        return closesCleanly
    }
}

extension TimingSample {
    static func replay(positionMs: Int64 = 0) -> TimingSample {
        TimingSample(
            positionMs: positionMs, durationMs: 60_000, bufferedMs: 10_000, liveOffsetMs: nil, targetLiveOffsetMs: nil,
            windowStartMs: nil, defaultPositionMs: nil, live: false, dynamic: false, seekable: true, canSeekDefault: false,
            playingAd: false, ready: true, playRequested: false, playing: false, speed: playbackSpeed(rate: 1))
    }

    static func live(positionMs: Int64, windowStartMs: Int64? = nil) -> TimingSample {
        TimingSample(
            positionMs: positionMs, durationMs: 30_000, bufferedMs: 30_000, liveOffsetMs: nil, targetLiveOffsetMs: nil,
            windowStartMs: windowStartMs, defaultPositionMs: 24_000, live: true, dynamic: true, seekable: true, canSeekDefault: true,
            playingAd: false, ready: true, playRequested: false, playing: false, speed: playbackSpeed(rate: 1))
    }
}

@MainActor
final class FakeSession: FeedSession {
    var player: (any FeedPlayer)?
    var failure: FeedFailure?
    var evidence: RequestEvidence?
    var refusedCategory: FailureJournalCategory?
    var routeClosed: Task<Bool, Never>?
    var changed: (() -> Void)?
    var isAuthorized = true
    /// It may look up when its show starts.
    var asksStart = false
    private(set) var prepared = 0
    private(set) var closed = false

    var fake: FakePlayer? { player as? FakePlayer }

    func prepare() { prepared += 1 }
    func authorized() async -> Bool { isAuthorized }
    func close() -> Bool {
        closed = true
        return player?.close() ?? true
    }
}

@MainActor
final class FakeAudio: PlaybackAudio {
    var grants = true
    var held = false
    var lost: (() -> Void)?
    var outputChanged: ((AudioOutputEvent) -> Void)?

    func acquire() -> Bool {
        held = grants
        return grants
    }
    func giveUp() { held = false }
}

extension ChosenStream {
    static func twitch(_ identity: String = "40934651", title: String = "Sumo", replay: Bool = false) -> ChosenStream {
        ChosenStream(
            instance: "instance", provider: ProviderDisplayNames(primary: "Twitch", service: nil), title: title,
            feed: PickerFeed(
                stream: 0,
                resource: CatalogResourceKey(
                    provider: "twitch", kind: replay ? "video" : "broadcaster", identity: identity,
                    intent: replay ? "VIDEO" : "CHANNEL"),
                playback: replay ? .twitchVideo : .twitchBroadcaster, kind: replay ? .replay : .live, collection: nil,
                episodeTitle: nil), id: "stream")
    }

    static func abemaEpisode(title: String) -> ChosenStream {
        ChosenStream(
            instance: "abema", provider: ProviderDisplayNames(primary: "ABEMA", service: nil), title: title,
            feed: PickerFeed(
                stream: 0, resource: CatalogResourceKey(provider: "abema", kind: "episode", identity: "E1", intent: "VIDEO"),
                playback: .abemaEpisode, kind: .replay, collection: nil, episodeTitle: nil))
    }
}

/// A viewer over fake feeds with a clock the test moves.
@MainActor
final class FakeViewer {
    var nowMs: Int64 = 1_000_000
    /// The clock on the wall when `nowMs` is 0.
    var epochMs: Int64 = 1_795_226_400_000
    let audio = FakeAudio()
    let recovery = PlaybackRecovery()
    /// Every session opened, oldest first, with its stream's title.
    var opened: [(title: String, session: FakeSession)] = []
    var finished: [String?] = []
    private(set) var model: ViewerModel!

    init(
        a: ChosenStream?, b: ChosenStream?, turns: Bool = true, television: Bool = false,
        previews: ScrubPreviewLoader? = nil, memory: FakeMemory? = nil, diagnostics: WatchDiagnostics? = nil
    ) {
        let clock: () -> Int64 = { [unowned self] in nowMs }
        let watch = Watch(
            ChosenStreams(a: a, b: b)!, audio: audio, memory: memory, recovery: recovery, diagnostics: diagnostics, nowMs: clock,
            wallMs: { [unowned self] in epochMs + nowMs }, jitter: { 0 }
        ) { [unowned self] stream, asksStart in
            let session = FakeSession()
            session.asksStart = asksStart
            opened.append((stream.title, session))
            return session
        }
        model = ViewerModel(watch, turns: turns, television: television, previews: previews, nowMs: clock)
        model.finished = { [unowned self] line in finished.append(line) }
        model.measured(width: 852, height: 393)
        watch.start()
    }

    /// Two replays, ready and playing.
    static func playingPair(turns: Bool = true, diagnostics: WatchDiagnostics? = nil) -> FakeViewer {
        let viewer = FakeViewer(
            a: .twitch(title: "One", replay: true), b: .twitch(title: "Two", replay: true), turns: turns, diagnostics: diagnostics)
        for (_, session) in viewer.opened { session.player = FakePlayer() }
        viewer.model.tick()
        return viewer
    }

    func session(_ title: String) -> FakeSession { opened.last { $0.title == title }!.session }
    func player(_ title: String) -> FakePlayer { session(title).fake! }

    func tick(after ms: Int64 = 0) {
        nowMs += ms
        model.tick()
    }
}

/// What an earlier viewer left, and what this one saves.
actor FakeMemory: ViewingMemory {
    struct Failure: Error {}

    private(set) var offset: PairOffsetPreference?
    private(set) var positions: [StoredPosition]
    private(set) var saves = 0
    private var offsetFails: Bool

    init(offset: PairOffsetPreference? = nil, positions: [StoredPosition] = [], offsetFails: Bool = false) {
        self.offset = offset
        self.positions = positions
        self.offsetFails = offsetFails
    }

    func pairOffset(_ pair: PairOffsetIdentity) throws -> PairOffsetPreference? {
        if offsetFails { throw Failure() }
        return offset
    }

    func save(_ offset: PairOffsetPreference, for pair: PairOffsetIdentity) throws {
        if offsetFails { throw Failure() }
        self.offset = offset
    }

    func replayPositions() -> [StoredPosition] { positions }

    func save(_ positions: [StoredPosition]) {
        saves += 1
        self.positions = positions + self.positions.filter { kept in !positions.contains { $0.item == kept.item } }
    }

    func forgetReplayPositions(_ keys: [String]) { positions.removeAll { keys.contains($0.item) } }

    private(set) var defaults = QualityDefaults()
    private var qualityFails = false

    func set(_ defaults: QualityDefaults, fails: Bool = false) { (self.defaults, qualityFails) = (defaults, fails) }

    func quality(of stream: ChosenStream) -> QualityDefaults { defaults }

    func save(_ request: QualityRequest, _ kind: QualityKind, for stream: ChosenStream) throws -> QualityDefaults {
        if qualityFails { throw Failure() }
        defaults[kind] = request
        return defaults
    }
}

/// Answers Twitch's requests from a script and records them. A path with
/// answers of its own takes those in turn and repeats its last.
actor FakeTwitch: TwitchAccess, TwitchExchange {
    enum Step {
        case answer(Int32, String, rateReset: String? = nil, contentType: String? = "application/json")
        case unanswered
        case failed(TransportRecord)
    }

    private(set) var sent: [(url: String, authorization: String?)] = []
    private(set) var asked: [TwitchToken?] = []
    private var steps: [Step]
    private var paths: [String: [Step]]
    private let refusal: TwitchAccessRefusal?

    init(_ steps: [Step], paths: [String: [Step]] = [:], refusal: TwitchAccessRefusal? = nil) {
        self.steps = steps
        self.paths = paths
        self.refusal = refusal
    }

    func token(for instance: String, refused: TwitchToken?) async throws(TwitchAccessRefusal) -> TwitchToken {
        asked.append(refused)
        if let refusal { throw refusal }
        return TwitchToken(refused == nil ? canaryToken : canaryToken + "2")
    }

    func connected(_ instance: String) async -> Bool { refusal == nil }

    func send(_ request: TwitchRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        sent.append((request.url, request.headers.first { $0.name == "Authorization" }?.value))
        let step = step(request)
        if case .failed(let transport) = step { throw TwitchUnanswered(unreached: true, transport: transport) }
        guard case .answer(let status, let body, let reset, let contentType) = step else { throw TwitchUnanswered() }
        return TwitchAnswer(status: status, body: body, rateReset: reset, contentType: contentType)
    }

    private func step(_ request: TwitchRequest) -> Step? {
        var path = URLComponents(string: request.url)?.path ?? ""
        let sentinel = twitchContinueWatchingPolicy().sentinelToken
        if request.headers.contains(where: { $0.value.hasSuffix(sentinel) }) { path = Self.sentinel }
        guard let own = paths[path], let first = own.first else { return steps.isEmpty ? nil : steps.removeFirst() }
        if own.count > 1 { paths[path]?.removeFirst() }
        return first
    }

    func answer(_ path: String, _ steps: [Step]) { paths[path] = steps }
    /// The requests to `path`, as their queries.
    func queries(_ path: String) -> [[URLQueryItem]] {
        sent.compactMap { URLComponents(string: $0.url) }.filter { $0.path == path }.map { $0.queryItems ?? [] }
    }

    func more(_ steps: [Step]) { self.steps += steps }

    /// What Twitch answers Continue watching's made-up token.
    static let sentinel = "sentinel"
    /// An account whose lists are all empty.
    static let lists: [String: [Step]] = [
        sentinel: [.answer(401, "{}")], "/gql": [.answer(200, unwatched)],
        "/helix/channels/followed": [.answer(200, nothing)], "/helix/streams/followed": [.answer(200, nothing)],
    ]

    static let user = #"{"data":[{"id":"40934651","login":"midnightsumo","display_name":"MidnightSumo"}]}"#
    static let liveStream = #"{"data":[{"id":"1","user_id":"40934651","user_login":"midnightsumo","user_name":"MidnightSumo","type":"live","title":"Sumo"}],"pagination":{}}"#
    static let unwatched = #"{"data":{"currentUser":{"id":"9000","viewedVideos":{"edges":[]}}}}"#
    static let nothing = #"{"data":[],"pagination":{}}"#
    static let access = #"{"data":{"streamPlaybackAccessToken":{"signature":"\#(canarySignature)","value":"{}","authorization":{"isForbidden":false,"forbiddenReasonCode":"NONE"}}}}"#
    static let videoAccess = #"{"data":{"videoPlaybackAccessToken":{"signature":"\#(canarySignature)","value":"{}"}}}"#
}
