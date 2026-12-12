// Developer-only feasibility spike for #1563: can one player's traffic go
// through an app-contained WireGuard route while another player goes direct,
// without NetworkExtension? Debug builds only, and only when launched with
// `-tachiaiSpike route`; it is not the product UX.
//
// The far end of the route is a synthetic peer inside this process (the Go
// package in routespike/): fresh keys each launch, its own DNS and origin, and
// a relay to one public test host. No real VPN is involved. The profile goes
// through the shared model's admission, and the route is the unchanged Go
// route bridge.
//
// Optional launch argument: `-tachiaiSpikeRouteCase all|web|gateway|control|hold`.
// `hold` keeps a routed web video and a routed AVPlayer running, so the app can
// be sent to the background and brought back.
//
// Logs and the screen carry states, counts and case names only, never URLs,
// credentials or keys.

#if os(iOS) && DEBUG
@preconcurrency import AVFoundation
import Network
@preconcurrency import Routespike
import SwiftUI
import UIKit
import WebKit

struct RouteSpikeConfiguration {
    enum Case: String {
        case all
        case web
        case gateway
        case control
        case hold
    }

    let selection: Case

    static func fromLaunchArguments() -> RouteSpikeConfiguration? {
        let defaults = UserDefaults.standard
        guard defaults.string(forKey: "tachiaiSpike") == "route" else { return nil }
        let raw = defaults.string(forKey: "tachiaiSpikeRouteCase") ?? ""
        return RouteSpikeConfiguration(selection: Case(rawValue: raw) ?? .all)
    }
}

private enum RouteSpikeSource {
    static let relayHost = "devstreaming-cdn.apple.com"
    /// Apple's developer HLS example over HTTPS: the routed copy goes through
    /// the peer's relay, and pane B plays it directly.
    static let publicStream = "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8"
    static let origin = "http://media.spike.test:443"
    static let relative = origin + "/rel/master.m3u8"
    static let absolute = origin + "/abs/master.m3u8"
    static let page = origin + "/player.html"
    static let hosts = "media.spike.test,seg.spike.test,key.spike.test," + relayHost
}

private func routeLog(_ message: String) {
    NSLog("TachiaiSpike route %@", message)
}

private func shortSeconds(_ value: Double) -> String {
    value.isFinite ? String(format: "%.1f", value) : "-"
}

private struct RouteSpikeFailure: Error {
    let stage: String
}

/// One lease of the route bridge over the synthetic peer. The Go calls block,
/// so they run off the main thread; the Go objects are safe to share.
private final class SpikeLease: @unchecked Sendable {
    let port: Int
    let username: String
    let password: String
    private let route: RoutebridgeRoute

    private init(route: RoutebridgeRoute, username: String, password: String) {
        self.route = route
        self.username = username
        self.password = password
        port = route.port()
    }

    static func open(_ peer: SpikePeer) async throws -> SpikeLease {
        try await offMain {
            let parsed = try admitRouteImport(bytes: Data(peer.peer.revealProfile().utf8), offered: [.wireguard])
            let transport = try revealRouteTransport(route: parsed)
            let username = secret(), password = secret()
            var failure: NSError?
            guard let route = RoutebridgeNewWireGuard(transport, username, password, secret(), RouteSpikeSource.hosts, &failure) else {
                throw RouteSpikeFailure(stage: "route")
            }
            return SpikeLease(route: route, username: username, password: password)
        }
    }

    func close() async -> Bool {
        await offMainValue { (try? self.route.close()) != nil }
    }

    var proxy: ProxyConfiguration {
        let endpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: UInt16(port))!)
        var proxy = ProxyConfiguration(httpCONNECTProxy: endpoint, tlsOptions: nil)
        proxy.applyCredential(username: username, password: password)
        proxy.allowFailover = false
        return proxy
    }

    private static func secret() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "")
    }
}

private final class SpikePeer: @unchecked Sendable {
    let peer: RoutespikePeer

    private init(_ peer: RoutespikePeer) { self.peer = peer }

    static func start() async throws -> SpikePeer {
        try await offMain {
            var failure: NSError?
            guard let peer = RoutespikeStartPeer(RouteSpikeSource.relayHost, &failure) else {
                throw RouteSpikeFailure(stage: "peer")
            }
            return SpikePeer(peer)
        }
    }

    func report() -> String {
        let text = peer.report()
        return text.isEmpty ? "nothing" : text
    }

    func setUp(_ up: Bool) async -> Bool {
        await offMainValue { (try? self.peer.setUp(up)) != nil }
    }
}

private final class SpikeGateway: @unchecked Sendable {
    let gateway: RoutespikeGateway

    init?(_ lease: SpikeLease, mapURIs: Bool) {
        guard let gateway = RoutespikeNewGateway(lease.port, lease.username, lease.password, mapURIs) else { return nil }
        self.gateway = gateway
    }

    func local(_ upstream: String) -> URL? { URL(string: gateway.local(upstream)) }

    func report() -> String {
        let text = gateway.report()
        return text.isEmpty ? "nothing" : text
    }
}

private func offMain<Value: Sendable>(_ work: @escaping @Sendable () throws -> Value) async throws -> Value {
    try await withCheckedThrowingContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async { continuation.resume(with: Result { try work() }) }
    }
}

private func offMainValue<Value: Sendable>(_ work: @escaping @Sendable () -> Value) async -> Value {
    await withCheckedContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async { continuation.resume(returning: work()) }
    }
}

/// What the test page's state() reports.
private struct WebState {
    var time = -1.0
    var ready = -1
    var error = -1
    var paused = true
    var seekStart = -1.0
    var seekEnd = -1.0
    var bufferedEnd = -1.0
    var volume = -1.0
    var muted = false
    var level: Double?
    var size = "0x0"
    var play = "-"
    var audioContext = "-"
    var events = ""

    init() {}

    init(_ raw: [String: Any]) {
        func number(_ name: String) -> Double { (raw[name] as? NSNumber)?.doubleValue ?? -1 }
        time = number("time")
        ready = Int(number("ready"))
        error = Int(number("error"))
        paused = (raw["paused"] as? NSNumber)?.boolValue ?? true
        seekStart = number("seekStart")
        seekEnd = number("seekEnd")
        bufferedEnd = number("bufferedEnd")
        volume = number("volume")
        muted = (raw["muted"] as? NSNumber)?.boolValue ?? false
        level = (raw["level"] as? NSNumber)?.doubleValue
        size = "\(Int(number("width")))x\(Int(number("height")))"
        play = raw["play"] as? String ?? "-"
        audioContext = raw["audioContext"] as? String ?? "-"
        events = raw["events"] as? String ?? ""
    }

    var line: String {
        "t \(shortSeconds(time)) ready \(ready) err \(error) \(paused ? "paused" : "running") buf \(shortSeconds(bufferedEnd)) "
            + "seek \(shortSeconds(seekStart))-\(shortSeconds(seekEnd)) \(size) play \(play) [\(events)]"
    }
}

@MainActor
final class RouteSpikeModel: ObservableObject {
    @Published private(set) var header = "starting"
    @Published private(set) var results: [String] = []
    @Published private(set) var web: WKWebView?
    /// Pane A when it is an AVPlayer (the gateway and control cases).
    let routed = AVPlayer()
    /// Pane B, always an ordinary AVPlayer that goes direct.
    let direct = AVPlayer()

    private let configuration: RouteSpikeConfiguration
    private var peer: SpikePeer?
    private var started = false
    private let startedAt = Date()
    private var directInterruptions = 0
    private var returns = 0
    private var observers: [any NSObjectProtocol] = []

    init(configuration: RouteSpikeConfiguration) {
        self.configuration = configuration
    }

    func start() {
        guard !started else { return }
        started = true
        UIApplication.shared.isIdleTimerDisabled = true
        observe()
        setAudioSession(mixing: true)
        direct.volume = 0.3
        if let url = URL(string: RouteSpikeSource.publicStream) {
            direct.replaceCurrentItem(with: AVPlayerItem(url: url))
            direct.actionAtItemEnd = .none
            direct.play()
        }
        Task { await run() }
    }

    // MARK: Cases

    private func run() async {
        do {
            let peer = try await SpikePeer.start()
            self.peer = peer
            note("peer started")
            let selection = configuration.selection
            if selection == .hold {
                await hold(peer)
                return
            }
            if selection == .all || selection == .web {
                await webCase(peer, name: "web abs", source: RouteSpikeSource.absolute, stop: .route, controls: false)
                await webCase(peer, name: "web rel", source: RouteSpikeSource.relative, stop: .tunnel, controls: true)
                await webCase(peer, name: "web public https", source: RouteSpikeSource.publicStream, stop: .route, controls: false)
                await webCase(peer, name: "web public https, tunnel dark", source: RouteSpikeSource.publicStream, stop: .tunnel, controls: false)
                await unmixedCase(peer)
            }
            if selection == .all || selection == .gateway {
                await gatewayCase(peer, name: "gateway rel", source: RouteSpikeSource.relative, mapURIs: false)
                await gatewayCase(peer, name: "gateway abs unmapped", source: RouteSpikeSource.absolute, mapURIs: false)
                await gatewayCase(peer, name: "gateway abs mapped", source: RouteSpikeSource.absolute, mapURIs: true)
            }
            if selection == .all || selection == .control {
                await controlCase(peer)
            }
        } catch {
            note("failed: \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        note("direct pane at the end: \(directLine())")
        note("matrix done")
    }

    private enum Stop {
        /// Close the lease: the loopback port refuses.
        case route
        /// Take the peer away: the loopback port still answers.
        case tunnel
    }

    private func webCase(_ peer: SpikePeer, name: String, source: String, stop: Stop, controls: Bool) async {
        begin(name)
        peer.peer.reset()
        do {
            let lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            guard await loadPage(view) else {
                note("\(name): page did not load; peer saw \(peer.report())")
                _ = await lease.close()
                endWeb()
                return
            }
            let ping = await script(view, "return await ping('/ping')") as? String ?? "-"
            let moved = await script(view, "return await ping('/moved-ping')") as? String ?? "-"
            note("\(name): page loaded, fetch \(ping), redirected fetch \(moved)")
            _ = await script(view, "return start(source)", ["source": source])
            let playing = await watchWeb(view, name: name, seconds: 35, played: 15)
            note("\(name): \(playing.played > 3 ? "PLAYING" : "NOT PLAYING") \(playing.state.line)")
            note("\(name): peer saw \(peer.report())")
            note("\(name): beside direct \(directLine())")
            if controls { await webControls(view, name: name) }

            let before = await webState(view)
            peer.peer.reset()
            let stopped: Bool
            switch stop {
            case .route: stopped = await lease.close()
            case .tunnel: stopped = await peer.setUp(false)
            }
            let halted = await watchHalt(name: name, seconds: 100) {
                let state = await webState(view)
                return (state.time, state.line)
            }
            let after = await webState(view)
            let reach = await script(view, "return await reach(address)", ["address": "https://" + RouteSpikeSource.relayHost + "/"]) as? String ?? "-"
            note("\(name): route stopped (\(stop), \(stopped ? "confirmed" : "unconfirmed")): "
                + "\(halted ? "HALTED" : "STILL ADVANCING"), played on \(shortSeconds(after.time - before.time)) s, "
                + "buffer grew \(shortSeconds(after.bufferedEnd - before.bufferedEnd)) s; page fetch \(reach)")
            note("\(name): after stop \(after.line); peer saw \(peer.report())")

            // A new route on the same data store, or the same one back.
            peer.peer.reset()
            if stop == .tunnel { _ = await peer.setUp(true) }
            var current = lease
            if stop == .route {
                current = try await SpikeLease.open(peer)
                view.configuration.websiteDataStore.proxyConfigurations = [current.proxy]
            }
            _ = await script(view, "return start(source)", ["source": source])
            let again = await watchWeb(view, name: "\(name) restarted", seconds: 40, played: 4)
            note("\(name): restarted \(again.played > 3 ? "PLAYING" : "NOT PLAYING") \(again.state.line); peer saw \(peer.report())")
            _ = await current.close()
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }

    /// Gain, mute, seeking and Web Audio on the routed web video.
    private func webControls(_ view: WKWebView, name: String) async {
        let volume = (await script(view, "return setVolume(0.3)") as? NSNumber)?.doubleValue ?? -1
        _ = await script(view, "return setMuted(true)")
        try? await Task.sleep(for: .seconds(1))
        let muted = await webState(view)
        _ = await script(view, "return setMuted(false)")
        let from = await webState(view)
        _ = await script(view, "return seekBy(-8)")
        try? await Task.sleep(for: .seconds(4))
        let back = await webState(view)
        _ = await script(view, "return seekToEnd()")
        try? await Task.sleep(for: .seconds(6))
        let end = await webState(view)
        note("\(name): volume 0.3 reads back \(volume), mute reads back \(muted.muted); "
            + "back 8 s \(shortSeconds(from.time))>\(shortSeconds(back.time)) (4 s later), to end \(shortSeconds(end.time)) of \(shortSeconds(end.seekEnd)) \(end.paused ? "paused" : "running")")
        _ = await script(view, "return connectAudio(0.3)")
        var peak = 0.0
        var context = "-"
        for _ in 0..<12 {
            try? await Task.sleep(for: .milliseconds(250))
            let state = await webState(view)
            peak = max(peak, state.level ?? 0)
            context = state.audioContext
        }
        note("\(name): Web Audio context \(context), peak level \(String(format: "%.3f", peak))")
    }

    /// The same web video without `.mixWithOthers`, to record what it costs.
    private func unmixedCase(_ peer: SpikePeer) async {
        let name = "web rel, session not mixing"
        begin(name)
        peer.peer.reset()
        setAudioSession(mixing: false)
        direct.play()
        do {
            let lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            if await loadPage(view) {
                let interruptions = directInterruptions
                _ = await script(view, "return start(source)", ["source": RouteSpikeSource.relative])
                let playing = await watchWeb(view, name: name, seconds: 25, played: 6)
                note("\(name): web \(playing.state.line); direct \(directLine()), \(directInterruptions - interruptions) interruption notices")
            } else {
                note("\(name): page did not load")
            }
            _ = await lease.close()
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
        setAudioSession(mixing: true)
        direct.play()
    }

    private func gatewayCase(_ peer: SpikePeer, name: String, source: String, mapURIs: Bool) async {
        begin(name)
        peer.peer.reset()
        do {
            let lease = try await SpikeLease.open(peer)
            guard let gateway = SpikeGateway(lease, mapURIs: mapURIs), let url = gateway.local(source) else {
                throw RouteSpikeFailure(stage: "gateway")
            }
            routed.replaceCurrentItem(with: AVPlayerItem(url: url))
            routed.play()
            let playing = await watchRouted(name: name, seconds: 30, played: 15)
            note("\(name): \(playing > 3 ? "PLAYING" : "NOT PLAYING") \(playerLine(routed))")
            note("\(name): peer saw \(peer.report())")
            note("\(name): gateway \(gateway.report()); direct \(directLine())")
            guard playing > 3 else {
                _ = await lease.close()
                gateway.gateway.close()
                routed.replaceCurrentItem(with: nil)
                return
            }

            let before = routed.currentTime().seconds
            peer.peer.reset()
            gateway.gateway.reset()
            let stopped = await lease.close()
            let halted = await watchHalt(name: name, seconds: 100) { (routed.currentTime().seconds, playerLine(routed)) }
            note("\(name): route stopped (\(stopped ? "confirmed" : "unconfirmed")): \(halted ? "HALTED" : "STILL ADVANCING"), "
                + "played on \(shortSeconds(routed.currentTime().seconds - before)) s; \(playerLine(routed))")
            note("\(name): after stop peer saw \(peer.report()); gateway \(gateway.report())")
            gateway.gateway.close()

            peer.peer.reset()
            let next = try await SpikeLease.open(peer)
            if let gateway = SpikeGateway(next, mapURIs: mapURIs), let url = gateway.local(source) {
                routed.replaceCurrentItem(with: AVPlayerItem(url: url))
                routed.play()
                let again = await watchRouted(name: "\(name) restarted", seconds: 25, played: 4)
                note("\(name): restarted \(again > 3 ? "PLAYING" : "NOT PLAYING"); peer saw \(peer.report())")
                gateway.gateway.close()
            }
            _ = await next.close()
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        routed.replaceCurrentItem(with: nil)
    }

    /// What does not route an AVPlayer, and the URLSession baseline.
    private func controlCase(_ peer: SpikePeer) async {
        let name = "control"
        begin(name)
        do {
            let lease = try await SpikeLease.open(peer)
            peer.peer.reset()
            let session = self.session(lease)
            note("\(name): URLSession with proxy, redirected fetch: \(await fetch(session)); peer saw \(peer.report())")
            peer.peer.reset()
            note("\(name): URLSession without proxy: \(await fetch(URLSession(configuration: .ephemeral))); peer saw \(peer.report())")

            peer.peer.reset()
            NWParameters.PrivacyContext.default.proxyConfigurations = [lease.proxy]
            if let url = URL(string: RouteSpikeSource.relative) {
                routed.replaceCurrentItem(with: AVPlayerItem(url: url))
                routed.play()
                let time = await watchRouted(name: "\(name) default context", seconds: 25, played: 4)
                note("\(name): AVPlayer with the process default proxy: \(time > 3 ? "PLAYING" : "NOT PLAYING") \(playerLine(routed)); peer saw \(peer.report())")
            }
            NWParameters.PrivacyContext.default.proxyConfigurations = []
            routed.replaceCurrentItem(with: nil)

            _ = await lease.close()
            peer.peer.reset()
            note("\(name): URLSession with the stopped route: \(await fetch(session)); peer saw \(peer.report())")
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
    }

    private func fetch(_ session: URLSession) async -> String {
        guard let url = URL(string: RouteSpikeSource.origin + "/moved-ping") else { return "-" }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpShouldHandleCookies = false
        do {
            let (data, response) = try await session.data(for: request)
            return "http \((response as? HTTPURLResponse)?.statusCode ?? 0), \(data.count) bytes"
        } catch {
            return "\((error as NSError).domain) \((error as NSError).code)"
        }
    }

    // MARK: Background

    /// Keeps both kinds of routed player running on one route and logs the
    /// state every few seconds, so the app can be sent away and brought back.
    /// After a return it first records what survived, then brings the peer back
    /// (its sockets live in this app too, unlike a real one), and only then
    /// starts a new route.
    private func hold(_ peer: SpikePeer) async {
        begin("hold")
        do {
            var lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            guard await loadPage(view) else {
                note("hold: page did not load")
                return
            }
            var gateway: SpikeGateway?
            func play() async {
                _ = await script(view, "return start(source)", ["source": RouteSpikeSource.absolute])
                gateway = SpikeGateway(lease, mapURIs: false)
                routed.volume = 0
                if let url = gateway?.local(RouteSpikeSource.relative) {
                    routed.replaceCurrentItem(with: AVPlayerItem(url: url))
                    routed.play()
                }
            }
            func record(_ stage: String) async -> Bool {
                let state = await webState(view)
                let ping = await fetch(session(lease))
                note("hold \(stage): web \(state.line) | gateway \(playerLine(routed)) | direct \(directLine()) | route \(ping) | peer \(peer.report())")
                peer.peer.reset()
                return ping.hasPrefix("http 200")
            }
            await play()
            var seen = returns
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard returns != seen else {
                    _ = await record("steady")
                    continue
                }
                seen = returns
                var survived = await record("after return, +5 s")
                if !survived {
                    note("hold: peer rebound \(await peer.setUp(false)) \(await peer.setUp(true))")
                    try? await Task.sleep(for: .seconds(8))
                    survived = await record("same route, peer back")
                }
                if !survived {
                    let closed = await lease.close()
                    gateway?.gateway.close()
                    lease = try await SpikeLease.open(peer)
                    view.configuration.websiteDataStore.proxyConfigurations = [lease.proxy]
                    note("hold: old route closed \(closed), new route started")
                    await play()
                    try? await Task.sleep(for: .seconds(12))
                    _ = await record("new route")
                }
            }
        } catch {
            note("hold: failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
    }

    private func session(_ lease: SpikeLease) -> URLSession {
        let proxied = URLSessionConfiguration.ephemeral
        proxied.proxyConfigurations = [lease.proxy]
        return URLSession(configuration: proxied)
    }

    // MARK: The web pane

    private func makeWeb(_ lease: SpikeLease) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // A fresh store whose proxy is set before its first load.
        let store = WKWebsiteDataStore.nonPersistent()
        store.proxyConfigurations = [lease.proxy]
        configuration.websiteDataStore = store
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isInspectable = true
        view.isOpaque = false
        view.backgroundColor = .black
        web = view
        return view
    }

    private func endWeb() {
        web?.stopLoading()
        web?.loadHTMLString("", baseURL: nil)
        web = nil
    }

    private func loadPage(_ view: WKWebView) async -> Bool {
        guard let url = URL(string: RouteSpikeSource.page) else { return false }
        view.load(URLRequest(url: url, timeoutInterval: 20))
        for _ in 0..<40 {
            try? await Task.sleep(for: .milliseconds(500))
            if await script(view, "return typeof state") as? String == "function" { return true }
        }
        return false
    }

    private func script(_ view: WKWebView, _ body: String, _ arguments: [String: Any] = [:]) async -> Any? {
        try? await view.callAsyncJavaScript(body, arguments: arguments, in: nil, contentWorld: .page)
    }

    private func webState(_ view: WKWebView) async -> WebState {
        guard let raw = await script(view, "return state()") as? [String: Any] else { return WebState() }
        return WebState(raw)
    }

    /// Polls the page until it has played for `played` seconds. A live item
    /// starts at its live edge, so progress counts from its first frame.
    private func watchWeb(_ view: WKWebView, name: String, seconds: Int, played: Double) async -> (state: WebState, played: Double) {
        var origin: Double?
        var progress = 0.0
        var state = await webState(view)
        for second in 0..<seconds {
            try? await Task.sleep(for: .seconds(1))
            state = await webState(view)
            header = "\(name)\n\(state.line)"
            if second % 5 == 4 { routeLog("t=\(elapsed()) \(name): \(state.line); direct \(directLine())") }
            if origin == nil, state.ready >= 3, !state.paused { origin = state.time }
            progress = state.time - (origin ?? state.time)
            if progress >= played { break }
        }
        return (state, progress)
    }

    /// After a stop: polls until the position has stood still for 15 s.
    private func watchHalt(name: String, seconds: Int, position: () async -> (Double, String)) async -> Bool {
        var (last, line) = await position()
        var still = 0
        for second in 0..<seconds {
            try? await Task.sleep(for: .seconds(1))
            let now: Double
            (now, line) = await position()
            still = abs(now - last) < 0.05 ? still + 1 : 0
            last = now
            header = "\(name) stopped\n\(line)"
            if second % 5 == 4 { routeLog("t=\(elapsed()) \(name) stopped: \(line); direct \(directLine())") }
            if still >= 15 { return true }
        }
        return false
    }

    // MARK: AVPlayers

    private func watchRouted(name: String, seconds: Int, played: Double) async -> Double {
        var origin: Double?
        var time = 0.0
        for second in 0..<seconds {
            try? await Task.sleep(for: .seconds(1))
            let now = routed.currentTime().seconds
            if origin == nil, routed.currentItem?.status == .readyToPlay, routed.timeControlStatus == .playing { origin = now }
            time = now - (origin ?? now)
            header = "\(name)\n\(playerLine(routed))"
            if second % 5 == 4 { routeLog("t=\(elapsed()) \(name): \(playerLine(routed)); direct \(directLine())") }
            if time >= played { break }
        }
        return time
    }

    private func playerLine(_ player: AVPlayer) -> String {
        guard let item = player.currentItem else { return "no item" }
        let status = switch item.status {
        case .readyToPlay: "ready"
        case .failed: "failed"
        default: "unknown"
        }
        let control = switch player.timeControlStatus {
        case .playing: "playing"
        case .paused: "paused"
        default: "waiting"
        }
        var text = "\(status) \(control) t \(shortSeconds(player.currentTime().seconds))"
        if let failure = item.error as NSError? {
            text += " error \(failure.domain) \(failure.code)"
        }
        if let log = item.errorLog()?.events, let last = log.last {
            text += " log \(log.count) last \(last.errorDomain) \(last.errorStatusCode)"
        }
        return text
    }

    private func directLine() -> String { playerLine(direct) }

    // MARK: Session, lifecycle and notes

    private func setAudioSession(mixing: Bool) {
        let audio = AVAudioSession.sharedInstance()
        do {
            try audio.setCategory(.playback, mode: .moviePlayback, options: mixing ? [.mixWithOthers] : [])
            try audio.setActive(true)
            note("audio session mixing=\(mixing)")
        } catch {
            note("audio session error \((error as NSError).code)")
        }
    }

    private func observe() {
        let center = NotificationCenter.default
        let lifecycle: [(Notification.Name, String)] = [
            (UIApplication.didEnterBackgroundNotification, "background"),
            (UIApplication.willEnterForegroundNotification, "foreground"),
            (UIApplication.didBecomeActiveNotification, "active"),
        ]
        for (name, label) in lifecycle {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { () -> Void in self?.lifecycleChanged(label) }
            })
        }
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in self?.directInterruptions += 1 }
        })
        observers.append(center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: nil, queue: .main) { [weak self] _ in
            // The public stream is a replay; loop pane B.
            MainActor.assumeIsolated { () -> Void in self?.loopDirect() }
        })
    }

    private func lifecycleChanged(_ label: String) {
        note("app \(label)")
        if label == "foreground" {
            returns += 1
            direct.play()
        }
    }

    private func loopDirect() {
        guard let item = direct.currentItem, item.duration.isNumeric,
              direct.currentTime().seconds > item.duration.seconds - 2 else { return }
        direct.seek(to: .zero)
        direct.play()
    }

    private func elapsed() -> Int { Int(Date().timeIntervalSince(startedAt)) }

    private func begin(_ name: String) {
        header = name
        note("== \(name)")
    }

    private func note(_ text: String) {
        routeLog("t=\(elapsed()) \(text)")
        results.append("\(elapsed())s \(text)")
        if results.count > 80 { results.removeFirst() }
    }
}

private final class RoutePlayerLayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }

    func show(_ player: AVPlayer) {
        (layer as? AVPlayerLayer)?.player = player
    }
}

private struct RoutePlayerSurface: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> RoutePlayerLayerView {
        let view = RoutePlayerLayerView()
        view.backgroundColor = .black
        view.show(player)
        return view
    }

    func updateUIView(_ view: RoutePlayerLayerView, context: Context) {}
}

private struct RouteWebSurface: UIViewRepresentable {
    let view: WKWebView

    func makeUIView(context: Context) -> WKWebView { view }
    func updateUIView(_ view: WKWebView, context: Context) {}
}

struct RouteSpikeView: View {
    @StateObject private var model: RouteSpikeModel

    init(configuration: RouteSpikeConfiguration) {
        _model = StateObject(wrappedValue: RouteSpikeModel(configuration: configuration))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text("Route spike #1563 (developer only)")
                .font(.caption.bold())
            HStack(spacing: 4) {
                ZStack {
                    RoutePlayerSurface(player: model.routed)
                    if let web = model.web {
                        RouteWebSurface(view: web).id(ObjectIdentifier(web))
                    }
                }
                RoutePlayerSurface(player: model.direct)
            }
            .frame(height: 110)
            SwiftUI.Text(model.header)
                .font(.caption2.monospaced())
                .lineLimit(4)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(model.results.enumerated()), id: \.offset) { index, line in
                            SwiftUI.Text(line)
                                .font(.system(size: 8, design: .monospaced))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .id(index)
                        }
                    }
                }
                .onChange(of: model.results.count) { _, count in
                    proxy.scrollTo(count - 1, anchor: .bottom)
                }
            }
        }
        .padding(.horizontal, 6)
        .preferredColorScheme(.dark)
        .onAppear { model.start() }
    }
}
#endif
