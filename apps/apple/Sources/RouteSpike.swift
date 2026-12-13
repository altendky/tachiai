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
// Optional launch argument: `-tachiaiSpikeRouteCase` with one of
// all|followup|key|web|closed|two|detect|gateway|control|hold|ear. `followup`
// is key, closed and two. `key` asks which way an HLS key request goes. `all`
// runs every case but the last two. `ear` steps the web video's volume against
// a steady tone from the AVPlayer, then plays two web videos together, for a
// person to judge. The screen is dimmed in all the others. `hold` keeps a routed web video and a
// routed AVPlayer running, so the app can be sent to the background and
// brought back.
//
// The `key-` cases are in KeyRouteSpike.swift (#1641).
//
// Logs, the screen and the readout file in the app's own Documents carry
// states, counts and case names only, never URLs, credentials or keys.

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
        case closed
        case two
        case detect
        case ear
        case key
        case followup
        // The in-app ways to keep the key on the route (#1641).
        case keyRoutes = "key-routes"
        case keyA = "key-a"
        case keyDE = "key-de"
        case keyBC = "key-bc"
        case keyH = "key-h"
        case keyApp = "key-app"
        case keySound = "key-sound"
        case keyLeave = "key-leave"
        case keyDNS = "key-dns"

        var isKeyRoute: Bool { rawValue.hasPrefix("key-") }
    }

    let selection: Case

    static func fromLaunchArguments() -> RouteSpikeConfiguration? {
        let defaults = UserDefaults.standard
        guard defaults.string(forKey: "tachiaiSpike") == "route" else { return nil }
        let raw = defaults.string(forKey: "tachiaiSpikeRouteCase") ?? ""
        return RouteSpikeConfiguration(selection: Case(rawValue: raw) ?? .all)
    }
}

enum RouteSpikeSource {
    static let relayHost = "devstreaming-cdn.apple.com"
    /// Apple's developer HLS example over HTTPS: the routed copy goes through
    /// the peer's relay, and pane B plays it directly.
    static let publicStream = "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8"
    static let origin = "http://media.spike.test:443"
    static let relative = origin + "/rel/master.m3u8"
    static let absolute = origin + "/abs/master.m3u8"
    static let clear = origin + "/rel-clear/master.m3u8"
    static let hosts = "media.spike.test,seg.spike.test,key.spike.test," + RoutespikePublicKeyHost + "," + relayHost
    /// Public test domains whose names all resolve to 127.0.0.1. Inside the
    /// tunnel the peer's origin answers for them; outside, the sentinel does.
    static let loopbackDomains = ["localtest.me", "lvh.me", "127.0.0.1.nip.io"]

    static func originServer(in domain: String) -> String { "http://media.\(domain):443" }
}

private func routeLog(_ message: String) {
    NSLog("TachiaiSpike route %@", message)
}

func shortSeconds(_ value: Double) -> String {
    value.isFinite ? String(format: "%.1f", value) : "-"
}

struct RouteSpikeFailure: Error {
    let stage: String
}

/// One lease of the route bridge over the synthetic peer. The Go calls block,
/// so they run off the main thread; the Go objects are safe to share.
final class SpikeLease: @unchecked Sendable {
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
        let hosts = RouteSpikeSource.hosts
            + [peer.domain, peer.own].filter { !$0.isEmpty }
                .flatMap { domain in ["media", "seg", "key", "keyblock"].map { ",\($0).\(domain)" } }.joined()
        return try await offMain {
            let parsed = try admitRouteImport(bytes: Data(peer.peer.revealProfile().utf8), offered: [.wireguard])
            let transport = try revealRouteTransport(route: parsed)
            let username = secret(), password = secret()
            var failure: NSError?
            guard let route = RoutebridgeNewWireGuard(transport, username, password, secret(), hosts, &failure) else {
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

final class SpikePeer: @unchecked Sendable {
    let peer: RoutespikePeer
    /// The second domain the origin answers for, or nothing.
    let domain: String
    /// A third one, whose names resolve to this device's own network address
    /// outside the tunnel, or nothing.
    let own: String

    private init(_ peer: RoutespikePeer, domain: String, own: String) {
        self.peer = peer
        self.domain = domain
        self.own = own
    }

    static func start(domain: String, own: String = "") async throws -> SpikePeer {
        try await offMain {
            var failure: NSError?
            let domains = [domain, own].filter { !$0.isEmpty }.joined(separator: ",")
            guard let peer = RoutespikeStartPeer(RouteSpikeSource.relayHost, domains, &failure) else {
                throw RouteSpikeFailure(stage: "peer")
            }
            return SpikePeer(peer, domain: domain, own: own)
        }
    }

    func close() async { await offMainValue { self.peer.close() } }

    func report() -> String {
        let text = peer.report()
        return text.isEmpty ? "nothing" : text
    }

    func detail() -> String { peer.detail() }

    func setUp(_ up: Bool) async -> Bool {
        await offMainValue { (try? self.peer.setUp(up)) != nil }
    }
}

/// Counts requests that reach this device directly instead of the route.
final class SpikeSentinel: @unchecked Sendable {
    let sentinel: RoutespikeSentinel

    init?() {
        var failure: NSError?
        guard let sentinel = RoutespikeStartSentinel(&failure) else { return nil }
        self.sentinel = sentinel
    }

    func report() -> String {
        let text = sentinel.report()
        return text.isEmpty ? "none" : text
    }

    func detail() -> String { sentinel.detail() }

    func listenOnOwnAddress() async -> String { await offMainValue { self.sentinel.listenOnOwnAddress() } }
}

final class SpikeGateway: @unchecked Sendable {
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
struct WebState {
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
    /// Seconds from the page's start of a load to its first playing event.
    var startup = -1.0
    var hls = ""
    var source = ""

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
        startup = number("startup")
        hls = raw["hls"] as? String ?? ""
        source = raw["source"] as? String ?? ""
    }

    var line: String {
        "t \(shortSeconds(time)) ready \(ready) err \(error) \(paused ? "paused" : "running") buf \(shortSeconds(bufferedEnd)) "
            + "seek \(shortSeconds(seekStart))-\(shortSeconds(seekEnd)) \(size) play \(play) [\(events)]"
            + (hls.isEmpty ? "" : " hls \(hls)")
    }
}

@MainActor
final class RouteSpikeModel: ObservableObject {
    @Published var header = "starting"
    @Published private(set) var results: [String] = []
    @Published var webs: [WKWebView] = []
    @Published private(set) var cue = ""
    @Published private(set) var done = false
    /// The AVPlayers of the key-route cases, each with a pane of its own.
    @Published var players: [AVPlayer] = []
    /// Nobody watches or listens, so the screen may be dimmed.
    var unattended: Bool { configuration.selection != .ear }
    /// Pane A when it is an AVPlayer (the gateway and control cases).
    let routed = AVPlayer()
    /// Pane B, always an ordinary AVPlayer that goes direct.
    let direct = AVPlayer()

    let configuration: RouteSpikeConfiguration
    var sentinel: SpikeSentinel?
    private var started = false
    private let startedAt = Date()
    var directInterruptions = 0
    var returns = 0
    private var observers: [any NSObjectProtocol] = []

    init(configuration: RouteSpikeConfiguration) {
        self.configuration = configuration
    }

    func start() {
        guard !started else { return }
        started = true
        try? FileManager.default.removeItem(at: Self.readout)
        UIApplication.shared.isIdleTimerDisabled = true
        observe()
        setAudioSession(mixing: true)
        direct.volume = 0.3
        if !configuration.selection.isKeyRoute, let url = URL(string: RouteSpikeSource.publicStream) {
            direct.replaceCurrentItem(with: AVPlayerItem(url: url))
            direct.actionAtItemEnd = .none
            direct.play()
        }
        Task { await run() }
    }

    // MARK: Cases

    private func run() async {
        do {
            let domain = await findSentinelDomain()
            if configuration.selection.isKeyRoute {
                try await keyRouteCases(domain: domain)
                note("matrix done")
                done = true
                return
            }
            let peer = try await SpikePeer.start(domain: domain)
            note("peer started")
            let selection = configuration.selection
            if selection == .ear {
                await ear(peer)
                return
            }
            if selection == .hold {
                await hold(peer)
                return
            }
            let followup = selection == .all || selection == .followup
            if followup || selection == .key {
                await keyCases(peer)
            }
            if selection == .all || selection == .web {
                await webCase(peer, name: "web abs", source: RouteSpikeSource.absolute, stop: .route, controls: false)
                await webCase(peer, name: "web rel", source: RouteSpikeSource.relative, stop: .tunnel, controls: true)
                await unmixedCase(peer)
            }
            if followup || selection == .closed {
                if !domain.isEmpty {
                    for form in ["abs-clear", "rel-clear"] {
                        await closedCase(peer, name: "closed \(form)", source: RouteSpikeSource.originServer(in: domain) + "/\(form)/master.m3u8", stop: .route)
                    }
                    await closedCase(peer, name: "closed abs-clear, tunnel dark", source: RouteSpikeSource.originServer(in: domain) + "/abs-clear/master.m3u8", stop: .tunnel)
                }
            }
            if selection == .all {
                await closedCase(peer, name: "closed public https", source: RouteSpikeSource.publicStream, stop: .route)
                await closedCase(peer, name: "closed public https, tunnel dark", source: RouteSpikeSource.publicStream, stop: .tunnel)
            }
            if followup || selection == .two {
                await twoCase(peer)
            }
            if selection == .all || selection == .detect {
                await detectCase(peer, stop: .route)
                await detectCase(peer, stop: .tunnel)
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
        done = true
    }

    private enum Stop {
        /// Close the lease: the loopback port refuses.
        case route
        /// Take the peer away: the loopback port still answers.
        case tunnel
    }

    // MARK: Direct requests

    /// A loopback domain that really reaches the sentinel without a route: the
    /// positive control, without which a count of none would mean nothing.
    private func findSentinelDomain() async -> String {
        guard let sentinel = SpikeSentinel() else {
            note("sentinel: port 443 refused; no direct-request count")
            return ""
        }
        self.sentinel = sentinel
        for domain in RouteSpikeSource.loopbackDomains {
            sentinel.sentinel.reset()
            let answer = await fetch(URLSession(configuration: .ephemeral), RouteSpikeSource.originServer(in: domain) + "/ping")
            let seen = sentinel.report()
            sentinel.sentinel.reset()
            if answer.hasPrefix("http 200"), seen.contains("ping=") {
                note("sentinel: ready (loopback only \(sentinel.sentinel.loopbackOnly())); a direct request was counted: \(seen)")
                return domain
            }
            note("sentinel: a test domain did not reach it (\(answer))")
        }
        return ""
    }

    func directRequests() -> String { sentinel?.report() ?? "not counted" }

    /// Stops a playing route, then asks for media the player does not have:
    /// past its buffer, in a fresh load, and in a fresh web view.
    private func closedCase(_ peer: SpikePeer, name: String, source: String, stop: Stop) async {
        begin(name)
        peer.peer.reset()
        sentinel?.sentinel.reset()
        do {
            let lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            guard await loadPage(view) else {
                note("\(name): page did not load")
                _ = await lease.close()
                endWeb()
                return
            }
            _ = await script(view, "return start(source)", ["source": source])
            let playing = await watchWeb(view, name: name, seconds: 40, played: 20)
            note("\(name): \(playing.played > 3 ? "PLAYING" : "NOT PLAYING") \(playing.state.line)")
            note("\(name): peer \(peer.report()) | direct requests \(directRequests())")

            peer.peer.reset()
            sentinel?.sentinel.reset()
            switch stop {
            case .route: _ = await lease.close()
            case .tunnel: _ = await peer.setUp(false)
            }
            let before = await webState(view)
            if before.seekEnd > before.bufferedEnd + 200 {
                let target = before.bufferedEnd + 200
                _ = await script(view, "video.currentTime = target; return true", ["target": target])
                try? await Task.sleep(for: .seconds(25))
                let after = await webState(view)
                let moved = after.time > target + 1 || after.bufferedEnd > target
                note("\(name): sought past the buffer: \(moved ? "LEAKED" : "NOTHING LOADED") \(after.line)")
            } else {
                let halted = await watchHalt(name: name, seconds: 60) {
                    let state = await webState(view)
                    return (state.time, state.line)
                }
                note("\(name): \(halted ? "HALTED" : "STILL ADVANCING") \(await webState(view).line)")
            }
            note("\(name): after stop: peer \(peer.report()) | direct requests \(directRequests())")

            _ = await script(view, "return start(source)", ["source": source])
            let reloaded = await watchWeb(view, name: "\(name) fresh load", seconds: 25, played: 1)
            note("\(name): fresh load, route stopped: \(reloaded.state.ready >= 2 ? "LEAKED" : "NOTHING LOADED") \(reloaded.state.line)")
            endWeb()
            let fresh = makeWeb(lease)
            // From the sentinel's domain, so that a direct load would succeed.
            let server = peer.domain.isEmpty ? RouteSpikeSource.origin : RouteSpikeSource.originServer(in: peer.domain)
            let page = await loadPage(fresh, from: server)
            note("\(name): fresh web view, route stopped: page \(page ? "LEAKED" : "did not load"); peer \(peer.report()) | direct requests \(directRequests())")
            if stop == .tunnel {
                _ = await peer.setUp(true)
                _ = await lease.close()
            }
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }

    /// Two web videos on two routes to two peers, beside the direct AVPlayer.
    /// Both ask for the same host names, so only the route decides which peer
    /// answers; the form in each path shows whose request it was. WebKit can
    /// pause one web video when another with sound starts, so the two start
    /// muted and each step adds sound in one arrangement. A page's clock can
    /// run on without media, so each step also records what each peer served.
    private func twoCase(_ first: SpikePeer) async {
        let name = "two routes"
        begin(name)
        do {
            let second = try await SpikePeer.start(domain: first.domain)
            sentinel?.sentinel.reset()
            let leases = [try await SpikeLease.open(first), try await SpikeLease.open(second)]
            let views = leases.map { makeWeb($0) }
            let base = first.domain.isEmpty ? RouteSpikeSource.origin : RouteSpikeSource.originServer(in: first.domain)

            func step(_ label: String, seconds: Int) async {
                first.peer.reset()
                second.peer.reset()
                let before = [await webState(views[0]), await webState(views[1])]
                try? await Task.sleep(for: .seconds(seconds))
                for index in 0..<2 {
                    let after = await webState(views[index])
                    note("\(name), \(label): web \(index + 1) moved \(shortSeconds(after.time - before[index].time)) s, \(after.line)")
                }
                note("\(name), \(label): peer 1 \(first.report()) | peer 2 \(second.report()) | direct requests \(directRequests()); direct \(directLine())")
            }

            for (index, form) in ["abs-clear-one", "abs-clear-two"].enumerated() {
                guard await loadPage(views[index]) else { throw RouteSpikeFailure(stage: "page \(index + 1)") }
                _ = await script(views[index], "return setMuted(true)")
                _ = await script(views[index], "return start(source)", ["source": "\(base)/\(form)/master.m3u8"])
            }
            /// Both muted and playing, then sound on, web 1 first.
            func sound(_ label: String, both: Bool) async {
                for view in views {
                    _ = await script(view, "setMuted(true); return play()")
                }
                direct.play()
                try? await Task.sleep(for: .seconds(4))
                let interruptions = directInterruptions
                _ = await script(views[0], "return setMuted(false)")
                try? await Task.sleep(for: .seconds(4))
                if both { _ = await script(views[1], "return setMuted(false)") }
                await step(label, seconds: 16)
                note("\(name), \(label): \(directInterruptions - interruptions) interruption notices to the app")
            }

            await step("both muted", seconds: 30)
            await sound("web 1 with sound, web 2 muted", both: false)
            await sound("both with sound, app session mixing", both: true)
            setAudioSession(mixing: false)
            await sound("both with sound, app session not mixing", both: true)
            setAudioSession(mixing: true)
            var types: [String] = []
            for view in views {
                types.append(await script(view, "return setSessionType('ambient')") as? String ?? "-")
            }
            await sound("both with sound, page audio type \(types.joined(separator: "/"))", both: true)
            for view in views {
                _ = await script(view, "setMuted(true); return play()")
            }
            await step("both muted again", seconds: 20)
            _ = await leases[0].close()
            await step("route 1 stopped", seconds: 40)
            _ = await leases[1].close()
            await second.close()
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }

    /// How soon a small request through the route notices that it is dead,
    /// against how soon the page does.
    private func detectCase(_ peer: SpikePeer, stop: Stop) async {
        let name = "detect \(stop)"
        begin(name)
        do {
            let lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            guard await loadPage(view) else { throw RouteSpikeFailure(stage: "page") }
            _ = await script(view, "return start(source)", ["source": RouteSpikeSource.absolute])
            _ = await watchWeb(view, name: name, seconds: 30, played: 10)
            var slowest = 0.0
            for _ in 0..<10 {
                let begun = Date()
                let answer = await probe(lease)
                slowest = max(slowest, Date().timeIntervalSince(begun))
                if !answer.hasPrefix("http 200") { note("\(name): a probe failed while the route was up: \(answer)") }
            }
            let waits = await webState(view).events
            switch stop {
            case .route: _ = await lease.close()
            case .tunnel: _ = await peer.setUp(false)
            }
            let stopped = Date()
            async let page: String = pageHalt(view, since: stopped)
            var answer = "http 200"
            var noticed = 0.0
            while answer.hasPrefix("http 200"), noticed < 60 {
                try? await Task.sleep(for: .milliseconds(500))
                answer = await probe(lease)
                noticed = Date().timeIntervalSince(stopped)
            }
            note("\(name): probe noticed after \(String(format: "%.2f", noticed)) s (\(answer)); slowest healthy probe \(String(format: "%.2f", slowest)) s")
            note("\(name): page \(await page); events before [\(waits)] after [\(await webState(view).events)]")
            if stop == .tunnel {
                _ = await peer.setUp(true)
                let back = Date()
                repeat {
                    try? await Task.sleep(for: .milliseconds(500))
                    answer = await probe(lease)
                } while !answer.hasPrefix("http 200") && Date().timeIntervalSince(back) < 60
                note("\(name): tunnel back: probe answered after \(String(format: "%.1f", Date().timeIntervalSince(back))) s (\(answer))")
                _ = await lease.close()
            }
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }

    private func probe(_ lease: SpikeLease) async -> String {
        // A new session each time, so each probe opens its own tunnel.
        await fetch(session(lease), RouteSpikeSource.origin + "/ping", timeout: 3)
    }

    private func pageHalt(_ view: WKWebView, since: Date) async -> String {
        var last = await webState(view).time
        var moved = Date()
        while Date().timeIntervalSince(since) < 60 {
            try? await Task.sleep(for: .milliseconds(250))
            let now = await webState(view).time
            if abs(now - last) > 0.05 { moved = Date() }
            last = now
            if Date().timeIntervalSince(moved) > 3 {
                return "stopped moving after \(shortSeconds(moved.timeIntervalSince(since))) s"
            }
        }
        return "still moving after 60 s"
    }

    // MARK: By ear

    /// A steady low tone from the AVPlayer at a constant volume, and the web
    /// video's higher tone with a tick each second, whose volume steps.
    private func ear(_ peer: SpikePeer) async {
        begin("ear")
        direct.replaceCurrentItem(with: nil)
        do {
            let tone = try Self.writeTone(hertz: 350, seconds: 120)
            direct.volume = 0.3
            direct.replaceCurrentItem(with: AVPlayerItem(url: tone))
            let lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            guard await loadPage(view) else { throw RouteSpikeFailure(stage: "page") }
            _ = await script(view, "return start(source)", ["source": RouteSpikeSource.clear])
            _ = await watchWeb(view, name: "ear", seconds: 30, played: 1)
            direct.play()
            for round in 1...2 {
                for volume in [1.0, 0.3, 0.0, 1.0] {
                    let back = (await script(view, "return setVolume(value)", ["value": volume]) as? NSNumber)?.doubleValue ?? -1
                    cue = "WEB \(volume)"
                    note("ear round \(round): web volume set \(volume), reads \(back); AVPlayer \(direct.volume) \(directLine())")
                    try? await Task.sleep(for: .seconds(8))
                }
            }
            direct.pause()

            // A second web video with a lower beep, on its own lease.
            let other = try await SpikeLease.open(peer)
            let low = makeWeb(other)
            guard await loadPage(low) else { throw RouteSpikeFailure(stage: "second page") }
            var types: [String] = []
            for view in [view, low] {
                types.append(await script(view, "return setSessionType('ambient')") as? String ?? "-")
            }
            _ = await script(low, "return setMuted(true)")
            _ = await script(low, "return start(source)", ["source": RouteSpikeSource.origin + "/rel-clear-low/master.m3u8"])
            _ = await watchWeb(low, name: "ear two", seconds: 30, played: 1)
            note("ear two: page audio types \(types.joined(separator: "/"))")
            for (label, high, lows, tone) in [
                ("HIGH BEEP", true, false, false), ("LOW BEEP", false, true, false),
                ("HIGH + LOW", true, true, false), ("HIGH + LOW + TONE", true, true, true),
            ] {
                _ = await script(view, "setMuted(!on); return play()", ["on": high])
                _ = await script(low, "setMuted(!on); return play()", ["on": lows])
                if tone { direct.play() }
                cue = label
                let before = [await webState(view).time, await webState(low).time]
                try? await Task.sleep(for: .seconds(8))
                let after = [await webState(view), await webState(low)]
                note("ear two, \(label): high moved \(shortSeconds(after[0].time - before[0])) s muted \(after[0].muted), "
                    + "low moved \(shortSeconds(after[1].time - before[1])) s muted \(after[1].muted), AVPlayer \(directLine())")
            }
            cue = "DONE"
            direct.pause()
            endWeb()
            _ = await lease.close()
            _ = await other.close()
            note("ear done")
        } catch {
            note("ear: failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
    }

    // MARK: Where the key goes

    /// Plays the encrypted clip with the key at one kind of address after
    /// another, then by other means, and records who asked for the key where.
    private func keyCases(_ peer: SpikePeer) async {
        let tunnel = RouteSpikeSource.origin
        let loopback = peer.domain.isEmpty ? nil : RouteSpikeSource.originServer(in: peer.domain)
        await keyCase(peer, name: "key, every name only in the tunnel", source: tunnel + "/abs/master.m3u8")
        if let loopback {
            await keyCase(peer, name: "key, every name resolves to this device", source: loopback + "/abs/master.m3u8")
            await keyCase(peer, name: "key, only its name resolves to this device", source: tunnel + "/abs-keyloop/master.m3u8")
        }
        await keyCase(peer, name: "key, public address nobody answers at", source: tunnel + "/abs-keynet/master.m3u8", seconds: 90)
        await keyCase(peer, name: "key, public https host", source: tunnel + "/abs-keyhttps/master.m3u8")
        if let loopback {
            await keyCase(peer, name: "key, process default proxy set too", source: loopback + "/abs/master.m3u8", processProxy: true)
        }
        let server = loopback ?? tunnel
        await pageCase(peer, server: server)
        await localCase(peer, name: "key, web view on the gateway", source: server + "/rel/master.m3u8", web: true)
        await localCase(peer, name: "key, AVPlayer on the gateway", source: server + "/rel/master.m3u8", web: false)
        await localCase(peer, name: "key, AVPlayer on the gateway, absolute URIs", source: server + "/abs/master.m3u8", web: false)
    }

    func resetCounts(_ peer: SpikePeer) {
        peer.peer.reset()
        sentinel?.sentinel.reset()
    }

    private func noteAskers(_ peer: SpikePeer, _ name: String) {
        note("\(name): route \(peer.report()) | direct \(directRequests())")
        note("\(name): through the route: \(peer.detail())")
        note("\(name): directly: \(sentinel?.detail() ?? "not counted")")
    }

    private func keyCase(_ peer: SpikePeer, name: String, source: String, seconds: Int = 30, processProxy: Bool = false) async {
        begin(name)
        do {
            let lease = try await SpikeLease.open(peer)
            if processProxy { NWParameters.PrivacyContext.default.proxyConfigurations = [lease.proxy] }
            let view = makeWeb(lease)
            if await loadPage(view) {
                resetCounts(peer)
                let begun = Date()
                _ = await script(view, "return start(source)", ["source": source])
                let playing = await watchWeb(view, name: name, seconds: seconds, played: 6)
                let took = Date().timeIntervalSince(begun)
                try? await Task.sleep(for: .seconds(3))
                note("\(name): \(playing.played > 3 ? "PLAYING" : "NOT PLAYING") after \(shortSeconds(took)) s, \(playing.state.line)")
                noteAskers(peer, name)
            } else {
                note("\(name): page did not load")
            }
            if processProxy { NWParameters.PrivacyContext.default.proxyConfigurations = [] }
            _ = await lease.close()
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }

    /// The page loads the clip's parts with its own fetch, and plays a clear
    /// copy through Media Source. It does not decrypt anything.
    private func pageCase(_ peer: SpikePeer, server: String) async {
        let name = "key, fetched by the page"
        begin(name)
        do {
            let lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            if await loadPage(view, from: server) {
                resetCounts(peer)
                let loads = await script(view, "return await pageLoads(source)", ["source": server + "/abs/master.m3u8"]) as? String ?? "-"
                note("\(name): \(loads)")
                noteAskers(peer, name)
                resetCounts(peer)
                let kind = await script(view, "return await playManaged(address)", ["address": server + "/fragmented.mp4"]) as? String ?? "-"
                let playing = await watchWeb(view, name: name, seconds: 15, played: 4)
                note("\(name), media source: \(kind), \(playing.played > 3 ? "PLAYING" : "NOT PLAYING") \(playing.state.line)")
                noteAskers(peer, "\(name), media source")
                _ = await lease.close()
                resetCounts(peer)
                let stopped = await script(view, "return await pageLoads(source)", ["source": server + "/abs/master.m3u8"]) as? String ?? "-"
                note("\(name), route stopped: \(stopped) | route \(peer.report()) | direct \(directRequests())")
            } else {
                note("\(name): page did not load")
                _ = await lease.close()
            }
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }

    /// The same clip from the app's loopback gateway, whose only way out is
    /// the route. The player has no proxy of its own here, and the gateway
    /// changes no playlist.
    private func localCase(_ peer: SpikePeer, name: String, source: String, web: Bool) async {
        begin(name)
        do {
            let lease = try await SpikeLease.open(peer)
            guard let gateway = SpikeGateway(lease, mapURIs: false), let url = gateway.local(source),
                  let page = gateway.local(RouteSpikeSource.origin) else {
                throw RouteSpikeFailure(stage: "gateway")
            }
            resetCounts(peer)
            if web {
                let view = makeWeb(nil)
                guard await loadPage(view, from: page.absoluteString) else { throw RouteSpikeFailure(stage: "page") }
                resetCounts(peer)
                _ = await script(view, "return start(source)", ["source": url.absoluteString])
                let playing = await watchWeb(view, name: name, seconds: 30, played: 6)
                note("\(name): \(playing.played > 3 ? "PLAYING" : "NOT PLAYING") \(playing.state.line)")
            } else {
                routed.volume = 0.3
                routed.replaceCurrentItem(with: AVPlayerItem(url: url))
                routed.play()
                let played = await watchRouted(name: name, seconds: 20, played: 6)
                note("\(name): \(played > 3 ? "PLAYING" : "NOT PLAYING") \(playerLine(routed))")
            }
            noteAskers(peer, name)
            note("\(name): gateway \(gateway.report())")
            routed.replaceCurrentItem(with: nil)
            gateway.gateway.close()
            _ = await lease.close()
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }

    private static func writeTone(hertz: Double, seconds: Double) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("route-spike-tone.wav")
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(44100 * seconds)),
              let samples = buffer.floatChannelData?[0]
        else { throw RouteSpikeFailure(stage: "tone") }
        buffer.frameLength = buffer.frameCapacity
        for index in 0..<Int(buffer.frameLength) {
            samples[index] = Float(0.4 * sin(2 * .pi * hertz * Double(index) / 44100))
        }
        try AVAudioFile(forWriting: url, settings: format.settings).write(from: buffer)
        return url
    }

    // MARK: Web and gateway cases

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
            note("\(name): URLSession with proxy, redirected fetch: \(await fetch(session(lease))); peer saw \(peer.report())")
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
            note("\(name): URLSession with the stopped route: \(await fetch(session(lease))); peer saw \(peer.report())")
        } catch {
            note("\(name): failed at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
    }

    func fetch(_ session: URLSession, _ address: String = RouteSpikeSource.origin + "/moved-ping", timeout: Double = 15) async -> String {
        defer { session.finishTasksAndInvalidate() }
        guard let url = URL(string: address) else { return "-" }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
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

    func session(_ lease: SpikeLease) -> URLSession {
        let proxied = URLSessionConfiguration.ephemeral
        proxied.proxyConfigurations = [lease.proxy]
        return URLSession(configuration: proxied)
    }

    // MARK: The web pane

    func makeWeb(_ lease: SpikeLease?, schemes: [String: any WKURLSchemeHandler] = [:]) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // A fresh store whose proxy is set before its first load.
        let store = WKWebsiteDataStore.nonPersistent()
        if let lease { store.proxyConfigurations = [lease.proxy] }
        configuration.websiteDataStore = store
        configuration.allowsInlineMediaPlayback = true
        for (scheme, handler) in schemes { configuration.setURLSchemeHandler(handler, forURLScheme: scheme) }
        configuration.mediaTypesRequiringUserActionForPlayback = []
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isInspectable = true
        view.isOpaque = false
        view.backgroundColor = .black
        webs.append(view)
        return view
    }

    func endWeb() {
        for web in webs {
            web.stopLoading()
            web.loadHTMLString("", baseURL: nil)
        }
        webs = []
    }

    func loadPage(_ view: WKWebView, from server: String = RouteSpikeSource.origin) async -> Bool {
        guard let url = URL(string: server + "/player.html") else { return false }
        view.load(URLRequest(url: url, timeoutInterval: 20))
        for _ in 0..<40 {
            try? await Task.sleep(for: .milliseconds(500))
            if await script(view, "return typeof state") as? String == "function" { return true }
        }
        return false
    }

    func script(_ view: WKWebView, _ body: String, _ arguments: [String: Any] = [:]) async -> Any? {
        try? await view.callAsyncJavaScript(body, arguments: arguments, in: nil, contentWorld: .page)
    }

    func webState(_ view: WKWebView) async -> WebState {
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
            if progress >= played || state.error > 0 { break }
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

    func watchRouted(name: String, seconds: Int, played: Double) async -> Double {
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

    func playerLine(_ player: AVPlayer) -> String {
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

    func setAudioSession(mixing: Bool) {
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

    /// The readout, for a device whose log does not carry the app's lines.
    private static let readout = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("route-spike.txt")

    private func elapsed() -> Int { Int(Date().timeIntervalSince(startedAt)) }

    func begin(_ name: String) {
        header = name
        note("== \(name)")
    }

    func note(_ text: String) {
        let line = "t=\(elapsed()) \(text)"
        routeLog(line)
        if let file = try? FileHandle(forWritingTo: Self.readout) {
            _ = try? file.seekToEnd()
            try? file.write(contentsOf: Data((line + "\n").utf8))
            try? file.close()
        } else {
            try? Data((line + "\n").utf8).write(to: Self.readout)
        }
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
    /// The user's brightness, while the screen is dimmed.
    @State private var brightness: CGFloat?
    @Environment(\.scenePhase) private var phase

    init(configuration: RouteSpikeConfiguration) {
        _model = StateObject(wrappedValue: RouteSpikeModel(configuration: configuration))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text("Route spike #1563 (developer only)")
                .font(.caption.bold())
            HStack(spacing: 4) {
                if model.webs.isEmpty, model.players.isEmpty {
                    RoutePlayerSurface(player: model.routed)
                } else {
                    ForEach(model.players, id: \.self) { player in
                        RoutePlayerSurface(player: player)
                    }
                    ForEach(model.webs, id: \.self) { web in
                        RouteWebSurface(view: web)
                    }
                }
                RoutePlayerSurface(player: model.direct)
            }
            .frame(height: 110)
            if !model.cue.isEmpty {
                SwiftUI.Text(model.cue)
                    .font(.system(size: 44, weight: .bold))
            }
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
        .onChange(of: dims, initial: true) { _, dims in dim(dims) }
    }

    private var dims: Bool { phase == .active && model.unattended && !model.done }

    private func dim(_ dims: Bool) {
        if dims {
            if brightness == nil { brightness = UIScreen.main.brightness }
            UIScreen.main.brightness = 0.05
        } else if let before = brightness {
            UIScreen.main.brightness = before
            brightness = nil
        }
    }
}
#endif
