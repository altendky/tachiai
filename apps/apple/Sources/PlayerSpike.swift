// Developer-only feasibility spike for #1563: two AVPlayers with per-player
// gain, then a Twitch live channel resolved through the shared core beside a
// second stream. Debug builds only, and only when launched with
// `-tachiaiSpike players|twitch`; it is not the product UX.
//
// Optional launch arguments: `-tachiaiSpikeChannel <login>` (default
// midnightsumo) and `-tachiaiSpikeScript 0` to turn off the timed gain and
// seek steps that run when nothing on the device can be tapped.
//
// Native glue kept to the spike: HTTP status and body-size checks around the
// core's request, refusing redirects, and the seek arithmetic (30 s back,
// back to the seekable end). Twitch request, answer, URI, admission, client
// identity, timeouts and the live offset come from the core. Logs never carry
// URLs, tokens or bodies.

#if os(iOS) && DEBUG
@preconcurrency import AVFoundation
import SwiftUI
import UIKit

struct PlayerSpikeConfiguration {
    enum Mode: String {
        case players
        case twitch
        /// The ABEMA capability probe (spike 2), in AbemaProbeSpike.swift.
        case abemaProbe = "abema-probe"
        /// One ABEMA replay (spike 2, stage B), in AbemaReplaySpike.swift.
        case abemaReplay = "abema-replay"
    }

    let mode: Mode
    let channel: String
    let script: Bool

    static func fromLaunchArguments() -> PlayerSpikeConfiguration? {
        let defaults = UserDefaults.standard
        guard let raw = defaults.string(forKey: "tachiaiSpike"), let mode = Mode(rawValue: raw) else {
            return nil
        }
        return PlayerSpikeConfiguration(
            mode: mode,
            channel: defaults.string(forKey: "tachiaiSpikeChannel") ?? "midnightsumo",
            script: defaults.string(forKey: "tachiaiSpikeScript") != "0"
        )
    }
}

/// Public test streams without tokens.
enum SpikeSource {
    /// Apple's developer HLS example: a test pattern with a beep each second.
    static let appleBipbop = URL(string: "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8")!
    /// Mux's public HLS test stream (an animated short with music).
    static let muxTest = URL(string: "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8")!
}

private func spikeLog(_ message: String) {
    NSLog("TachiaiSpike %@", message)
}

private func formatSeconds(_ value: Double) -> String {
    value.isFinite ? String(format: "%.1f", value) : "-"
}

/// Refuses every redirect, as Android's access request does.
private final class SpikeNoRedirect: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

/// A Twitch live channel's playlist URL through the shared core, shared with
/// the replay spike. `phase` gets closed states only.
@MainActor
enum SpikeTwitch {
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: configuration)
    }()

    static func resolve(channel: String, phase: (String) -> Void) async -> URL? {
        let kind = TwitchPlaybackKind.live
        guard twitchPlaybackResourceValid(kind: kind, resource: channel),
              let request = twitchPlaybackAccessRequest(kind: kind, resource: channel)
        else {
            phase("invalid channel")
            return nil
        }
        guard twitchApiRequestAdmitted(method: "POST", url: request.url), let url = URL(string: request.url) else {
            phase("access request not admitted")
            return nil
        }
        let limits = nativeHostLimits()
        var urlRequest = URLRequest(
            url: url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: Double(limits.accessProbeTimeoutMs) / 1000
        )
        urlRequest.httpMethod = "POST"
        urlRequest.httpBody = Data(request.body.utf8)
        urlRequest.httpShouldHandleCookies = false
        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        // Anonymous: the core's public client identity and no account token.
        urlRequest.setValue(twitchAccountPolicy().clientId, forHTTPHeaderField: "Client-ID")
        phase("access requested (anonymous)")
        let data: Data
        let status: Int
        do {
            let (body, response) = try await Self.session.data(for: urlRequest, delegate: SpikeNoRedirect())
            data = body
            status = (response as? HTTPURLResponse)?.statusCode ?? 0
        } catch {
            let failure = error as NSError
            phase("access unanswered \(failure.domain) \(failure.code)")
            return nil
        }
        phase("access http=\(status) bytes=\(data.count)")
        guard status == 200 else {
            phase("access http \(status)")
            return nil
        }
        guard data.count <= Int(twitchPlaybackAccessLimits().answerBytes), let body = String(data: data, encoding: .utf8) else {
            phase("access answer too long or not UTF-8")
            return nil
        }
        let answer = twitchPlaybackAccessAnswer(kind: kind, body: body)
        switch answer.outcome {
        case .usable:
            break
        case .forbidden:
            let codes = answer.permission.map { twitchLivePermissionCodes(permission: $0) }
            phase("access forbidden \(codes?.status ?? "-") \(codes?.reason ?? "-")")
            return nil
        case .malformed, .unusable:
            phase("access \(answer.outcome) gqlErrors=\(answer.gqlErrors)")
            return nil
        }
        guard let uri = revealTwitchPlaybackUri(kind: kind, resource: channel, body: body),
              twitchMediaAdmitted(kind: kind, url: uri),
              let media = URL(string: uri)
        else {
            phase("usher URI refused")
            return nil
        }
        phase("usher URI admitted by core")
        return media
    }
}

@MainActor
final class PlayerSpikeModel: ObservableObject {
    struct Pane {
        var title: String
        var phase: String
        var status: String
    }

    private static let steps: [(at: Int, name: String)] = [
        (15, "gain A 1.0 B 0.0"),
        (35, "gain A 0.0 B 1.0"),
        (55, "gain A 0.5 B 0.5"),
        (75, "gain A 1.0 B 0.2"),
        (95, "A back 30 s"),
        (115, "A back to live/return"),
        (135, "B back 30 s"),
        (155, "B back to live/return"),
        (175, "gain A 1.0 B 1.0, done"),
    ]

    @Published private(set) var panes: [Pane]
    @Published private(set) var header = "starting"
    @Published var gains: [Float] = [1, 1] {
        didSet { applyAudio() }
    }
    @Published var muted: [Bool] = [false, false] {
        didSet { applyAudio() }
    }

    let configuration: PlayerSpikeConfiguration
    let players = [AVPlayer(), AVPlayer()]
    private var live = [false, false]
    private var returnPoints: [Double?] = [nil, nil]
    private var started = false
    private var startedAt = Date()
    private var lastLogged = -5
    private var nextStep = 0
    private var stepNote = "none"
    private var sessionNote = "inactive"
    private var interruptions = 0
    private var lastInterruption = "none"
    private var routeChanges = 0
    private var lastRoute = "none"
    private var lifecycle = "active"
    private var observers: [any NSObjectProtocol] = []
    private var loop: Task<Void, Never>?

    init(configuration: PlayerSpikeConfiguration) {
        self.configuration = configuration
        panes = [
            Pane(title: "A", phase: "idle", status: ""),
            Pane(title: "B", phase: "idle", status: ""),
        ]
    }

    func start() {
        guard !started else { return }
        started = true
        startedAt = Date()
        UIApplication.shared.isIdleTimerDisabled = true
        configureAudioSession()
        observe()
        applyAudio()
        switch configuration.mode {
        case .players:
            load(0, url: SpikeSource.appleBipbop, title: "A Apple bipbop (VOD)", live: false)
            load(1, url: SpikeSource.muxTest, title: "B Mux test (VOD)", live: false)
        case .twitch:
            panes[0].title = "A Twitch \(configuration.channel) (live)"
            load(1, url: SpikeSource.appleBipbop, title: "B Apple bipbop (VOD)", live: false)
            Task { await self.loadTwitch(0) }
        case .abemaProbe, .abemaReplay:
            // Shown by AbemaProbeView and AbemaReplayView instead.
            break
        }
        spikeLog("start mode=\(configuration.mode.rawValue) script=\(configuration.script)")
        loop = Task { [weak self] in
            while !Task.isCancelled {
                self?.tick()
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    // MARK: Audio session and interruptions

    private func configureAudioSession() {
        let audio = AVAudioSession.sharedInstance()
        do {
            try audio.setCategory(.playback, mode: .moviePlayback, options: [])
            try audio.setActive(true)
            sessionNote = "playback active"
        } catch {
            sessionNote = "error \((error as NSError).code)"
        }
        spikeLog("audio session \(sessionNote)")
    }

    private func observe() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? UInt.max
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
            MainActor.assumeIsolated { () -> Void in self?.interrupted(type: type, options: options) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
            let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? UInt.max
            MainActor.assumeIsolated { () -> Void in self?.routeChanged(reason: reason) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in self?.event("media services reset") }
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in self?.lifecycleChanged("background") }
        })
        observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in self?.lifecycleChanged("foreground") }
        })
    }

    private func interrupted(type: UInt, options: UInt) {
        interruptions += 1
        if type == AVAudioSession.InterruptionType.began.rawValue {
            lastInterruption = "began"
            // The presentation pauses as a group.
            players.forEach { $0.pause() }
        } else if type == AVAudioSession.InterruptionType.ended.rawValue {
            let resume = AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume)
            lastInterruption = resume ? "ended, resume" : "ended"
            if resume {
                try? AVAudioSession.sharedInstance().setActive(true)
                players.forEach { $0.play() }
            }
        } else {
            lastInterruption = "type \(type)"
        }
        event("interruption \(lastInterruption)")
    }

    private func routeChanged(reason: UInt) {
        routeChanges += 1
        lastRoute = "reason \(reason)"
        event("route change \(lastRoute)")
    }

    private func lifecycleChanged(_ state: String) {
        lifecycle = state
        event("app \(state) A=\(control(players[0])) B=\(control(players[1]))")
    }

    private func event(_ text: String) {
        spikeLog("t=\(elapsed()) \(text)")
    }

    private func elapsed() -> Int {
        Int(Date().timeIntervalSince(startedAt))
    }

    // MARK: Players

    private func applyAudio() {
        for index in players.indices {
            players[index].volume = gains[index]
            players[index].isMuted = muted[index]
        }
    }

    private func load(_ index: Int, url: URL, title: String, live: Bool) {
        let item = AVPlayerItem(url: url)
        if live {
            // The core's live target offset (Android's, approved 2026-11-22).
            item.configuredTimeOffsetFromLive = CMTime(value: twitchLiveTargetOffsetMs(), timescale: 1000)
            item.automaticallyPreservesTimeOffsetFromLive = true
        }
        self.live[index] = live
        panes[index].title = title
        panes[index].phase = "loading"
        players[index].replaceCurrentItem(with: item)
        players[index].play()
        event("\(label(index)) load live=\(live)")
    }

    private func label(_ index: Int) -> String {
        index == 0 ? "A" : "B"
    }

    func togglePlay(_ index: Int) {
        let player = players[index]
        if player.timeControlStatus == .paused {
            player.play()
        } else {
            player.pause()
        }
        event("\(label(index)) toggle play")
    }

    private func seekable(_ item: AVPlayerItem) -> CMTimeRange? {
        item.seekableTimeRanges.last?.timeRangeValue
    }

    func seekBack(_ index: Int) {
        let player = players[index]
        guard let item = player.currentItem else { return }
        let now = player.currentTime().seconds
        var target = now - 30
        var note = "back 30 s"
        if let range = seekable(item), target < range.start.seconds {
            target = range.start.seconds
            note += " (clamped to window start)"
        }
        returnPoints[index] = now
        seek(index, to: target, note: note)
    }

    /// For a live item, the seekable end less the core's live offset; for a
    /// replay, the position before the last 30 s step back.
    func backToLive(_ index: Int) {
        let player = players[index]
        guard let item = player.currentItem else { return }
        if live[index], let range = seekable(item) {
            let offset = Double(twitchLiveTargetOffsetMs()) / 1000
            let end = range.end.seconds
            seek(index, to: max(range.start.seconds, end - offset), note: "back to live")
        } else if let point = returnPoints[index] {
            seek(index, to: point, note: "return")
        }
    }

    private func seek(_ index: Int, to target: Double, note: String) {
        let player = players[index]
        let from = player.currentTime().seconds
        let begun = Date()
        let tolerance = CMTime(seconds: 1, preferredTimescale: 1000)
        event("\(label(index)) seek \(note) from=\(formatSeconds(from)) to=\(formatSeconds(target))")
        panes[index].phase = "seeking: \(note)"
        player.seek(
            to: CMTime(seconds: target, preferredTimescale: 1000),
            toleranceBefore: tolerance,
            toleranceAfter: tolerance
        ) { [weak self] finished in
            guard let self else { return }
            Task { @MainActor in
                self.seekDone(index, note: note, finished: finished, begun: begun)
            }
        }
    }

    private func seekDone(_ index: Int, note: String, finished: Bool, begun: Date) {
        let took = Date().timeIntervalSince(begun)
        let now = players[index].currentTime().seconds
        panes[index].phase = "seek \(note) finished=\(finished) at=\(formatSeconds(now)) in \(String(format: "%.2f", took)) s"
        event("\(label(index)) \(panes[index].phase)")
    }

    // MARK: Twitch through the core

    private func loadTwitch(_ index: Int) async {
        let media = await SpikeTwitch.resolve(channel: configuration.channel) { [weak self] phase in
            self?.twitchPhase(index, phase)
        }
        guard let media else { return }
        load(index, url: media, title: panes[index].title, live: true)
    }

    private func twitchPhase(_ index: Int, _ phase: String) {
        panes[index].phase = phase
        event("\(label(index)) twitch \(phase)")
    }

    // MARK: Status

    private func tick() {
        let now = elapsed()
        if configuration.script {
            while nextStep < Self.steps.count, now >= Self.steps[nextStep].at {
                runStep(nextStep)
                nextStep += 1
            }
        }
        for index in players.indices {
            panes[index].status = describe(index)
            if panes[index].phase == "loading", players[index].currentItem?.status == .readyToPlay {
                panes[index].phase = "ready"
            }
        }
        header = "t=\(now)s audio=\(sessionNote) app=\(lifecycle)\n"
            + "interruptions=\(interruptions) (\(lastInterruption)) routes=\(routeChanges) (\(lastRoute))\n"
            + "step: \(stepNote)"
        if now - lastLogged >= 5 {
            lastLogged = now
            for index in players.indices {
                spikeLog("t=\(now) \(label(index)) [\(panes[index].phase)] " + panes[index].status.replacingOccurrences(of: "\n", with: " | "))
            }
            spikeLog("t=\(now) " + header.replacingOccurrences(of: "\n", with: " | "))
        }
    }

    private func runStep(_ step: Int) {
        stepNote = "\(Self.steps[step].at)s \(Self.steps[step].name)"
        event("step \(stepNote)")
        switch step {
        case 0: gains = [1, 0]
        case 1: gains = [0, 1]
        case 2: gains = [0.5, 0.5]
        case 3: gains = [1, 0.2]
        case 4: seekBack(0)
        case 5: backToLive(0)
        case 6: seekBack(1)
        case 7: backToLive(1)
        default: gains = [1, 1]
        }
    }

    private func control(_ player: AVPlayer) -> String {
        switch player.timeControlStatus {
        case .playing:
            return "playing"
        case .paused:
            return "paused"
        case .waitingToPlayAtSpecifiedRate:
            let reason = player.reasonForWaitingToPlay?.rawValue ?? "-"
            return "waiting(\(reason.replacingOccurrences(of: "AVPlayerWaiting", with: "")))"
        @unknown default:
            return "unknown"
        }
    }

    private func describe(_ index: Int) -> String {
        let player = players[index]
        guard let item = player.currentItem else { return "no item" }
        let itemStatus: String
        switch item.status {
        case .readyToPlay: itemStatus = "ready"
        case .failed: itemStatus = "failed"
        case .unknown: itemStatus = "unknown"
        @unknown default: itemStatus = "?"
        }
        let now = player.currentTime().seconds
        var window = "seekable none"
        if let range = seekable(item) {
            let end = range.end.seconds
            window = "seekable \(formatSeconds(range.start.seconds))-\(formatSeconds(end)) behind end \(formatSeconds(end - now))"
        }
        var audioTracks = 0
        var enabledAudio = 0
        var videoTracks = 0
        for track in item.tracks {
            switch track.assetTrack?.mediaType {
            case .some(.audio):
                audioTracks += 1
                if track.isEnabled { enabledAudio += 1 }
            case .some(.video):
                videoTracks += 1
            default:
                break
            }
        }
        let access = item.accessLog()?.events.last
        let indicated = access.map { formatSeconds($0.indicatedBitrate / 1000) } ?? "-"
        let observed = access.map { formatSeconds($0.observedBitrate / 1000) } ?? "-"
        let stalls = access.map { String($0.numberOfStalls) } ?? "-"
        let dropped = access.map { String($0.numberOfDroppedVideoFrames) } ?? "-"
        let size = item.presentationSize
        var errors = "errors none"
        if let failure = item.error as NSError? {
            errors = "item error \(failure.domain) \(failure.code)"
        } else if let last = item.errorLog()?.events.last {
            errors = "error log \(item.errorLog()?.events.count ?? 0), last \(last.errorDomain) \(last.errorStatusCode)"
        }
        return [
            "item \(itemStatus) \(control(player)) rate \(String(format: "%.2f", player.rate))",
            "t \(formatSeconds(now)) \(window)",
            "gain \(String(format: "%.2f", gains[index])) volume \(String(format: "%.2f", player.volume)) muted \(player.isMuted)",
            "tracks video \(videoTracks) audio \(enabledAudio)/\(audioTracks) size \(Int(size.width))x\(Int(size.height))",
            "kbps \(indicated)/\(observed) stalls \(stalls) dropped \(dropped)",
            errors,
        ].joined(separator: "\n")
    }
}

private final class PlayerLayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }

    var playerLayer: AVPlayerLayer {
        // swiftlint:disable:next force_cast
        layer as! AVPlayerLayer
    }
}

private struct PlayerSurface: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> PlayerLayerView {
        let view = PlayerLayerView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ view: PlayerLayerView, context: Context) {
        if view.playerLayer.player !== player {
            view.playerLayer.player = player
        }
    }
}

struct PlayerSpikeView: View {
    @StateObject private var model: PlayerSpikeModel

    init(configuration: PlayerSpikeConfiguration) {
        _model = StateObject(wrappedValue: PlayerSpikeModel(configuration: configuration))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text("Player spike #1563 (developer only)")
                .font(.caption.bold())
                .accessibilityIdentifier("player-spike")
            SwiftUI.Text(model.header)
                .font(.caption2.monospaced())
                .lineLimit(3)
            pane(0)
            pane(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 6)
        .preferredColorScheme(.dark)
        .onAppear { model.start() }
    }

    private func pane(_ index: Int) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            PlayerSurface(player: model.players[index])
                .frame(maxWidth: .infinity)
                .frame(height: 180)
                .overlay(alignment: .topLeading) {
                    SwiftUI.Text(model.panes[index].title)
                        .font(.caption2.bold())
                        .padding(2)
                        .background(.black.opacity(0.6))
                }
            SwiftUI.Text(model.panes[index].phase)
                .font(.caption2.monospaced().bold())
                .lineLimit(1)
                .minimumScaleFactor(0.5)
            SwiftUI.Text(model.panes[index].status)
                .font(.caption2.monospaced())
                .lineLimit(6)
                .minimumScaleFactor(0.5)
            HStack(spacing: 8) {
                Slider(value: $model.gains[index], in: 0...1)
                Toggle("mute", isOn: $model.muted[index])
                    .labelsHidden()
                Button("-30s") { model.seekBack(index) }
                Button("live") { model.backToLive(index) }
                Button("play") { model.togglePlay(index) }
            }
            .font(.caption)
        }
    }
}
#endif
