#if canImport(AVFoundation)
import AVFoundation
import TachiaiCore

/// A feed played by AVPlayer. Its clocks, readiness and failures are the
/// core's reading of what AVFoundation reports (`avPlayerSample`,
/// `avPlayerFailure`).
@MainActor
public final class AVFeedPlayer: FeedPlayer, JointFeed {
    public let player: AVPlayer
    public var changed: (() -> Void)?

    /// Another one after a change of quality.
    private var item: AVPlayerItem
    private let address: URL
    private let kind: FeedPlaybackKind
    private var seeks = 0
    private var ended = false
    private var closed = false
    private var stopped: FeedFailure?
    private var notifications: [any NSObjectProtocol] = []
    private let gateway: LiveGateway?
    private var following: Task<Void, Never>?
    private var playedSinceSeek = true
    private var variants: [AvPlayerVariant] = []
    /// The gateway serves another quality than the item has read.
    private var unread = false
    private var asked = (video: QualityRequest(track: nil), audio: QualityRequest(track: nil))
    private var loadingVariants: Task<Void, Never>?
    /// The formats of the tracks that played when they were last read.
    private var formats: (tracks: [CMPersistentTrackID], read: [AvPlayerFormat]) = ([], [])
    private var loadingFormats: Task<Void, Never>?
    private let joint: JointStart?
    /// The start it was told to make and waits for; `starts` counts them.
    private var starting: Int?
    private var starts = 0
    /// Runs while the player may not wait by itself yet after a shared start.
    private var settling: Task<Void, Never>?
    /// While the address is opened again: what the player said before, with what
    /// was asked of it since.
    private var held: AvPlayerReading?
    /// How far the item's live point runs ahead of the clock (#1731).
    private var liveEdge: AvPlayerLiveEdge?
    private var reopening: Task<Void, Never>?
    /// Counts the quality requests.
    private var requests = 0
    /// Whether no start is being made, so that the feed may be moved.
    private var startOver: Bool { starting == nil && settling == nil && held == nil }
    /// When it last started together with others, on the host's clock; none
    /// when it started by itself.
    private(set) var sharedStartS: Double?
    /// Its pictures, read only while Translate text in video runs (#664).
    private var pictures: AVFrameTextVideo?

    /// `joint` starts it at one moment with the other feeds that have it. No
    /// quality larger than `display`, in pixels, is offered.
    public init(_ media: FeedMedia, joint: JointStart?, display: CGSize? = nil) {
        kind = media.kind
        self.joint = joint
        gateway = media.gateway
        address = media.address
        item = Self.item(media.address, media.kind)
        player = AVPlayer(playerItem: item)
        // AirPlay mirrors the whole viewer rather than taking one feed.
        player.allowsExternalPlayback = false
        player.actionAtItemEnd = .pause
        observe()
        if let gateway {
            gateway.limit(to: display)
            follow(gateway)
        }
    }

    private static func item(_ address: URL, _ kind: FeedPlaybackKind) -> AVPlayerItem {
        let item = AVPlayerItem(url: address)
        if kind == .live {
            // As on Android, the feed is not moved by itself after it waited.
            item.automaticallyPreservesTimeOffsetFromLive = false
            item.configuredTimeOffsetFromLive = CMTime(value: twitchLiveTargetOffsetMs(), timescale: 1000)
        }
        return item
    }

    /// The player's and the item's status are read at each viewer tick; only
    /// what they do not keep is observed.
    private func observe() {
        let center = NotificationCenter.default
        notifications.forEach(center.removeObserver)
        notifications = [
            center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main) {
                [weak self] _ in
                MainActor.assumeIsolated {
                    self?.ended = true
                    self?.changed?()
                }
            },
            center.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main) {
                [weak self] note in
                let errors = Self.errors(note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError)
                MainActor.assumeIsolated {
                    self?.fail(errors)
                    self?.changed?()
                }
            },
        ]
        #if DEBUG
        // What AVPlayer reports of a gateway's DASH stream, for its Debug
        // notes: an error's domain and code and the stalls, never its address.
        if gateway != nil {
            notifications += [
                center.addObserver(forName: AVPlayerItem.newErrorLogEntryNotification, object: item, queue: .main) {
                    [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self, let event = self.item.errorLog()?.events.last else { return }
                        self.gateway?.notePlayer("PLAYER_ERROR", "\(event.errorDomain) \(event.errorStatusCode)")
                    }
                },
                center.addObserver(forName: AVPlayerItem.playbackStalledNotification, object: item, queue: .main) {
                    [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        let stalls = self.item.accessLog()?.events.reduce(0) { $0 + $1.numberOfStalls } ?? -1
                        self.gateway?.notePlayer("PLAYER_STALLED", "stalls=\(stalls)")
                    }
                },
            ]
        }
        #endif
    }

    public var failure: FeedFailure? {
        if stopped == nil, !closed, gateway?.failure != nil || item.status == .failed || player.status == .failed {
            fail(Self.errors((item.error ?? player.error) as NSError?))
        }
        return stopped
    }

    public var evidence: RequestEvidence? { gateway?.evidence }

    /// The error and those beneath it, outermost first: their domains and
    /// codes only, since their texts may name the address.
    private nonisolated static func errors(_ error: NSError?) -> [AvPlayerError] {
        var found: [AvPlayerError] = []
        var next = error
        while let error = next, found.count < 8 {
            found.append(AvPlayerError(domain: error.domain, code: Int64(error.code)))
            next = error.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        return found
    }

    /// The gateway knows why AVPlayer got no answer, which only says that it
    /// got none.
    private func fail(_ errors: [AvPlayerError]) {
        guard !closed, stopped == nil else { return }
        if let refused = gateway?.failure ?? gateway?.silentFailure {
            stopped = refused
            return
        }
        let failed = avPlayerFailure(errors: errors, reading: raw)
        stopped = .reason(
            providerMediaFailureReason(event: failed.event, httpStatus: failed.httpStatus), httpStatus: failed.httpStatus,
            player: failed.category.map { PlayerFailure(category: $0, code: nil) })
    }

    // MARK: Reading

    public var reading: FeedReading {
        guard !closed else { return FeedReading() }
        let size = item.presentationSize
        var reading = FeedReading(
            sample: failure == nil ? avPlayerSample(reading: raw) : nil,
            aspect: size.width > 0 && size.height > 0 ? Double(size.width / size.height) : nil,
            buffering: held.map { $0.control == .waitingToPlay } ?? (player.timeControlStatus == .waitingToPlayAtSpecifiedRate),
            ended: ended)
        if reading.sample?.live == true { reading.liveSegments = gateway?.newestSegments ?? [] }
        return reading
    }

    /// What AVFoundation says now, or said before the address was opened again.
    var raw: AvPlayerReading { held ?? current }

    private var current: AvPlayerReading {
        func ranges(_ values: [NSValue]) -> [AvPlayerRange] {
            values.map { AvPlayerRange(startS: $0.timeRangeValue.start.seconds, endS: $0.timeRangeValue.end.seconds) }
        }
        let status: AvPlayerItemStatus = switch item.status {
        case .readyToPlay: .readyToPlay
        case .failed: .failed
        case .unknown: .unknown
        @unknown default: .unknown
        }
        let control: AvPlayerControlStatus = switch player.timeControlStatus {
        case _ where starting != nil: .waitingToPlay
        // It ran out right after a shared start and is started again.
        case .paused where settling != nil && !ended: .waitingToPlay
        case .paused: .paused
        case .playing: .playing
        case .waitingToPlayAtSpecifiedRate: .waitingToPlay
        @unknown default: .waitingToPlay
        }
        var reading = AvPlayerReading(
            status: status, control: control, currentTimeS: item.currentTime().seconds, durationS: item.duration.seconds,
            seekable: ranges(item.seekableTimeRanges), loaded: ranges(item.loadedTimeRanges),
            currentDateMs: item.currentDate().map { Int64($0.timeIntervalSince1970 * 1000) },
            nowWallMs: Int64(Date().timeIntervalSince1970 * 1000), likelyToKeepUp: item.isPlaybackLikelyToKeepUp,
            bufferFull: item.isPlaybackBufferFull, rate: Double(player.rate), defaultRate: Double(player.defaultRate),
            seeking: seeks > 0, ended: ended, liveEdge: liveEdge)
        liveEdge = avPlayerLiveEdge(reading: reading)
        reading.liveEdge = liveEdge
        return reading
    }

    // MARK: Quality

    /// The variants and formats load when they are first asked for, so the
    /// first answers lack them.
    public var quality: QualityDetailsInput? {
        guard !closed, failure == nil else { return nil }
        loadVariants()
        loadFormats()
        // Its addresses stay unread.
        let event = item.accessLog()?.events.last
        return avPlayerQuality(
            reading: AvPlayerQualityReading(
                playing: formats.read, variants: variants, indicatedBps: event?.indicatedBitrate,
                observedBps: event?.observedBitrate, renditions: gateway?.renditions ?? [], videoRequest: asked.video,
                audioRequest: asked.audio))
    }

    /// The gateway serves exactly the video asked for. The sound is the
    /// stream's only one.
    public func setQuality(video: QualityRequest, audio: QualityRequest) -> Bool {
        guard usable else { return false }
        asked = (video, audio)
        requests += 1
        let request = requests
        gateway?.request(video) { differs in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if differs { unread = true }
                // A newer request opens it for both.
                if unread, request == requests { reopen() }
            }
        }
        changed?()
        return true
    }

    /// Opens the address again where the feed is, since AVPlayer reads a
    /// replay's playlist once and keeps what it has loaded. Android's player
    /// drops that too and loads the new quality from the same place.
    private func reopen() {
        guard usable, !ended else { return }
        unread = false
        var now = raw
        let plays = now.control != .paused
        endStart()
        now.control = plays ? .waitingToPlay : .paused
        now.likelyToKeepUp = false
        now.seeking = true
        held = now
        player.pause()
        loadingVariants?.cancel()
        loadingFormats?.cancel()
        (loadingVariants, loadingFormats, variants, formats) = (nil, nil, [], ([], []))
        item = Self.item(address, kind)
        // The new item's timeline is its own.
        liveEdge = nil
        observe()
        player.replaceCurrentItem(with: item)
        reopening?.cancel()
        reopening = Task { [weak self] in await self?.settleAgain() }
    }

    /// Goes to where the feed was once the new item is ready, then on as asked.
    private func settleAgain() async {
        while item.status != .readyToPlay {
            do { try await Task.sleep(for: .milliseconds(20)) } catch { return }
            guard usable else { return }
        }
        var aim: Double?
        // Nothing to return to when it had not been ready.
        while let held, held.status == .readyToPlay, let wanted = held.currentTimeS, wanted != aim {
            aim = wanted
            let time = CMTime(seconds: place(of: held, at: wanted), preferredTimescale: 600_000)
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { @Sendable _ in done.resume() }
            }
            guard !Task.isCancelled, usable else { return }
        }
        let plays = held?.control != .paused
        held = nil
        playedSinceSeek = false
        if plays { player.play() }
        changed?()
    }

    /// The same moment on the new item's clock. A live one starts where its
    /// playlist does, so the footage's dates tell, or else how far from the end
    /// it was.
    private func place(of held: AvPlayerReading, at timeS: Double) -> Double {
        guard kind == .live else { return timeS }
        let now = current
        if let then = held.currentDateMs, let date = now.currentDateMs, let nowS = now.currentTimeS {
            return nowS + Double(then - date) / 1000
        }
        guard let end = held.seekable.last?.endS, let newEnd = now.seekable.last?.endS else { return timeS }
        return newEnd - (end - timeS)
    }

    private func loadVariants() {
        guard loadingVariants == nil, item.status == .readyToPlay, let asset = item.asset as? AVURLAsset else { return }
        loadingVariants = Task { [weak self] in
            guard let found = try? await asset.load(.variants) else { return }
            self?.variants = found.map { variant in
                AvPlayerVariant(
                    video: variant.videoAttributes.map { video in
                        let size = video.presentationSize
                        return AvPlayerFormat(
                            kind: .video, codec: video.codecTypes.first.map(Self.name) ?? "", width: Double(size.width),
                            height: Double(size.height), channelCount: nil, sampleRateHz: nil)
                    }, peakBps: variant.peakBitRate, averageBps: variant.averageBitRate)
            }
            self?.changed?()
        }
    }

    /// Reads the tracks' formats again when other tracks play or the video's
    /// size changed, as it does with the variant.
    private func loadFormats() {
        let tracks = item.tracks.filter(\.isEnabled).compactMap(\.assetTrack)
        let size = item.presentationSize
        if let video = formats.read.firstIndex(where: { $0.kind == .video }), size.width > 0, size.height > 0 {
            formats.read[video].width = Double(size.width)
            formats.read[video].height = Double(size.height)
        }
        guard loadingFormats == nil, tracks.map(\.trackID) != formats.tracks else { return }
        loadingFormats = Task { [weak self] in
            var read: [AvPlayerFormat] = []
            for track in tracks {
                for format in (try? await track.load(.formatDescriptions)) ?? [] {
                    if let found = Self.format(format) { read.append(found) }
                }
            }
            guard let self else { return }
            formats = (tracks.map(\.trackID), read)
            loadingFormats = nil
            changed?()
        }
    }

    private nonisolated static func format(_ format: CMFormatDescription) -> AvPlayerFormat? {
        let codec = name(format.mediaSubType.rawValue)
        switch format.mediaType {
        case .video:
            let size = format.dimensions
            return AvPlayerFormat(
                kind: .video, codec: codec, width: Double(size.width), height: Double(size.height), channelCount: nil,
                sampleRateHz: nil)
        case .audio:
            let sound = format.audioStreamBasicDescription
            return AvPlayerFormat(
                kind: .audio, codec: codec, width: nil, height: nil, channelCount: sound.map { Int64($0.mChannelsPerFrame) },
                sampleRateHz: sound?.mSampleRate)
        default: return nil
        }
    }

    /// A four-character code's characters.
    private nonisolated static func name(_ code: FourCharCode) -> String {
        String(decoding: withUnsafeBytes(of: code.bigEndian, Array.init), as: UTF8.self)
    }

    // MARK: Commands

    private var usable: Bool { !closed && failure == nil }

    public func setPlaying(_ playing: Bool) -> Bool {
        guard usable else { return false }
        if held != nil {
            held?.control = playing ? .waitingToPlay : .paused
        } else if !playing {
            endStart()
            player.pause()
        } else if let joint, player.timeControlStatus == .paused {
            guard startOver else { return true }
            starts += 1
            starting = starts
            joint.ask(self, start: starts)
        } else {
            player.play()
        }
        return true
    }

    // MARK: Starting with another feed

    var hostNowS: Double { CMClock.hostTimeClock.time.seconds }

    func awaits(_ start: Int) -> Bool { starting == start && usable }

    func preroll() async -> Bool {
        // It starts with what is where it is sent.
        while seeks > 0, usable, starting != nil {
            do { try await Task.sleep(for: .milliseconds(5)) } catch { return false }
        }
        guard !Task.isCancelled, starting != nil, usable else { return false }
        guard player.status == .readyToPlay, item.status == .readyToPlay, player.rate == 0 else { return false }
        return await withCheckedContinuation { answer in
            player.preroll(atRate: player.defaultRate) { @Sendable done in answer.resume(returning: done) }
        }
    }

    func cancelPreroll() { player.cancelPendingPrerolls() }

    func start(atS time: Double?) {
        endSettling()
        starting = nil
        sharedStartS = time
        guard let time else { return player.play() }
        // A player that waits by itself takes no time to start at. It waits
        // again soon after, so that it plays on by itself once it ran out.
        player.automaticallyWaitsToMinimizeStalling = false
        player.setRate(
            player.defaultRate, time: .invalid, atHostTime: CMTime(seconds: time, preferredTimescale: 1_000_000_000))
        settling = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled, let self else { return }
            endSettling()
            // It stopped if it ran out meanwhile. Nobody paused it, as that ends
            // this task.
            if player.rate == 0, usable, !ended { player.play() }
        }
    }

    func started() { changed?() }

    private func endStart() {
        if starting != nil { player.cancelPendingPrerolls() }
        starting = nil
        endSettling()
    }

    private func endSettling() {
        settling?.cancel()
        settling = nil
        player.automaticallyWaitsToMinimizeStalling = true
    }

    public func setVolume(_ volume: Double) -> Bool {
        guard usable, (0...1).contains(volume) else { return false }
        player.volume = Float(volume)
        return true
    }

    public func seek(toMs targetMs: Int64) -> SeekPlan {
        seek { planAbsoluteSeek(context: $0, targetMs: targetMs) }
    }

    public func seekLiveDefault() -> SeekPlan {
        seek { planLiveDefault(context: $0) }
    }

    private func seek(_ planned: (SeekContext?) -> SeekPlan) -> SeekPlan {
        guard usable else { return .unavailable }
        // One reading for both: an earlier seek may land between two.
        let now = raw
        let sample = avPlayerSample(reading: now)
        let plan = planned(sample?.seekContext)
        guard let targetMs = plan.movesToMs, let positionMs = sample?.positionMs, let nowS = now.currentTimeS
        else { return plan }
        // The sample's positions count from its window's start, so the move is
        // the same on AVPlayer's own timeline.
        let target = nowS + Double(targetMs - positionMs) / 1000
        if held != nil {
            held?.currentTimeS = target
            held?.currentDateMs = now.currentDateMs.map { $0 + targetMs - positionMs }
            return plan
        }
        seeks += 1
        ended = false
        playedSinceSeek = false
        player.seek(
            to: CMTime(seconds: target, preferredTimescale: 600_000), toleranceBefore: .zero, toleranceAfter: .zero
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.seeks -= 1
                self?.changed?()
            }
        }
        return plan
    }

    /// Keeps the gateway's rewind buffer and the player to each other, as
    /// Android's player does at the same interval.
    private func follow(_ gateway: LiveGateway) {
        following = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(nativePlayerTuning().tickMs))
                guard let self, usable else { return }
                let sample = avPlayerSample(reading: raw)
                let peak = await gateway.follow(
                    behindLiveMs: behindLiveMs(
                        liveOffsetMs: sample?.liveOffsetMs, durationMs: sample?.durationMs, positionMs: sample?.positionMs))
                guard usable else { return }
                if item.preferredPeakBitRate != peak { item.preferredPeakBitRate = peak }
                if kind == .live {
                    gateway.watch(raw.control)
                    resumeWhenStale()
                }
            }
        }
    }

    /// A playing feed whose footage is no longer listed goes on at the oldest
    /// that is, instead of failing behind live; not while it waits to start
    /// with the other feed, which a seek would undo.
    private func resumeWhenStale() {
        guard seeks == 0, startOver else { return }
        guard let sample = avPlayerSample(reading: raw), let positionMs = sample.positionMs else { return }
        if sample.playing { playedSinceSeek = true }
        let resume = staleLiveResume(
            positionMs: positionMs, bufferedMs: sample.bufferedMs, durationMs: sample.durationMs,
            playRequested: sample.playRequested, playingAd: sample.playingAd, playedSinceSeek: playedSinceSeek)
        switch resume {
        case .oldest(let targetMs): _ = seek(toMs: targetMs)
        case .liveDefault: _ = seekLiveDefault()
        case nil: break
        }
    }

    public var frameTextVideo: (any FrameTextVideo)? {
        if closed { return nil }
        if let pictures { return pictures }
        let made = AVFrameTextVideo(player)
        pictures = made
        return made
    }

    public func close() -> Bool {
        guard !closed else { return true }
        closed = true
        pictures?.stop()
        pictures = nil
        following?.cancel()
        reopening?.cancel()
        changed = nil
        notifications.forEach { NotificationCenter.default.removeObserver($0) }
        notifications = []
        loadingVariants?.cancel()
        loadingFormats?.cancel()
        endStart()
        player.pause()
        item.cancelPendingSeeks()
        player.replaceCurrentItem(with: nil)
        gateway?.close()
        return player.currentItem == nil
    }
}
#endif
