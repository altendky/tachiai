// Developer-only comparison for #1641: the ways to play an encrypted HLS clip
// inside the app so that the key is asked for on the clip's route. It extends
// the route spike (RouteSpike.swift) with one unattended case per way, against
// the same synthetic peers and the spike's own clips. No provider is contacted.
//
// The letters are the issue's:
// - A: an AVPlayer on the app's loopback gateway, which maps absolute URIs;
// - B: the app's own page with hls.js, which fetches and decrypts by itself;
// - C: the same, with the app loading every part for the page;
// - D: a routed web view whose playlist carries the key itself as `data:`;
// - E: the same, with the key at a scheme the app serves;
// - H: AVContentKeySession asked for the key, the rest through the gateway.
// D and E come twice: with a clip already written that way, which asks only
// whether iOS accepts such a key line, and with the app serving the ordinary
// playlist after changing its key line, which is what a product would do.
//
// This is our own clip with throwaway keys. Passing its keys through the app,
// or changing its playlist, is no approval to do so with a provider's stream.
//
// `-tachiaiSpikeRouteCase` key-a|key-de|key-bc|key-h|key-app|key-sound|key-leave,
// or key-routes for all of those but the last. key-leave needs somebody to
// leave the app and come back when the readout says so. key-dns belongs to
// the DNS profile test in routespike/key-host-block.mobileconfig.

#if os(iOS) && DEBUG
@preconcurrency import AVFoundation
import os
@preconcurrency import Routespike
import UIKit
import WebKit

/// What the app fetches itself, always through one route.
private final class SpikeLoader: Sendable {
    struct Answer: Sendable {
        let data: Data
        let status: Int
        let type: String
        let address: String
    }

    private let session: URLSession

    init(_ lease: SpikeLease) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.proxyConfigurations = [lease.proxy]
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 10
        session = URLSession(configuration: configuration)
    }

    func load(_ address: String) async -> Answer? {
        guard let url = URL(string: address), let (data, response) = try? await session.data(from: url),
              let http = response as? HTTPURLResponse else { return nil }
        return Answer(data: data, status: http.statusCode, type: http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream",
                      address: http.url?.absoluteString ?? address)
    }

    func close() { session.invalidateAndCancel() }
}

/// Answers one web view's requests for the app's own schemes.
@MainActor
private final class SpikeSchemeHandler: NSObject, WKURLSchemeHandler {
    static let page = "tachiaiapp"
    static let clip = "tachiaiclip"
    static let key = RoutespikeKeyScheme

    /// How the app writes a playlist's key line.
    enum KeyLine {
        case data, scheme
    }

    private let loader: SpikeLoader
    private let keyLine: KeyLine
    private let keyHost: String
    private var keys: [String: Data] = [:]
    private var active: Set<ObjectIdentifier> = []
    private(set) var asked: [String: Int] = [:]

    init(loader: SpikeLoader, keyLine: KeyLine, keyHost: String) {
        self.loader = loader
        self.keyLine = keyLine
        self.keyHost = keyHost
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        let id = ObjectIdentifier(urlSchemeTask)
        active.insert(id)
        let request = urlSchemeTask.request
        Task {
            let answer = await self.answer(request)
            guard self.active.remove(id) != nil else { return }
            guard let answer, let url = request.url, let response = Self.response(url, answer, range: request.value(forHTTPHeaderField: "Range")) else {
                urlSchemeTask.didFailWithError(URLError(.cannotConnectToHost))
                return
            }
            urlSchemeTask.didReceive(response.head)
            urlSchemeTask.didReceive(response.body)
            urlSchemeTask.didFinish()
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
        active.remove(ObjectIdentifier(urlSchemeTask))
    }

    private static func response(_ url: URL, _ answer: SpikeLoader.Answer, range: String?) -> (head: HTTPURLResponse, body: Data)? {
        var body = answer.data
        var status = answer.status
        var headers = ["Content-Type": answer.type, "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*",
                       "Accept-Ranges": "bytes", "X-Address": answer.address]
        if status == 200, let range, range.hasPrefix("bytes=") {
            let ends = range.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
            let total = body.count
            if let first = ends.first.flatMap({ Int($0) }), first < total {
                let last = min(ends.count > 1 ? Int(ends[1]) ?? total - 1 : total - 1, total - 1)
                if first <= last {
                    body = body.subdata(in: first..<(last + 1))
                    status = 206
                    headers["Content-Range"] = "bytes \(first)-\(last)/\(total)"
                }
            }
        }
        headers["Content-Length"] = String(body.count)
        guard let head = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else { return nil }
        return (head, body)
    }

    private func answer(_ request: URLRequest) async -> SpikeLoader.Answer? {
        guard let url = request.url, let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        func own(_ data: Data?, _ type: String) -> SpikeLoader.Answer? {
            data.map { SpikeLoader.Answer(data: $0, status: 200, type: type, address: "") }
        }
        switch parts.scheme {
        case Self.page:
            count("page")
            switch parts.path {
            case "/player.html": return own(RoutespikePlayerPage(), "text/html; charset=utf-8")
            case "/hls.js": return own(RoutespikeHlsScript(), "text/javascript; charset=utf-8")
            case "/load":
                guard let address = parts.queryItems?.first(where: { $0.name == "address" })?.value else { return nil }
                count("part")
                return await loader.load(address)
            default: return nil
            }
        case Self.key:
            count("key")
            return await loader.load("http://\(keyHost):443\(parts.path)")
        case Self.clip:
            count("playlist")
            guard let found = await loader.load("http://\(parts.host ?? ""):443\(parts.path)"), found.status == 200 else { return nil }
            return await rewritten(found)
        default:
            return nil
        }
    }

    private func count(_ what: String) { asked[what, default: 0] += 1 }

    func report() -> String {
        asked.isEmpty ? "nothing" : asked.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", ")
    }

    /// Our own playlist with its variant pointed back at the app and its key
    /// lines changed. Segment addresses stay as they are, for the web view to
    /// fetch through its own route.
    private func rewritten(_ playlist: SpikeLoader.Answer) async -> SpikeLoader.Answer? {
        guard let text = String(data: playlist.data, encoding: .utf8) else { return nil }
        var lines: [String] = []
        var variant = false
        for line in text.components(separatedBy: "\n") {
            if variant, let url = URL(string: line), let host = url.host() {
                lines.append("\(Self.clip)://\(host)\(url.path())")
            } else if line.hasPrefix("#EXT-X-KEY"), let start = line.range(of: "URI=\""),
                      let end = line.range(of: "\"", range: start.upperBound..<line.endIndex) {
                let uri = String(line[start.upperBound..<end.lowerBound])
                guard let changed = await keyURI(uri) else { return nil }
                lines.append("\(line[..<start.upperBound])\(changed)\(line[end.lowerBound...])")
            } else {
                lines.append(line)
            }
            variant = line.hasPrefix("#EXT-X-STREAM-INF")
        }
        return SpikeLoader.Answer(data: Data(lines.joined(separator: "\n").utf8), status: 200, type: playlist.type, address: "")
    }

    private func keyURI(_ uri: String) async -> String? {
        switch keyLine {
        case .scheme:
            return URL(string: uri).map { "\(Self.key)://key\($0.path())" }
        case .data:
            if keys[uri] == nil {
                guard let found = await loader.load(uri), found.status == 200 else { return nil }
                keys[uri] = found.data
            }
            return keys[uri].map { "data:application/octet-stream;base64,\($0.base64EncodedString())" }
        }
    }
}

/// Supplies our clip's key when AVFoundation asks the app for one.
private final class SpikeKeySession: NSObject, AVContentKeySessionDelegate, @unchecked Sendable {
    private let session = AVContentKeySession(keySystem: .clearKey)
    private let key: Data
    private let lock = NSLock()
    private var events: [String: Int] = [:]

    init(key: Data) {
        self.key = key
        super.init()
        session.setDelegate(self, queue: DispatchQueue(label: "net.fstab.tachiai.spike.key"))
    }

    func add(_ asset: AVURLAsset) { session.addContentKeyRecipient(asset) }

    func report() -> String {
        lock.withLock {
            events.isEmpty ? "never asked" : events.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", ")
        }
    }

    private func count(_ what: String) { lock.withLock { events[what, default: 0] += 1 } }

    func contentKeySession(_ session: AVContentKeySession, didProvide keyRequest: AVContentKeyRequest) {
        let scheme = (keyRequest.identifier as? String).flatMap { URL(string: $0)?.scheme } ?? "no address"
        count("asked for \(scheme) key")
        keyRequest.processContentKeyResponse(AVContentKeyResponse(clearKeyData: key, initializationVector: nil))
    }

    func contentKeySession(_ session: AVContentKeySession, contentKeyRequestDidSucceed keyRequest: AVContentKeyRequest) {
        count("succeeded")
    }

    func contentKeySession(_ session: AVContentKeySession, contentKeyRequest keyRequest: AVContentKeyRequest, didFailWithError err: any Error) {
        count("failed \((err as NSError).code)")
    }
}

/// One way to play the clip, on a route of its own.
@MainActor
private final class KeyFeed {
    enum Way {
        /// The ordinary clip in a routed web view, whose key leaves the route.
        case unchanged
        case gateway
        case dataClip, schemeClip
        case dataApp, schemeApp
        case page, appPage

        var label: String {
            switch self {
            case .unchanged: "unchanged web view"
            case .gateway: "A"
            case .dataClip: "D (clip)"
            case .schemeClip: "E (clip)"
            case .dataApp: "D (app)"
            case .schemeApp: "E (app)"
            case .page: "B"
            case .appPage: "C"
            }
        }

        var words: String {
            switch self {
            case .dataClip: "-keydata"
            case .schemeClip: "-keyscheme"
            case .appPage: "-nocors"
            default: ""
            }
        }
    }

    let way: Way
    let live: Bool
    let peer: SpikePeer
    let lease: SpikeLease
    let form: String
    let label: String
    var gateway: SpikeGateway?
    var player: AVPlayer?
    var web: WKWebView?
    var loader: SpikeLoader?
    var handler: SpikeSchemeHandler?
    var startup: Double?
    var begun = Date()
    /// The clip's address as the player is given it.
    var source = ""

    init(way: Way, live: Bool, peer: SpikePeer, lease: SpikeLease, tag: String, extra: String) {
        self.way = way
        self.live = live
        self.peer = peer
        self.lease = lease
        form = "abs-rotate" + (live ? "" : "-replay") + way.words + extra + "-" + tag
        label = "\(way.label) \(live ? "live" : "replay")"
    }
}

private struct KeySpot {
    var time = -1.0
    var playing = false
    var buffered = -1.0
    var seekStart = -1.0
    var seekEnd = -1.0
    var failed = false
    var line = ""
}

extension RouteSpikeModel {
    // MARK: Which cases

    func keyRouteCases(domain: String) async throws {
        let selection = configuration.selection
        let available = os_proc_available_memory()
        var own = ""
        if selection != .keyDNS, let sentinel {
            own = await sentinel.listenOnOwnAddress()
            if !own.isEmpty {
                resetDirect()
                let answer = await fetch(URLSession(configuration: .ephemeral), RouteSpikeSource.originServer(in: own) + "/ping", timeout: 10)
                let reached = answer.hasPrefix("http 200") && sentinel.report().contains("ping=")
                note("own address: \(reached ? "ready, a direct request was counted" : "not usable (\(answer))")")
                if !reached { own = "" }
                resetDirect()
            } else {
                note("own address: none to listen on")
            }
        }
        // The DNS profile names one fixed host, so that case has a fixed domain.
        let keyDomain = selection == .keyDNS ? "localtest.me" : domain
        let peers = [try await SpikePeer.start(domain: keyDomain, own: own), try await SpikePeer.start(domain: keyDomain, own: own)]
        note("two peers started; audio types and volumes are as each case sets them")

        let all = selection == .keyRoutes
        if selection == .keyDNS { await dnsCase(peers[0]) }
        if selection != .keyDNS, selection != .keyLeave { await controlCases(peers[0]) }
        if all || selection == .keyA {
            await twoGateways(peers)
            await wayCase(peers[0], .gateway, live: true)
        }
        if all || selection == .keyDE {
            for way in [KeyFeed.Way.dataClip, .schemeClip] {
                await wayCase(peers[0], way, live: false)
                await wayCase(peers[0], way, live: true)
            }
        }
        if all || selection == .keyBC {
            await wayCase(peers[0], .page, live: false)
            await wayCase(peers[0], .page, live: true)
            await wayCase(peers[0], .appPage, live: false)
            await wayCase(peers[0], .appPage, live: true)
            await playOnly(peers[0], .page, extra: "-nocors", name: "B without CORS headers")
        }
        if all || selection == .keyH { await sessionCases(peers[0]) }
        if all || selection == .keyApp {
            for way in [KeyFeed.Way.dataApp, .schemeApp] {
                await wayCase(peers[0], way, live: false)
                await wayCase(peers[0], way, live: true)
            }
        }
        if all || selection == .keySound { await soundCases(peers) }
        if selection == .keyLeave { await leaveCases(peers) }
        note("app memory: \(megabytes(available - os_proc_available_memory())) MB more than at the start, all players closed")
        for peer in peers { await peer.close() }
    }

    private func megabytes(_ bytes: Int) -> String { String(format: "%.0f", Double(bytes) / 1_048_576) }

    private func resetDirect() { sentinel?.sentinel.reset() }

    /// Replays use the names that resolve to 127.0.0.1 and live clips the ones
    /// that resolve to the device's own address, so each way is seen with both.
    private func server(_ peer: SpikePeer, live: Bool) -> (base: String, domain: String, name: String) {
        if live, !peer.own.isEmpty { return (RouteSpikeSource.originServer(in: peer.own), peer.own, "own address") }
        if !peer.domain.isEmpty { return (RouteSpikeSource.originServer(in: peer.domain), peer.domain, "loopback address") }
        return (RouteSpikeSource.origin, "spike.test", "tunnel only, direct requests invisible")
    }

    // MARK: One feed

    private func open(_ way: KeyFeed.Way, live: Bool, peer: SpikePeer, tag: String, extra: String = "") async throws -> KeyFeed {
        let feed = KeyFeed(way: way, live: live, peer: peer, lease: try await SpikeLease.open(peer), tag: tag, extra: extra)
        // The tunnel's handshake is not part of any start-up time.
        _ = await fetch(session(feed.lease), RouteSpikeSource.origin + "/ping")
        let server = server(peer, live: live)
        feed.source = "\(server.base)/\(feed.form)/master.m3u8"
        if way == .gateway {
            guard let gateway = SpikeGateway(feed.lease, mapURIs: true), let url = gateway.local(feed.source) else {
                throw RouteSpikeFailure(stage: "gateway")
            }
            feed.gateway = gateway
            feed.source = url.absoluteString
            let player = AVPlayer()
            player.volume = 0
            feed.player = player
            players.append(player)
            return feed
        }
        var schemes: [String: any WKURLSchemeHandler] = [:]
        var page = server.base
        if way != .unchanged, way != .page, way != .dataClip {
            let loader = SpikeLoader(feed.lease)
            let handler = SpikeSchemeHandler(loader: loader, keyLine: way == .dataApp ? .data : .scheme, keyHost: "key.\(server.domain)")
            feed.loader = loader
            feed.handler = handler
            schemes = [SpikeSchemeHandler.key: handler]
            if way == .appPage {
                schemes[SpikeSchemeHandler.page] = handler
                page = SpikeSchemeHandler.page + "://app"
            } else if way != .schemeClip {
                schemes[SpikeSchemeHandler.clip] = handler
                feed.source = "\(SpikeSchemeHandler.clip)://media.\(server.domain)/\(feed.form)/master.m3u8"
            }
        }
        let view = makeWeb(feed.lease, schemes: schemes)
        feed.web = view
        guard await loadPage(view, from: page) else {
            await close(feed)
            throw RouteSpikeFailure(stage: "page")
        }
        _ = await script(view, "return setMuted(true)")
        return feed
    }

    private func start(_ feed: KeyFeed) async {
        feed.begun = Date()
        feed.startup = nil
        if let player = feed.player, let url = URL(string: feed.source) {
            player.replaceCurrentItem(with: AVPlayerItem(url: url))
            player.play()
        } else if let view = feed.web {
            if feed.way == .page || feed.way == .appPage {
                let kind = await script(view, "return await startManaged(source, app)", ["source": feed.source, "app": feed.way == .appPage]) as? String
                note("\(feed.label): page player: \(kind ?? "no answer")")
            } else {
                _ = await script(view, "return start(source)", ["source": feed.source])
            }
        }
    }

    private func close(_ feed: KeyFeed) async {
        if let player = feed.player {
            player.replaceCurrentItem(with: nil)
            players.removeAll { $0 === player }
        }
        if let view = feed.web {
            view.stopLoading()
            view.loadHTMLString("", baseURL: nil)
            webs.removeAll { $0 === view }
        }
        feed.gateway?.gateway.close()
        feed.loader?.close()
        _ = await feed.lease.close()
    }

    private func spot(_ feed: KeyFeed) async -> KeySpot {
        if let player = feed.player {
            let item = player.currentItem
            let seekable = item?.seekableTimeRanges.last?.timeRangeValue
            return KeySpot(
                time: player.currentTime().seconds, playing: player.timeControlStatus == .playing,
                buffered: item?.loadedTimeRanges.last?.timeRangeValue.end.seconds ?? -1,
                seekStart: seekable?.start.seconds ?? -1, seekEnd: seekable?.end.seconds ?? -1,
                failed: item?.status == .failed, line: playerLine(player)
            )
        }
        guard let view = feed.web else { return KeySpot() }
        let state = await webState(view)
        if feed.startup == nil, state.startup >= 0 { feed.startup = state.startup }
        return KeySpot(time: state.time, playing: state.ready >= 3 && !state.paused, buffered: state.bufferedEnd,
                       seekStart: state.seekStart, seekEnd: state.seekEnd, failed: state.error > 0, line: state.line)
    }

    /// Waits until the feed has moved for `played` seconds.
    private func watch(_ feed: KeyFeed, seconds: Double, played: Double) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        var origin: Double?
        while Date() < deadline {
            let now = await spot(feed)
            header = "\(feed.label)\n\(now.line)"
            if now.playing, origin == nil {
                origin = now.time
                if feed.player != nil, feed.startup == nil { feed.startup = Date().timeIntervalSince(feed.begun) }
            }
            if let origin, now.time - origin >= played { return true }
            if now.failed { return false }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return false
    }

    /// Seconds until the feed moves on from near `target`.
    private func seek(_ feed: KeyFeed, to target: Double, seconds: Double = 20) async -> Double? {
        let begun = Date()
        if let player = feed.player {
            _ = await player.seek(to: CMTime(seconds: target, preferredTimescale: 600))
            player.play()
        } else if let view = feed.web {
            _ = await script(view, "return seekTo(seconds)", ["seconds": target])
        }
        var landed: Double?
        while Date().timeIntervalSince(begun) < seconds {
            let now = await spot(feed)
            if abs(now.time - target) < 10 {
                if let first = landed, now.time - first > 0.3 { return Date().timeIntervalSince(begun) }
                if landed == nil { landed = now.time }
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return nil
    }

    /// How far each feed moved in the same stretch of time.
    private func moved(_ feeds: [KeyFeed], seconds: Double) async -> [Double] {
        var before: [Double] = []
        for feed in feeds { before.append(await spot(feed).time) }
        try? await Task.sleep(for: .seconds(seconds))
        var result: [Double] = []
        for (index, feed) in feeds.enumerated() { result.append(await spot(feed).time - before[index]) }
        return result
    }

    private func noteServed(_ name: String, _ peers: [SpikePeer]) {
        for (index, peer) in peers.enumerated() {
            let forms = peer.peer.forms()
            note("\(name): route \(index + 1): \(forms.isEmpty ? "nothing" : forms)")
        }
        let forms = sentinel?.sentinel.forms() ?? ""
        note("\(name): direct: \(directRequests())\(forms.isEmpty ? "" : " (\(forms))")")
    }

    private func reset(_ peers: [SpikePeer]) {
        for peer in peers { peer.peer.reset() }
        resetDirect()
    }

    private func seconds(_ value: Double?) -> String { value.map { String(format: "%.2f s", $0) } ?? "never" }

    /// Asks a feed whose route has stopped for media it does not have, then
    /// loads the clip afresh. Only the in-memory buffer may still play.
    private func afterStop(_ feed: KeyFeed, _ peers: [SpikePeer]) async {
        var far = "not tried"
        if !feed.live {
            let target = min(max(await spot(feed).buffered + 600, 1500), 3500)
            let moved = await seek(feed, to: target, seconds: 12)
            far = moved == nil ? "NOTHING LOADED" : "LEAKED"
        }
        await start(feed)
        let again = await watch(feed, seconds: 10, played: 1)
        note("RESULT \(feed.label), route stopped: past the buffer \(far); fresh load \(again ? "LEAKED" : "NOTHING LOADED"); \(await spot(feed).line)")
        noteServed("\(feed.label), route stopped", peers)
    }

    // MARK: A, B, C, D and E, one at a time

    private func wayCase(_ peer: SpikePeer, _ way: KeyFeed.Way, live: Bool) async {
        let name = "\(way.label) \(live ? "live" : "replay")"
        begin("\(name), \(server(peer, live: live).name)")
        let available = os_proc_available_memory()
        do {
            let feed = try await open(way, live: live, peer: peer, tag: "one")
            reset([peer])
            await start(feed)
            let playing = await watch(feed, seconds: 35, played: 6)
            note("\(name): \(playing ? "PLAYING" : "NOT PLAYING") \(await spot(feed).line)")
            noteServed("\(name), start", [peer])
            var sought: Double?
            if playing {
                reset([peer])
                let now = await spot(feed)
                sought = await seek(feed, to: live ? max(now.seekStart + 1, now.time - 8) : 600)
                // Long enough to need the clip's next key.
                let on = await moved([feed], seconds: 18)
                note("\(name): moved \(shortSeconds(on[0])) s in the 18 s after the seek; \(await spot(feed).line)")
                noteServed("\(name), after the seek", [peer])
            }
            note("RESULT \(name): \(playing ? "plays" : "DOES NOT PLAY"), started in \(seconds(feed.startup)), seek \(playing ? seconds(sought) : "not tried"), "
                + "app memory +\(megabytes(available - os_proc_available_memory())) MB"
                + (feed.handler.map { ", app served \($0.report())" } ?? ""))
            _ = await feed.lease.close()
            reset([peer])
            await afterStop(feed, [peer])
            await close(feed)
        } catch {
            note("RESULT \(name): FAILED at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
            endWeb()
        }
    }

    private func playOnly(_ peer: SpikePeer, _ way: KeyFeed.Way, live: Bool = false, extra: String = "", name: String) async {
        begin(name)
        do {
            let feed = try await open(way, live: live, peer: peer, tag: "one", extra: extra)
            reset([peer])
            await start(feed)
            let playing = await watch(feed, seconds: 15, played: 4)
            note("RESULT \(name): \(playing ? "plays" : "does not play"); \(await spot(feed).line)")
            noteServed(name, [peer])
            await close(feed)
        } catch {
            note("RESULT \(name): FAILED at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
            endWeb()
        }
    }

    /// The known leak, so that a count of none below means something.
    private func controlCases(_ peer: SpikePeer) async {
        for live in [false, true] {
            await playOnly(peer, .unchanged, live: live, name: "control: unchanged clip, \(server(peer, live: live).name)")
        }
    }

    // MARK: A twice at once

    private func twoGateways(_ peers: [SpikePeer]) async {
        let name = "A twice"
        begin("\(name): replay on route 1, live on route 2")
        let available = os_proc_available_memory()
        do {
            let first = try await open(.gateway, live: false, peer: peers[0], tag: "one")
            let second = try await open(.gateway, live: true, peer: peers[1], tag: "low")
            let feeds = [first, second]
            reset(peers)
            await start(first)
            await start(second)
            async let one = watch(first, seconds: 35, played: 6)
            async let two = watch(second, seconds: 35, played: 6)
            let playing = [await one, await two]
            for (index, feed) in feeds.enumerated() {
                note("RESULT \(name), \(feed.label): \(playing[index] ? "plays" : "DOES NOT PLAY"), started in \(seconds(feed.startup)); \(await spot(feed).line)")
            }
            noteServed("\(name), start", peers)

            reset(peers)
            let back = await spot(second)
            async let far = seek(first, to: 600)
            async let near = seek(second, to: max(back.seekStart + 1, back.time - 8))
            note("RESULT \(name): seek \(seconds(await far)) in the replay, \(seconds(await near)) in the live clip")
            let on = await moved(feeds, seconds: 20)
            note("\(name): moved \(shortSeconds(on[0])) s and \(shortSeconds(on[1])) s in 20 s; app memory +\(megabytes(available - os_proc_available_memory())) MB")
            noteServed("\(name), after the seeks", peers)

            _ = await first.lease.close()
            reset(peers)
            await afterStop(first, peers)
            let other = await moved(feeds, seconds: 10)
            note("RESULT \(name), route 1 stopped: the replay moved \(shortSeconds(other[0])) s and the live clip \(shortSeconds(other[1])) s in 10 s")
            _ = await second.lease.close()
            reset(peers)
            await afterStop(second, peers)
            for feed in feeds { await close(feed) }
        } catch {
            note("RESULT \(name): FAILED at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
    }

    // MARK: H

    /// AVPlayer on the gateway, which changes nothing here: the playlist's own
    /// relative segments stay on the gateway, and only the key names another
    /// host. Without a key session that request goes out directly.
    private func sessionCases(_ peer: SpikePeer) async {
        for (form, session, name) in [
            ("rel-keyloop-h", false, "H control, no key session, http key"),
            ("rel-keyloop-h", true, "H, key session, http key"),
            ("rel-keyhttps-h", true, "H, key session, https key"),
        ] {
            begin(name)
            do {
                let lease = try await SpikeLease.open(peer)
                let loader = SpikeLoader(lease)
                guard let key = await loader.load(RouteSpikeSource.origin + "/rel/key.bin"), key.status == 200,
                      let gateway = SpikeGateway(lease, mapURIs: false),
                      let url = gateway.local("\(RouteSpikeSource.origin)/\(form)/master.m3u8")
                else { throw RouteSpikeFailure(stage: "gateway") }
                reset([peer])
                let asset = AVURLAsset(url: url)
                let keys = session ? SpikeKeySession(key: key.data) : nil
                keys?.add(asset)
                routed.volume = 0
                players.append(routed)
                routed.replaceCurrentItem(with: AVPlayerItem(asset: asset))
                routed.play()
                let played = await watchRouted(name: name, seconds: 25, played: 8)
                note("RESULT \(name): \(played > 4 ? "plays" : "does not play"); key session: \(keys?.report() ?? "none"); \(playerLine(routed))")
                noteServed(name, [peer])
                routed.replaceCurrentItem(with: nil)
                players.removeAll { $0 === routed }
                gateway.gateway.close()
                loader.close()
                _ = await lease.close()
            } catch {
                note("RESULT \(name): FAILED at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
            }
        }
    }

    // MARK: Two feeds with sound

    private func setSound(_ feed: KeyFeed, on: Bool) async {
        if let player = feed.player {
            player.volume = on ? 0.3 : 0
        } else if let view = feed.web {
            _ = await script(view, "setVolume(0.3); return setMuted(!on)", ["on": on])
        }
    }

    private func resume(_ feed: KeyFeed) async {
        if let player = feed.player {
            player.play()
        } else if let view = feed.web {
            _ = await script(view, "return play()")
        }
    }

    private func soundCases(_ peers: [SpikePeer]) async {
        for way in [KeyFeed.Way.gateway, .dataClip, .page] {
            let name = "sound A + \(way.label)"
            begin(name)
            do {
                let feeds = [
                    try await open(.gateway, live: false, peer: peers[0], tag: "one"),
                    try await open(way, live: false, peer: peers[1], tag: "low"),
                ]
                for feed in feeds { await start(feed) }
                for feed in feeds { _ = await watch(feed, seconds: 30, played: 2) }
                for (turn, order) in [[0, 1], [1, 0]].enumerated() {
                    for feed in feeds {
                        await setSound(feed, on: false)
                        await resume(feed)
                    }
                    try? await Task.sleep(for: .seconds(3))
                    let interruptions = directInterruptions
                    for index in order {
                        await setSound(feeds[index], on: true)
                        try? await Task.sleep(for: .seconds(3))
                    }
                    let on = await moved(feeds, seconds: 8)
                    note("RESULT \(name), sound on \(turn == 0 ? "A" : "the other") first, page audio type auto: moved \(shortSeconds(on[0])) s and \(shortSeconds(on[1])) s in 8 s, "
                        + "\(directInterruptions - interruptions) interruption notices")
                }
                if let view = feeds[1].web {
                    let type = await script(view, "return setSessionType('ambient')") as? String ?? "-"
                    for feed in feeds { await resume(feed) }
                    try? await Task.sleep(for: .seconds(3))
                    let on = await moved(feeds, seconds: 8)
                    note("RESULT \(name), both with sound, page audio type \(type): moved \(shortSeconds(on[0])) s and \(shortSeconds(on[1])) s in 8 s")
                }
                for feed in feeds { await close(feed) }
            } catch {
                note("RESULT \(name): FAILED at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
                endWeb()
                players = []
            }
        }
    }

    // MARK: Leaving the app and coming back

    private func leaveCases(_ peers: [SpikePeer]) async {
        let rounds: [[(KeyFeed.Way, Bool)]] = [
            [(.gateway, false), (.gateway, true), (.dataClip, false), (.schemeClip, false)],
            [(.page, false), (.appPage, false), (.dataApp, false), (.schemeApp, false)],
        ]
        for (round, ways) in rounds.enumerated() {
            let name = "leave \(round + 1)"
            begin(name)
            var feeds: [KeyFeed] = []
            for (index, way) in ways.enumerated() {
                do {
                    let feed = try await open(way.0, live: way.1, peer: peers[index % 2], tag: "leave\(index)")
                    await start(feed)
                    let playing = await watch(feed, seconds: 25, played: 3)
                    note("\(name), \(feed.label): \(playing ? "playing" : "NOT PLAYING before the trip")")
                    feeds.append(feed)
                } catch {
                    note("\(name), \(way.0.label): FAILED at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
                }
            }
            reset(peers)
            let seen = returns
            note("LEAVE NOW \(round + 1)")
            for _ in 0..<180 where returns == seen { try? await Task.sleep(for: .seconds(1)) }
            guard returns != seen else {
                note("\(name): nobody left the app")
                for feed in feeds { await close(feed) }
                continue
            }
            try? await Task.sleep(for: .seconds(5))
            let alone = await moved(feeds, seconds: 5)
            for feed in feeds { await resume(feed) }
            try? await Task.sleep(for: .seconds(3))
            let nudged = await moved(feeds, seconds: 5)
            for (index, feed) in feeds.enumerated() {
                var result = alone[index] > 3 ? "carried on by itself" : nudged[index] > 3 ? "carried on after play()" : ""
                if result.isEmpty {
                    await start(feed)
                    result = await watch(feed, seconds: 25, played: 3) ? "needed a fresh load" : "DID NOT COME BACK"
                }
                note("RESULT \(name), \(feed.label): \(result); \(await spot(feed).line)")
            }
            noteServed(name, peers)
            note("BACK \(round + 1)")
            for feed in feeds { await close(feed) }
        }
    }

    // MARK: The DNS profile

    /// An unchanged clip in a routed web view whose key is at the one host the
    /// profile blocks. Without the profile the key leaves the route.
    private func dnsCase(_ peer: SpikePeer) async {
        begin("dns")
        resetDirect()
        let answer = await fetch(URLSession(configuration: .ephemeral), "http://keyblock.\(peer.domain):443/ping", timeout: 10)
        let other = await fetch(URLSession(configuration: .ephemeral), "http://key.\(peer.domain):443/ping", timeout: 10)
        note("dns: the blocked name, asked directly: \(answer); another name in the domain: \(other)")
        do {
            let lease = try await SpikeLease.open(peer)
            let view = makeWeb(lease)
            guard await loadPage(view) else { throw RouteSpikeFailure(stage: "page") }
            _ = await script(view, "return setMuted(true)")
            reset([peer])
            _ = await script(view, "return start(source)", ["source": RouteSpikeSource.origin + "/abs-rotate-keyblock/master.m3u8"])
            var state = WebState()
            for _ in 0..<60 where state.time < 8 && state.error <= 0 {
                try? await Task.sleep(for: .seconds(1))
                state = await webState(view)
            }
            note("RESULT dns: started in \(seconds(state.startup < 0 ? nil : state.startup)); \(state.line)")
            noteServed("dns", [peer])
            _ = await lease.close()
        } catch {
            note("RESULT dns: FAILED at \((error as? RouteSpikeFailure)?.stage ?? "unexpected")")
        }
        endWeb()
    }
}
#endif
