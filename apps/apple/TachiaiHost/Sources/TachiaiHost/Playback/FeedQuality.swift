import TachiaiCore

/// A stream's saved quality, Auto unless one was saved.
public struct QualityDefaults: Equatable, Sendable {
    public var video = QualityRequest(track: nil)
    public var audio = QualityRequest(track: nil)

    public init() {}

    subscript(kind: QualityKind) -> QualityRequest {
        get { kind == .video ? video : audio }
        set { if kind == .video { video = newValue } else { audio = newValue } }
    }
}

/// The feeds' quality while they are watched (Android's `ViewerQualityState`):
/// what their streams have saved, and what was chosen for each in this viewer,
/// which the core weighs against each other (`qualityReadback`).
struct FeedQualities {
    private struct Choice: Hashable {
        let side: FeedSide
        let kind: QualityKind
    }

    var defaults: [FeedSide: QualityDefaults] = [:]
    private var overrides: [Choice: QualityRequest] = [:]
    /// A default is being saved.
    var saving = false
    var message: QualityMessage?

    func readback(_ side: FeedSide, _ kind: QualityKind) -> QualityReadback {
        qualityReadback(
            kind: kind, streamDefault: (defaults[side] ?? QualityDefaults())[kind],
            feedOverride: overrides[Choice(side: side, kind: kind)])
    }

    /// Nil goes back to the stream's default.
    mutating func choose(_ request: QualityRequest?, _ side: FeedSide, _ kind: QualityKind) {
        overrides[Choice(side: side, kind: kind)] = request
    }
}

extension Watch {
    /// Reads the streams' saved quality while their feeds are prepared, which
    /// takes longer. Setup reads the same record and reports one that cannot
    /// be read.
    func loadQualities() {
        guard let memory else { return }
        Task { [weak self, feeds] in
            var found: [FeedSide: QualityDefaults] = [:]
            for (side, feed) in feeds { found[side] = try? await memory.quality(of: feed.stream) }
            guard let self, active, !found.isEmpty else { return }
            qualities.defaults.merge(found) { $1 }
            selected.forEach { applyQuality($0) }
            changed?()
        }
    }

    /// Asks the feed's player for what applies to it; whether it took it.
    @discardableResult
    func applyQuality(_ side: FeedSide) -> Bool {
        guard let player = player(side) else { return true }
        let accepted = player.setQuality(
            video: qualities.readback(side, .video).effective, audio: qualities.readback(side, .audio).effective)
        qualities.message = accepted ? nil : .refused
        return accepted
    }

    /// Chooses a quality for one feed until the viewer ends, or its stream's
    /// default with nil.
    func chooseQuality(_ request: QualityRequest?, _ side: FeedSide, _ kind: QualityKind) {
        guard active, !qualities.saving, !busy, feeds[side] != nil else { return }
        qualities.choose(request, side, kind)
        applyQuality(side)
        changed?()
    }

    /// Saves what applies to the feed as its stream's default, or Auto.
    func saveQuality(_ side: FeedSide, _ kind: QualityKind, reset: Bool) {
        guard active, !qualities.saving, !busy, let memory, let stream = feeds[side]?.stream else { return }
        let request = reset ? QualityRequest(track: nil) : qualities.readback(side, kind).effective
        (qualities.saving, qualities.message) = (true, .saving)
        changed?()
        Task { [weak self, diagnostics, wallMs] in
            var saved: QualityDefaults?
            do { saved = try await memory.save(request, kind, for: stream) } catch {
                diagnostics?.qualityNotSaved(at: wallMs(), error)
            }
            guard let self, active else { return }
            qualities.saving = false
            if let saved {
                // Both feeds may show the stream.
                for (side, feed) in feeds where feed.stream.instance == stream.instance && feed.stream.id == stream.id {
                    qualities.defaults[side] = saved
                }
                let refused = selected.filter { !self.applyQuality($0) }
                qualities.message = reset ? .reset(media: kind, refused: !refused.isEmpty) : .saved(media: kind, refused: !refused.isEmpty)
            } else {
                qualities.message = .saveFailed
            }
            changed?()
        }
    }
}

// MARK: The saved defaults

extension RecordStore {
    private struct Missing: Error {}

    public func quality(of stream: ChosenStream) async throws -> QualityDefaults {
        let list = try await store(of: stream).read()
        return QualityDefaults(list.streams.first { $0.id == stream.id }?.quality)
    }

    /// Changes one kind's default; the other stays as it is stored.
    public func save(_ request: QualityRequest, _ kind: QualityKind, for stream: ChosenStream) async throws -> QualityDefaults {
        try await store(of: stream).update { list in
            guard let stored = list.streams.first(where: { $0.id == stream.id }) else { throw Missing() }
            var quality = stored.quality
            switch kind {
            case .video: quality.video = request.track.flatMap(VideoRequest.init)
            case .audio: quality.audio = request.track.flatMap(AudioRequest.init)
            }
            let changed = try streamListSetQuality(list: list, id: stored.id, quality: quality)
            return (changed, QualityDefaults(quality))
        }
    }

    private func store(of stream: ChosenStream) -> ConfiguredStreamStore {
        ConfiguredStreamStore(instance: stream.instance, service: stream.service == .abema ? .abema : .twitch, records: self)
    }
}

extension QualityDefaults {
    /// A codec only a newer version knows reads as Auto, as on Android.
    init(_ saved: QualityPreference?) {
        if let request = saved?.video, let codec = QualityCodec(request.codec) {
            video.track = QualityTrack(
                kind: .video, codec: codec, bitrateBps: request.bitrateBps, width: request.width, height: request.height,
                channelCount: nil, sampleRateHz: nil)
        }
        if let request = saved?.audio, let codec = QualityCodec(request.codec) {
            audio.track = QualityTrack(
                kind: .audio, codec: codec, bitrateBps: request.bitrateBps, width: nil, height: nil,
                channelCount: request.channelCount, sampleRateHz: request.sampleRateHz)
        }
    }
}

extension QualityCodec {
    fileprivate init?(_ codec: VideoCodec) {
        switch codec {
        case .avc: self = .avc
        case .hevc: self = .hevc
        case .av1: self = .av1
        case .vp8: self = .vp8
        case .vp9: self = .vp9
        case .unsupported: return nil
        }
    }

    fileprivate init?(_ codec: AudioCodec) {
        switch codec {
        case .aac: self = .aac
        case .opus: self = .opus
        case .vorbis: self = .vorbis
        case .ac3: self = .ac3
        case .eac3: self = .eac3
        case .mp3: self = .mp3
        case .unsupported: return nil
        }
    }
}

extension VideoRequest {
    fileprivate init?(_ track: QualityTrack) {
        let codec: VideoCodec
        switch track.codec {
        case .avc: codec = .avc
        case .hevc: codec = .hevc
        case .av1: codec = .av1
        case .vp8: codec = .vp8
        case .vp9: codec = .vp9
        default: return nil
        }
        guard let width = track.width, let height = track.height else { return nil }
        self.init(codec: codec, bitrateBps: track.bitrateBps, width: width, height: height)
    }
}

extension AudioRequest {
    fileprivate init?(_ track: QualityTrack) {
        let codec: AudioCodec
        switch track.codec {
        case .aac: codec = .aac
        case .opus: codec = .opus
        case .vorbis: codec = .vorbis
        case .ac3: codec = .ac3
        case .eac3: codec = .eac3
        case .mp3: codec = .mp3
        default: return nil
        }
        guard let channels = track.channelCount, let rate = track.sampleRateHz else { return nil }
        self.init(codec: codec, bitrateBps: track.bitrateBps, channelCount: channels, sampleRateHz: rate)
    }
}
