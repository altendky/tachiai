// Developer-only feasibility probe for #1563 (spike 2, stage A): what an
// iPhone offers for ABEMA's iOS delivery, without provider traffic beyond
// the pinned public bundles. Debug builds only, and only when launched with
// `-tachiaiSpike abema-probe`; it is not the product UX.
//
// - T0 native: key-session types, HLS MIME support and which web globals a
//   bare JSContext has.
// - T0 bundles: the pinned public bundles fetched and verified as Android
//   does (pins, limits and the header rule from the core), the application
//   bundle evaluated in a fresh JSContext through Android's own isolate
//   scripts, and one synthetic helper call reported as a closed category.
//   No license data goes into the helper.
// - T0 WebKit and T1: a local page from an in-app loopback server reports the
//   WebView's user agent and EME/MSE support while its <video> plays the same
//   AES-128 HLS clip as an AVPlayer beside it. The clip is encrypted at launch
//   with a throwaway key that lives only in memory.
//
// SpikeMedia/ holds the clear clip (16 s, 320x180, a 660 Hz beep each
// second), made with ffmpeg 9.0.2:
//   ffmpeg -f lavfi -i testsrc2=size=320x180:rate=25:duration=16
//     -f lavfi -i sine=frequency=660:beep_factor=4:sample_rate=44100:duration=16
//     -c:v libx264 -profile:v baseline -level 3.0 -pix_fmt yuv420p -b:v 120k
//     -maxrate 150k -bufsize 300k -g 50 -keyint_min 50 -sc_threshold 0
//     -c:a aac -b:a 48k -ac 2 -f hls -hls_time 4 -hls_playlist_type vod
//     -hls_segment_type mpegts -hls_segment_filename segment-%d.mpegts clip.m3u8
//
// Logs and the screen carry no URLs, keys or bundle text.

#if os(iOS) && DEBUG
@preconcurrency import AVFoundation
import CommonCrypto
import CryptoKit
import JavaScriptCore
import Network
import Security
import SwiftUI
import UIKit
import WebKit

private func probeLog(_ message: String) {
    NSLog("TachiaiSpike abema-probe %@", message)
}

/// Mutable state shared with callbacks that run on one known queue.
private final class SpikeBox<Value>: @unchecked Sendable {
    var value: Value
    init(_ value: Value) { self.value = value }
}

// MARK: Loopback server

/// A minimal HTTP server on 127.0.0.1 for the probe's own page and clip.
/// Every connection answers one GET and closes.
private final class SpikeLoopbackServer: @unchecked Sendable {
    struct Entry {
        let type: String
        let body: Data
    }

    private let queue = DispatchQueue(label: "net.fstab.tachiai.spike.loopback")
    private let entries: [String: Entry]
    private var listener: NWListener?
    /// Requests served per path; touched only on `queue`.
    private var served: [String: Int] = [:]

    init(entries: [String: Entry]) {
        self.entries = entries
    }

    func start() async throws -> UInt16 {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        parameters.acceptLocalOnly = true
        let listener = try NWListener(using: parameters)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else {
                connection.cancel()
                return
            }
            connection.start(queue: self.queue)
            self.receive(connection, buffer: Data())
        }
        let resumed = SpikeBox(false)
        return try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if !resumed.value, let port = listener.port?.rawValue {
                        resumed.value = true
                        continuation.resume(returning: port)
                    }
                case let .failed(error):
                    if !resumed.value {
                        resumed.value = true
                        continuation.resume(throwing: error)
                    }
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
    }

    func servedCounts() -> [String: Int] {
        queue.sync { served }
    }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, complete, error in
            guard let self else {
                connection.cancel()
                return
            }
            var buffer = buffer
            if let data { buffer.append(data) }
            if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                self.respond(connection, head: buffer[..<end.lowerBound])
            } else if error != nil || complete || buffer.count > 16384 {
                connection.cancel()
            } else {
                self.receive(connection, buffer: buffer)
            }
        }
    }

    private func respond(_ connection: NWConnection, head: Data) {
        let lines = String(decoding: head, as: UTF8.self).components(separatedBy: "\r\n")
        let parts = (lines.first ?? "").split(separator: " ")
        var status = "404 Not Found"
        var type = "text/plain"
        var body = Data()
        var length = 0
        var extra = ""
        if parts.count >= 2, parts[0] == "GET" || parts[0] == "HEAD" {
            let path = String(parts[1].split(separator: "?", maxSplits: 1).first ?? "")
            if let entry = entries[path] {
                served[path, default: 0] += 1
                status = "200 OK"
                type = entry.type
                body = entry.body
                if let header = lines.dropFirst().first(where: { $0.lowercased().hasPrefix("range:") }),
                   let range = Self.byteRange(header, count: body.count) {
                    status = "206 Partial Content"
                    extra = "Content-Range: bytes \(range.lowerBound)-\(range.upperBound - 1)/\(body.count)\r\n"
                    body = body.subdata(in: range)
                }
                length = body.count
                if parts[0] == "HEAD" { body = Data() }
            }
        }
        let header = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(length)\r\n\(extra)"
            + "Accept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(header.utf8) + body, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    /// One `bytes=` range, or nil to answer the whole body.
    private static func byteRange(_ header: String, count: Int) -> Range<Int>? {
        guard count > 0, let spec = header.split(separator: "=", maxSplits: 1).last,
              !spec.contains(",")
        else { return nil }
        let bounds = spec.trimmingCharacters(in: .whitespaces).split(separator: "-", omittingEmptySubsequences: false)
        guard bounds.count == 2 else { return nil }
        if bounds[0].isEmpty {
            guard let suffix = Int(bounds[1]), suffix > 0 else { return nil }
            return max(0, count - suffix)..<count
        }
        guard let start = Int(bounds[0]), start < count else { return nil }
        let end = bounds[1].isEmpty ? count - 1 : min(count - 1, Int(bounds[1]) ?? count - 1)
        return end >= start ? start..<(end + 1) : nil
    }
}

// MARK: Test clip

private enum SpikeClip {
    static let segments = 4

    /// The playlist, key and AES-128 segments under /a/ (AVPlayer) and /w/
    /// (WebView), so the request counts show which player fetched what.
    static func entries() -> [String: SpikeLoopbackServer.Entry]? {
        var key = [UInt8](repeating: 0, count: 16)
        var iv = [UInt8](repeating: 0, count: 16)
        guard SecRandomCopyBytes(kSecRandomDefault, key.count, &key) == errSecSuccess,
              SecRandomCopyBytes(kSecRandomDefault, iv.count, &iv) == errSecSuccess
        else { return nil }
        defer { key = [UInt8](repeating: 0, count: 16) }
        let ivHex = iv.map { String(format: "%02x", $0) }.joined()
        var playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n"
            + "#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\",IV=0x\(ivHex)\n"
        var encrypted: [String: Data] = [:]
        for index in 0..<segments {
            let name = "segment-\(index).mpegts"
            guard let url = Bundle.main.url(forResource: "segment-\(index)", withExtension: "mpegts", subdirectory: "SpikeMedia"),
                  let clear = try? Data(contentsOf: url),
                  let sealed = aes128CBC(clear, key: key, iv: iv)
            else { return nil }
            encrypted[name] = sealed
            playlist += "#EXTINF:4.000,\n\(name)\n"
        }
        playlist += "#EXT-X-ENDLIST\n"
        var entries: [String: SpikeLoopbackServer.Entry] = [:]
        for prefix in ["/a/", "/w/"] {
            entries[prefix + "clip.m3u8"] = .init(type: "application/vnd.apple.mpegurl", body: Data(playlist.utf8))
            entries[prefix + "key"] = .init(type: "application/octet-stream", body: Data(key))
            for (name, body) in encrypted {
                entries[prefix + name] = .init(type: "video/mp2t", body: body)
            }
        }
        entries["/probe.html"] = .init(type: "text/html; charset=utf-8", body: Data(probePage.utf8))
        return entries
    }

    private static func aes128CBC(_ data: Data, key: [UInt8], iv: [UInt8]) -> Data? {
        var output = Data(count: data.count + kCCBlockSizeAES128)
        let capacity = output.count
        var moved = 0
        let status = output.withUnsafeMutableBytes { out in
            data.withUnsafeBytes { input in
                CCCrypt(
                    CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                    key, key.count, iv, input.baseAddress, data.count, out.baseAddress, capacity, &moved
                )
            }
        }
        guard status == CCCryptorStatus(kCCSuccess) else { return nil }
        return output.prefix(moved)
    }

    /// The WebView's page: T1's <video> and the T0 WebKit probes.
    static let probePage = """
    <!doctype html>
    <html><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>html,body{margin:0;height:100%;background:#000}video{width:100%;height:100%}</style></head>
    <body><video id="v" playsinline autoplay loop></video>
    <script>
    'use strict';
    const video = document.getElementById('v');
    let playError = '';
    if (!location.search.includes('novideo')) {
      video.src = 'w/clip.m3u8';
      video.play().catch(error => { playError = error && error.name ? error.name : 'error'; });
    }
    const avc = 'video/mp4; codecs="avc1.42E01E"';
    const aac = 'audio/mp4; codecs="mp4a.40.2"';
    const systems = ['com.widevine.alpha', 'com.microsoft.playready', 'com.microsoft.playready.recommendation',
      'org.w3.clearkey', 'com.apple.fps', 'com.apple.fps.1_0'];
    const configurations = [
      { initDataTypes: ['cenc', 'keyids'], videoCapabilities: [{ contentType: avc }], audioCapabilities: [{ contentType: aac }] },
      { initDataTypes: ['sinf', 'skd'], videoCapabilities: [{ contentType: avc }], audioCapabilities: [{ contentType: aac }] },
    ];
    const limited = (promise, ms) => Promise.race([promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), ms))]);
    async function access(system) {
      if (typeof navigator.requestMediaKeySystemAccess !== 'function') return 'no-api';
      try {
        const granted = await limited(navigator.requestMediaKeySystemAccess(system, configurations), 5000);
        return 'granted ' + (granted.getConfiguration().initDataTypes || []).join('+');
      } catch (error) {
        if (error && error.message === 'TIMEOUT') return 'timeout';
        return error && error.name ? error.name : 'error';
      }
    }
    window.tachiaiProbe = async () => {
      const result = {
        ua: navigator.userAgent, secure: window.isSecureContext,
        webkitMediaKeys: typeof window.WebKitMediaKeys, rmksa: typeof navigator.requestMediaKeySystemAccess,
        mediaSource: typeof window.MediaSource, managedMediaSource: typeof window.ManagedMediaSource,
        canPlayHls: video.canPlayType('application/vnd.apple.mpegurl'),
        canPlayHlsX: video.canPlayType('application/x-mpegURL'),
        eme: {}, webkit: {}, mse: {},
      };
      for (const system of systems) {
        result.eme[system] = await access(system);
        if (window.WebKitMediaKeys && typeof window.WebKitMediaKeys.isTypeSupported === 'function') {
          try { result.webkit[system] = window.WebKitMediaKeys.isTypeSupported(system, 'video/mp4') ? 'yes' : 'no'; }
          catch (error) { result.webkit[system] = error && error.name ? error.name : 'error'; }
        }
      }
      for (const name of ['MediaSource', 'ManagedMediaSource']) {
        const type = window[name];
        result.mse[name] = type && typeof type.isTypeSupported === 'function' ? String(type.isTypeSupported(avc)) : '-';
      }
      return JSON.stringify(result);
    };
    window.tachiaiVideoState = () => JSON.stringify({
      t: video.currentTime, paused: video.paused, ready: video.readyState, network: video.networkState,
      error: video.error ? video.error.code : 0,
      audioTracks: video.audioTracks ? video.audioTracks.length : -1,
      videoTracks: video.videoTracks ? video.videoTracks.length : -1,
      audioBytes: typeof video.webkitAudioDecodedByteCount === 'number' ? video.webkitAudioDecodedByteCount : -1,
      videoBytes: typeof video.webkitVideoDecodedByteCount === 'number' ? video.webkitVideoDecodedByteCount : -1,
      width: video.videoWidth, height: video.videoHeight, muted: video.muted, volume: video.volume, playError,
    });
    </script></body></html>
    """
}

// MARK: Pinned public bundles

/// Refuses every redirect, as Android's bundle transport does.
private final class SpikeBundleNoRedirect: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

/// Shared with the replay spike (AbemaReplaySpike.swift).
enum SpikeBundles {
    struct Fetched: Sendable {
        let bytes: Data?
        /// A closed result: OK or Android's failure category, with a status or
        /// error code where there is one.
        let result: String
    }

    /// Android's `AbemaPublicBundleHttp`: one GET of the exact pinned URL, no
    /// cookies, cache or redirects, the core's limits and header rule, then
    /// the pinned size and SHA-256 before the bytes are used.
    static func fetch(url: String, size: Int, sha256: String, maximumBytes: Int, totalMs: Int, readMs: Int) async -> Fetched {
        guard url.hasPrefix("https://abema.tv/assets/compat/"), let target = URL(string: url) else {
            return Fetched(bytes: nil, result: "POLICY_REFUSED")
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // URLSession has no separate connect limit: the read limit stands for
        // both, and the resource limit is the whole download.
        configuration.timeoutIntervalForRequest = Double(readMs) / 1000
        configuration.timeoutIntervalForResource = Double(totalMs) / 1000
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Double(readMs) / 1000)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("application/javascript, text/javascript", forHTTPHeaderField: "Accept")
        let started = Date()
        do {
            let (stream, response) = try await session.bytes(for: request, delegate: SpikeBundleNoRedirect())
            let answeredMs = Int(Date().timeIntervalSince(started) * 1000)
            guard let http = response as? HTTPURLResponse, http.url == target else {
                return Fetched(bytes: nil, result: "POLICY_REFUSED")
            }
            let status = http.statusCode
            guard status == 200 else { return Fetched(bytes: nil, result: "HTTP_REFUSED \(status)") }
            switch abemaPublicBundleResponse(
                expectedBytes: Int32(size),
                status: Int32(status),
                contentType: http.value(forHTTPHeaderField: "Content-Type"),
                contentLength: http.expectedContentLength >= 0 ? http.expectedContentLength : nil,
                contentEncoding: http.value(forHTTPHeaderField: "Content-Encoding")
            ) {
            case .accepted: break
            case .statusRefused: return Fetched(bytes: nil, result: "HTTP_REFUSED \(status)")
            case .typeRefused: return Fetched(bytes: nil, result: "ASSET_TYPE_REFUSED")
            case .sizeRefused: return Fetched(bytes: nil, result: "SIZE_REFUSED header")
            }
            var bytes = Data()
            bytes.reserveCapacity(size)
            for try await byte in stream {
                if bytes.count >= maximumBytes { return Fetched(bytes: nil, result: "SIZE_REFUSED body") }
                bytes.append(byte)
                if bytes.count % 65536 == 0, Date().timeIntervalSince(started) * 1000 >= Double(totalMs) {
                    return Fetched(bytes: nil, result: "TIME_LIMIT_REACHED")
                }
            }
            guard bytes.count == size else { return Fetched(bytes: nil, result: "SIZE_REFUSED \(bytes.count)") }
            let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            guard digest == sha256 else { return Fetched(bytes: nil, result: "PIN_REFUSED") }
            let ms = Int(Date().timeIntervalSince(started) * 1000)
            return Fetched(bytes: bytes, result: "OK verified \(ms) ms (answered \(answeredMs))")
        } catch let failure as URLError {
            return Fetched(bytes: nil, result: failure.code == .timedOut ? "TIME_LIMIT_REACHED" : "NETWORK_FAILED \(failure.code.rawValue)")
        } catch {
            let failure = error as NSError
            return Fetched(bytes: nil, result: "NETWORK_FAILED \(failure.domain) \(failure.code)")
        }
    }

    /// The application bundle in a fresh JSContext, through Android's own
    /// isolate scripts (setup, loader, exchange), with a synthetic input.
    static func evaluateHelper(application: Data) -> [String] {
        guard let setup = script("isolate-setup"), let loader = script("isolate-loader"), let exchange = script("isolate-exchange") else {
            return ["isolate scripts missing from the app"]
        }
        guard let machine = JSVirtualMachine(), let context = JSContext(virtualMachine: machine) else {
            return ["JSContext unavailable"]
        }
        let thrown = SpikeBox<[String]>([])
        context.exceptionHandler = { _, exception in
            let name = exception?.objectForKeyedSubscript("name")?.toString() ?? "-"
            thrown.value.append(name.range(of: "^[A-Za-z]{1,30}$", options: .regularExpression) != nil ? name : "OTHER")
        }
        var lines: [String] = []
        let setupResult = context.evaluateScript(setup)?.toString() ?? "-"
        lines.append("setup \(closed(setupResult)) window=self=global \(context.evaluateScript("window === globalThis && self === globalThis")?.toBool() ?? false)")
        let began = Date()
        _ = context.evaluateScript(String(decoding: application, as: UTF8.self))
        let evaluated = Int(Date().timeIntervalSince(began) * 1000)
        let registered = context.evaluateScript(
            "Array.isArray(globalThis.__LOADABLE_LOADED_CHUNKS__) ? 'REGISTERED' : 'MISSING'"
        )?.toString() ?? "-"
        lines.append("application eval \(evaluated) ms \(closed(registered)) thrown \(thrown.value.isEmpty ? "none" : thrown.value.joined(separator: ","))")
        thrown.value = []
        let state = context.evaluateScript(loader)?.toString() ?? "-"
        if let data = state.data(using: .utf8),
           let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let modules = object["modules"] as? Int ?? -1
            let callable = object["callable"] as? Bool ?? false
            let refused = closed(object["refused"] as? String ?? "")
            lines.append("helper modules \(modules) callable \(callable) refused \(refused.isEmpty ? "none" : refused)")
        } else {
            lines.append("helper loader result unreadable, thrown \(thrown.value.joined(separator: ","))")
        }
        // Synthetic only: the isolate test's opaque fixture, a fixed user and kid.
        let input = Data("{\"opaque\":true}".utf8).base64EncodedString()
        let call = exchange
            .replacingOccurrences(of: "__INPUT__", with: "\"\(input)\"")
            .replacingOccurrences(of: "__USER__", with: "\"SPIKE_USER\"")
            .replacingOccurrences(of: "__KIDS__", with: "[\"AAAAAAAAAAAAAAAAAAAAAA\"]")
        thrown.value = []
        let outcome = context.evaluateScript(call)?.toString() ?? "-"
        let category = outcome.hasPrefix("{") ? "JWK_SHAPED" : closed(outcome)
        lines.append("synthetic call \(category) thrown \(thrown.value.isEmpty ? "none" : thrown.value.joined(separator: ","))")
        context.exceptionHandler = nil
        return lines
    }

    private static func script(_ name: String) -> String? {
        Bundle.main.url(forResource: name, withExtension: "js").flatMap { try? String(contentsOf: $0, encoding: .utf8) }
    }

    /// Only closed, upper-case categories reach the screen.
    private static func closed(_ value: String) -> String {
        value.isEmpty || value.range(of: "^[A-Z_]{1,40}$", options: .regularExpression) != nil ? value : "OTHER"
    }
}

// MARK: Probe model

@MainActor
final class AbemaProbeModel: ObservableObject {
    @Published private(set) var native: [String] = ["running"]
    @Published private(set) var bundles: [String] = ["waiting"]
    @Published private(set) var webkit: [String] = ["waiting"]
    @Published private(set) var playback: [String] = ["waiting"]
    @Published private(set) var header = "starting"

    let player = AVPlayer()
    let web: WKWebView
    private var server: SpikeLoopbackServer?
    private var started = false
    private var startedAt = Date()
    private var webProbed = false
    private var webProbeRunning = false
    private var webState = "-"
    private var loop: Task<Void, Never>?
    private var observers: [any NSObjectProtocol] = []
    private var lastLogged = -10
    /// `-tachiaiSpikeMix 1`: the session mixes with others (T1 variant).
    private let mix = UserDefaults.standard.string(forKey: "tachiaiSpikeMix") == "1"
    private var sessionNote = "-"
    private var interruptions: [String] = []
    private var rateChanges: [String] = []
    private var replayed = false
    /// `-tachiaiSpikeT1 both|avplayer|web`: which T1 players run (default both).
    private let t1 = UserDefaults.standard.string(forKey: "tachiaiSpikeT1") ?? "both"

    init() {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.websiteDataStore = .nonPersistent()
        web = WKWebView(frame: .zero, configuration: configuration)
        web.isInspectable = true
        web.isOpaque = false
        web.backgroundColor = .black
        web.scrollView.isScrollEnabled = false
    }

    func start() {
        guard !started else { return }
        started = true
        startedAt = Date()
        UIApplication.shared.isIdleTimerDisabled = true
        let audio = AVAudioSession.sharedInstance()
        sessionNote = mix ? "playback+mixWithOthers active" : "playback active"
        do {
            try audio.setCategory(.playback, mode: .moviePlayback, options: mix ? [.mixWithOthers] : [])
            try audio.setActive(true)
        } catch {
            sessionNote = "error \((error as NSError).code)"
        }
        observeAudio()
        header = "audio session \(sessionNote)"
        native = Self.nativeProbe()
        native.forEach { probeLog("T0 native \($0)") }
        Task { await self.startPlayback() }
        Task { await self.probeBundles() }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.tick()
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private func observeAudio() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? UInt.max
            let reason = (note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt).map(String.init) ?? "-"
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
            MainActor.assumeIsolated { () -> Void in
                guard let self else { return }
                let kind = type == AVAudioSession.InterruptionType.began.rawValue ? "began" : type == AVAudioSession.InterruptionType.ended.rawValue ? "ended" : "type \(type)"
                self.interruptions.append("t=\(self.elapsed()) \(kind) reason \(reason) options \(options)")
                probeLog("T1 interruption \(self.interruptions.last ?? "")")
            }
        })
        observers.append(center.addObserver(forName: AVPlayer.rateDidChangeNotification, object: player, queue: .main) { [weak self] note in
            let reason = (note.userInfo?[AVPlayer.rateDidChangeReasonKey] as? AVPlayer.RateDidChangeReason)?.rawValue ?? "-"
            MainActor.assumeIsolated { () -> Void in
                guard let self else { return }
                let short = reason.replacingOccurrences(of: "AVPlayerRateDidChangeReason", with: "")
                self.rateChanges.append("t=\(self.elapsed()) rate \(self.player.rate) \(short)")
                probeLog("T1 AVPlayer \(self.rateChanges.last ?? "")")
            }
        })
    }

    private func elapsed() -> Int {
        Int(Date().timeIntervalSince(startedAt))
    }

    // MARK: T0 native

    private static func nativeProbe() -> [String] {
        var lines: [String] = []
        for (name, system) in [("clearKey", AVContentKeySystem.clearKey), ("fairPlay", AVContentKeySystem.fairPlayStreaming)] {
            let session = AVContentKeySession(keySystem: system)
            lines.append("AVContentKeySession \(name): created, keySystem \(session.keySystem.rawValue)")
        }
        let types = [
            "application/vnd.apple.mpegurl",
            "application/x-mpegURL",
            "application/vnd.apple.mpegurl; codecs=\"avc1.42E01E,mp4a.40.2\"",
        ]
        lines.append("HLS playable: " + types.map { AVURLAsset.isPlayableExtendedMIMEType($0) ? "yes" : "no" }.joined(separator: " / ")
            + " (mpegurl, x-mpegURL, with codecs)")
        if let context = JSContext() {
            let names = ["crypto", "fetch", "navigator", "TextEncoder", "atob", "setTimeout", "WebAssembly"]
            let found = names.map { "\($0)=\(context.evaluateScript("typeof globalThis.\($0)")?.toString() ?? "-")" }
            lines.append("JSContext: " + found.joined(separator: " "))
        } else {
            lines.append("JSContext unavailable")
        }
        return lines
    }

    // MARK: T0 bundles

    private func probeBundles() async {
        let limits = abemaPublicBundleLimits()
        let pins = abemaPublicBundles().filter { $0.android != nil }
        bundles = ["fetching \(pins.count) pinned bundles (Android's set)"]
        var lines: [String] = []
        var application: Data?
        for pin in pins {
            let fetched = await SpikeBundles.fetch(
                url: pin.url,
                size: Int(pin.size),
                sha256: pin.sha256,
                maximumBytes: Int(limits.maximumBytes),
                totalMs: Int(limits.totalMs),
                readMs: Int(limits.readMs)
            )
            lines.append("\(pin.role): \(fetched.result)")
            if pin.role == "application" { application = fetched.bytes }
            bundles = lines
        }
        guard let application else {
            lines.append("helper not evaluated: no verified application bundle")
            bundles = lines
            lines.forEach { probeLog("T0 bundles \($0)") }
            return
        }
        lines.append("evaluating application bundle in a fresh JSContext")
        bundles = lines
        let helper = await Task.detached(priority: .userInitiated) {
            SpikeBundles.evaluateHelper(application: application)
        }.value
        lines.removeLast()
        lines += helper
        bundles = lines
        lines.forEach { probeLog("T0 bundles \($0)") }
    }

    // MARK: T1 and T0 WebKit

    private func startPlayback() async {
        guard let entries = SpikeClip.entries() else {
            playback = ["clip unavailable (bundle resource or encryption)"]
            return
        }
        let server = SpikeLoopbackServer(entries: entries)
        self.server = server
        let port: UInt16
        do {
            port = try await server.start()
        } catch {
            let failure = error as NSError
            playback = ["loopback server failed \(failure.domain) \(failure.code)"]
            return
        }
        guard let base = URL(string: "http://127.0.0.1:\(port)/") else { return }
        let item = AVPlayerItem(url: base.appendingPathComponent("a/clip.m3u8"))
        observers.append(NotificationCenter.default.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in
                self?.player.seek(to: .zero)
                self?.player.play()
            }
        })
        if t1 != "web" {
            player.replaceCurrentItem(with: item)
            player.play()
        }
        let page = base.appendingPathComponent("probe.html")
        web.load(URLRequest(url: t1 == "avplayer" ? URL(string: page.absoluteString + "?novideo") ?? page : page))
        probeLog("T1 loopback server ready; AVPlayer and WebView loading")
    }

    private func tick() async {
        let now = elapsed()
        // Once the WebView plays, ask the AVPlayer to play again, to see
        // whether the two can run together.
        if !replayed, now >= 20 {
            replayed = true
            probeLog("T1 t=\(now) AVPlayer play() again")
            rateChanges.append("t=\(now) play() again")
            player.play()
        }
        if !webProbed, !webProbeRunning, now >= 3 {
            webProbeRunning = true
            await probeWebKit()
            webProbeRunning = false
        }
        if let result = try? await web.callAsyncJavaScript(
            "return window.tachiaiVideoState ? window.tachiaiVideoState() : ''",
            arguments: [:], in: nil, contentWorld: .page
        ) as? String, !result.isEmpty {
            webState = Self.describeWebVideo(result)
        }
        let counts = server?.servedCounts() ?? [:]
        func served(_ prefix: String) -> String {
            let playlist = counts[prefix + "clip.m3u8"] ?? 0
            let key = counts[prefix + "key"] ?? 0
            let segments = (0..<SpikeClip.segments).reduce(0) { $0 + (counts[prefix + "segment-\($1).mpegts"] ?? 0) }
            return "playlist \(playlist) key \(key) segments \(segments)"
        }
        playback = [
            "AVPlayer: " + describePlayer(),
            "  served " + served("/a/"),
            "WebView <video>: " + webState,
            "  served " + served("/w/"),
            "interruptions: " + (interruptions.isEmpty ? "none" : interruptions.suffix(3).joined(separator: "; ")),
            "AVPlayer rate: " + (rateChanges.isEmpty ? "none" : rateChanges.suffix(4).joined(separator: "; ")),
        ]
        if now - lastLogged >= 10 {
            lastLogged = now
            playback.forEach { probeLog("t=\(now) T1 \($0)") }
        }
        header = "audio session \(sessionNote) | T1 \(t1) | t=\(now)s"
    }

    private func probeWebKit() async {
        let raw: String
        do {
            raw = try await web.callAsyncJavaScript(
                "return window.tachiaiProbe ? await window.tachiaiProbe() : ''",
                arguments: [:], in: nil, contentWorld: .page
            ) as? String ?? ""
        } catch {
            webkit = ["probe not ready: \((error as NSError).domain) \((error as NSError).code)"]
            return
        }
        guard let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            webkit = ["probe page not loaded yet"]
            return
        }
        webProbed = true
        func text(_ key: String) -> String {
            object[key].map { "\($0)" } ?? "-"
        }
        func map(_ key: String) -> [String: String] {
            (object[key] as? [String: Any])?.mapValues { "\($0)" } ?? [:]
        }
        let eme = map("eme")
        let legacy = map("webkit")
        let mse = map("mse")
        let short = [
            ("com.widevine.alpha", "Widevine"),
            ("com.microsoft.playready", "PlayReady"),
            ("com.microsoft.playready.recommendation", "PlayReady.rec"),
            ("org.w3.clearkey", "ClearKey"),
            ("com.apple.fps", "FairPlay"),
            ("com.apple.fps.1_0", "FairPlay 1_0"),
        ]
        var lines = [
            "UA: \(text("ua"))",
            "secure context \(text("secure")); WebKitMediaKeys \(text("webkitMediaKeys")); requestMediaKeySystemAccess \(text("rmksa"))",
        ]
        for (system, name) in short {
            lines.append("  \(name): EME \(eme[system] ?? "-"); WebKitMediaKeys \(legacy[system] ?? "-")")
        }
        lines.append("MediaSource \(text("mediaSource")) (avc \(mse["MediaSource"] ?? "-")); ManagedMediaSource \(text("managedMediaSource")) (avc \(mse["ManagedMediaSource"] ?? "-"))")
        lines.append("canPlayType HLS: mpegurl '\(text("canPlayHls"))' x-mpegURL '\(text("canPlayHlsX"))'")
        webkit = lines
        lines.forEach { probeLog("T0 WebKit \($0)") }
    }

    private static func describeWebVideo(_ json: String) -> String {
        guard let data = json.data(using: .utf8),
              let state = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return "unreadable" }
        func value(_ key: String) -> String { state[key].map { "\($0)" } ?? "-" }
        let time = (state["t"] as? Double).map { String(format: "%.1f", $0) } ?? "-"
        let paused = (state["paused"] as? Bool) == true ? "paused" : "playing"
        let error = value("error") == "0" ? "none" : value("error")
        let playError = value("playError").isEmpty ? "" : " playError \(value("playError"))"
        return "\(paused) t \(time) ready \(value("ready")) \(value("width"))x\(value("height")) "
            + "tracks a \(value("audioTracks")) v \(value("videoTracks")) "
            + "decoded a \(value("audioBytes")) v \(value("videoBytes")) B "
            + "muted \(value("muted")) vol \(value("volume")) error \(error)\(playError)"
    }

    private func describePlayer() -> String {
        guard let item = player.currentItem else { return "no item" }
        let status: String
        switch item.status {
        case .readyToPlay: status = "ready"
        case .failed: status = "failed"
        case .unknown: status = "unknown"
        @unknown default: status = "?"
        }
        let control: String
        switch player.timeControlStatus {
        case .playing: control = "playing"
        case .paused: control = "paused"
        case .waitingToPlayAtSpecifiedRate: control = "waiting"
        @unknown default: control = "?"
        }
        var audio = 0
        var enabledAudio = 0
        var video = 0
        for track in item.tracks {
            switch track.assetTrack?.mediaType {
            case .some(.audio):
                audio += 1
                if track.isEnabled { enabledAudio += 1 }
            case .some(.video):
                video += 1
            default:
                break
            }
        }
        var error = "none"
        if let failure = item.error as NSError? {
            error = "\(failure.domain) \(failure.code)"
        } else if let last = item.errorLog()?.events.last {
            error = "log \(last.errorDomain) \(last.errorStatusCode)"
        }
        let size = item.presentationSize
        return "\(status) \(control) t \(String(format: "%.1f", player.currentTime().seconds)) "
            + "\(Int(size.width))x\(Int(size.height)) tracks a \(enabledAudio)/\(audio) v \(video) "
            + "vol \(String(format: "%.1f", player.volume)) muted \(player.isMuted) error \(error)"
    }
}

// MARK: Views

private final class ProbePlayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }

    var playerLayer: AVPlayerLayer {
        // swiftlint:disable:next force_cast
        layer as! AVPlayerLayer
    }
}

private struct ProbePlayerSurface: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> ProbePlayerView {
        let view = ProbePlayerView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ view: ProbePlayerView, context: Context) {}
}

private struct ProbeWebSurface: UIViewRepresentable {
    let web: WKWebView

    func makeUIView(context: Context) -> WKWebView { web }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

struct AbemaProbeView: View {
    @StateObject private var model = AbemaProbeModel()

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            SwiftUI.Text("ABEMA probe #1563 stage A (developer only)")
                .font(.caption.bold())
                .accessibilityIdentifier("abema-probe")
            SwiftUI.Text(model.header)
                .font(.system(size: 9, design: .monospaced))
            HStack(spacing: 4) {
                ProbePlayerSurface(player: model.player)
                    .overlay(alignment: .topLeading) { label("AVPlayer") }
                ProbeWebSurface(web: model.web)
                    .overlay(alignment: .topLeading) { label("WebView") }
            }
            .frame(height: 100)
            section("T1 AES-128 HLS, both at once", model.playback)
            section("T0 native", model.native)
            section("T0 bundles", model.bundles)
            section("T0 WebKit", model.webkit)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
        .preferredColorScheme(.dark)
        .onAppear { model.start() }
    }

    private func label(_ text: String) -> some View {
        SwiftUI.Text(text)
            .font(.system(size: 9).bold())
            .padding(2)
            .background(.black.opacity(0.6))
    }

    private func section(_ title: String, _ lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            SwiftUI.Text(title)
                .font(.system(size: 10, design: .monospaced).bold())
            SwiftUI.Text(lines.joined(separator: "\n"))
                .font(.system(size: 8.5, design: .monospaced))
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
#endif
