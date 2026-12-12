// Developer-only feasibility spike for #1563 (spike 2, stage B): one ABEMA
// replay prepared by Android's own bootstrap page and played by AVPlayer.
// Debug builds only, and only when launched with `-tachiaiSpike abema-replay
// -tachiaiSpikeEpisode <id>`; it is not the product UX.
//
// The page mirrors Android's (`CachedPrototypeAbemaSession`): Android's
// `native-bootstrap.html`, `native-bootstrap.js` and
// `native-bootstrap-initialize.js` (referenced, not copied) with the pinned
// bundles, verified before use, in a WKWebView whose document has Android's
// page URL and origin (`loadHTMLString` with that base URL). The page makes
// the requests Android's page makes, with WebKit's own WebCrypto and user
// agent. Its scripts are user scripts, in Android's order, because a
// WKWebView cannot answer https requests; the core's content security policy
// is a meta element, because there is no response header. Swift drives it
// step by step as `AbemaBootstrapDriver.kt` does and reads every answer with
// the same core functions. The WebView never plays media.
//
// `-tachiaiSpikeDelivery` names the deliveries the page and the core may
// admit (#1563): `dash` is Android's (observation only: there is no DASH
// player here, so the run stops before any license), `hls` the iPhone's
// raw-key HLS. A raw-key HLS selection goes to AVPlayer exactly as the
// provider's builders and the core leave it; AVFoundation fetches the key
// itself and nothing here reads, fetches or logs it.
//
// Logs and the screen carry closed phases, categories and counts only: no
// URLs, tokens, keys or answers.

#if os(iOS) && DEBUG
@preconcurrency import AVFoundation
import SwiftUI
import UIKit
import WebKit

private func replayLog(_ message: String) {
    NSLog("TachiaiSpike abema-replay %@", message)
}

struct AbemaReplayConfiguration {
    let episodeId: String
    let deliveries: [AbemaReplayDelivery]

    static func fromLaunchArguments() -> AbemaReplayConfiguration {
        let defaults = UserDefaults.standard
        let deliveries: [AbemaReplayDelivery] = defaults.string(forKey: "tachiaiSpikeDelivery") == "dash"
            ? [.dashCustomClearKey] : [.hlsCustomRawKey]
        return AbemaReplayConfiguration(
            episodeId: defaults.string(forKey: "tachiaiSpikeEpisode") ?? "",
            deliveries: deliveries
        )
    }

    /// The page's start argument: the core's names, as the page knows them.
    var pageDeliveries: String {
        "[" + deliveries.map { $0 == .dashCustomClearKey ? "\"dashCustomClearKey\"" : "\"hlsCustomRawKey\"" }
            .joined(separator: ",") + "]"
    }
}

/// Android's `AbemaNativeBootstrapPolicy.PAGE`.
private let bootstrapPage = URL(string: "https://abema.tv/_tachiai/native/index.html")!

/// A refusal of the run: a closed phase and category, as the page names them.
private struct ReplayStop: Error {
    let phase: String?
    let failure: String
}

@MainActor
final class AbemaReplayModel: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    @Published private(set) var lines: [String] = ["starting"]
    @Published private(set) var playback: [String] = []
    @Published private(set) var header = "starting"

    let configuration: AbemaReplayConfiguration
    let player = AVPlayer()
    let web: WKWebView
    private var started = false
    private var startedAt = Date()
    private var documentStarted = false
    private var navigationRefused = 0
    private var pageName = ""
    private var stopped = false
    private var loop: Task<Void, Never>?
    private var lastLogged = -10

    init(configuration: AbemaReplayConfiguration) {
        self.configuration = configuration
        let settings = WKWebViewConfiguration()
        settings.websiteDataStore = .nonPersistent()
        // The page never plays media (its policy also says media-src 'none').
        settings.mediaTypesRequiringUserActionForPlayback = .all
        settings.allowsInlineMediaPlayback = false
        settings.preferences.javaScriptCanOpenWindowsAutomatically = false
        web = WKWebView(frame: .zero, configuration: settings)
        web.isInspectable = true
        super.init()
        web.navigationDelegate = self
        web.uiDelegate = self
    }

    func start() {
        guard !started else { return }
        started = true
        startedAt = Date()
        UIApplication.shared.isIdleTimerDisabled = true
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback, options: [])
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            note("audio session error \((error as NSError).code)")
        }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                self?.tick()
                try? await Task.sleep(for: .seconds(1))
            }
        }
        Task { await self.run() }
    }

    private func elapsed() -> Int {
        Int(Date().timeIntervalSince(startedAt))
    }

    private func note(_ line: String) {
        lines.append("t=\(elapsed()) \(line)")
        replayLog(line)
    }

    // MARK: Run

    private func run() async {
        let episodeId = configuration.episodeId
        guard abemaIdentityValid(kind: .episode, id: episodeId) else {
            note("no valid -tachiaiSpikeEpisode; nothing requested")
            return
        }
        note("deliveries \(configuration.pageDeliveries)")
        do {
            let page = try await preparePage(episodeId: episodeId)
            note("bundles verified; loading the page at Android's page origin")
            web.loadHTMLString(page.html, baseURL: bootstrapPage)
            try await drive(episodeId: episodeId)
        } catch let stop as ReplayStop {
            note("STOPPED phase \(stop.phase ?? "-") failure \(stop.failure)")
            await pageMetadata()
        } catch {
            note("STOPPED \((error as NSError).domain) \((error as NSError).code)")
        }
    }

    private struct Page {
        let html: String
    }

    /// Android's page, its scripts and the verified bundles, in Android's order.
    private func preparePage(episodeId: String) async throws -> Page {
        let limits = abemaPublicBundleLimits()
        var verified: [String: Data] = [:]
        for pin in abemaPublicBundles() where ["application", "support", "legacy", "utilities"].contains(pin.role) {
            let fetched = await SpikeBundles.fetch(
                url: pin.url,
                size: Int(pin.size),
                sha256: pin.sha256,
                maximumBytes: Int(limits.maximumBytes),
                totalMs: Int(limits.totalMs),
                readMs: Int(limits.readMs)
            )
            note("bundle \(pin.role): \(fetched.result)")
            guard let bytes = fetched.bytes else { throw ReplayStop(phase: "BUNDLES", failure: "UNVERIFIED") }
            verified[pin.role] = bytes
        }
        guard let html = Self.resource("native-bootstrap", "html"),
              let control = Self.resource("native-bootstrap", "js"),
              let initialize = Self.resource("native-bootstrap-initialize", "js"),
              control.contains("__ABEMA_REQUEST_MS__"),
              let policy = abemaBootstrapCsp(run: AbemaBootstrapRun(
                  episodeId: episodeId, channelId: nil, slotIdentity: nil, modern: false, continuous: false))
        else { throw ReplayStop(phase: "PAGE", failure: "RESOURCES") }
        // Android's AbemaHelperScripts: the core's request limit in the page.
        let controlScript = control.replacingOccurrences(of: "__ABEMA_REQUEST_MS__", with: String(abemaRequestLimits().requestMs))
        var nonceBytes = [UInt8](repeating: 0, count: 16)
        guard SecRandomCopyBytes(kSecRandomDefault, nonceBytes.count, &nonceBytes) == errSecSuccess else {
            throw ReplayStop(phase: "PAGE", failure: "NONCE")
        }
        let nonce = nonceBytes.map { String(format: "%02x", $0) }.joined()
        pageName = "__tachiaiNative_" + nonce
        // CachedPrototypeAbemaSession's arguments for a configured guest replay.
        let arguments = [
            "__NONCE__": nonce,
            "__NATIVE_REPLAY__": "true",
            "__EPISODE_ARGUMENT__": Self.quoted(episodeId),
            "__CHANNEL_ARGUMENT__": "undefined",
            "__SLOT_ARGUMENT__": "undefined",
            "__ACCOUNT_ARGUMENT__": "undefined",
            "__CHANNEL_DIAGNOSTIC__": "false",
            "__MODERN_CHANNEL_CONTEXT__": "false",
            "__CONTINUOUS_SLOT_PLAYBACK__": "false",
            "__ACCOUNT_DEFERRED__": "false",
            "__ISOLATE_HELPER__": "true",
            "__REPLAY_DELIVERIES__": configuration.pageDeliveries,
        ]
        var initialization = initialize
        for (token, value) in arguments {
            initialization = initialization.replacingOccurrences(of: token, with: value)
        }
        guard initialization.range(of: "__[A-Z_]+__", options: .regularExpression) == nil else {
            throw ReplayStop(phase: "PAGE", failure: "ARGUMENTS")
        }
        // The page's own script elements name files a WKWebView cannot serve
        // at that origin; the same files run as user scripts, in order.
        let scripts: [String] = [
            controlScript,
            String(decoding: verified["support"]!, as: UTF8.self),
            String(decoding: verified["utilities"]!, as: UTF8.self),
            String(decoding: verified["application"]!, as: UTF8.self),
            String(decoding: verified["legacy"]!, as: UTF8.self),
            initialization,
        ]
        let controller = web.configuration.userContentController
        controller.removeAllUserScripts()
        for script in scripts {
            controller.addUserScript(WKUserScript(
                source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page
            ))
        }
        let withoutScripts = html.replacingOccurrences(
            of: "<script src=\"/_tachiai/native/[a-z]+\\.js\"></script>\\n?",
            with: "",
            options: .regularExpression
        )
        let meta = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\">"
        guard withoutScripts.contains("<meta charset=\"utf-8\">"), !withoutScripts.contains("<script") else {
            throw ReplayStop(phase: "PAGE", failure: "HTML")
        }
        let page = withoutScripts.replacingOccurrences(of: "<meta charset=\"utf-8\">", with: "<meta charset=\"utf-8\">" + meta)
        return Page(html: page)
    }

    private static func resource(_ name: String, _ type: String) -> String? {
        Bundle.main.url(forResource: name, withExtension: type).flatMap { try? String(contentsOf: $0, encoding: .utf8) }
    }

    private static func quoted(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let text = String(data: data, encoding: .utf8)
        else { return "null" }
        return String(text.dropFirst().dropLast())
    }

    // MARK: Driver (AbemaBootstrapDriver.kt, the replay steps)

    private static let replyPoll: Duration = .milliseconds(20)
    private static let tokenUnits = 64 * 1024
    private static let answerUnits = 512 * 1024
    private static let replaySourceUnits = 2048 * 2 + 8192 + 512

    /// `window[name][function](...arguments)`, in the page's world.
    private func call(_ function: String, _ arguments: [Any] = []) async -> Any? {
        guard !stopped, function.range(of: "^[a-zA-Z]{1,32}$", options: .regularExpression) != nil else { return nil }
        let result = try? await web.callAsyncJavaScript(
            "const h = window[name]; if (!h) return null; const value = h[step](...args); return value === undefined ? null : value;",
            arguments: ["name": pageName, "step": function, "args": arguments],
            in: nil,
            contentWorld: .page
        )
        if result is NSNull { return nil }
        return result
    }

    private func string(_ function: String, _ arguments: [Any] = []) async -> String? {
        await call(function, arguments) as? String
    }

    private func handle(_ function: String, _ arguments: [Any] = []) async throws -> Int {
        guard let value = await call(function, arguments) as? NSNumber, value.intValue > 0 else {
            throw ReplayStop(phase: nil, failure: "PAGE_STOPPED")
        }
        return value.intValue
    }

    /// A step's held text, in chunks; the page releases it unless `keep`.
    private func read(_ handle: Int, maximum: Int, keep: Bool = false, deadline: Date) async throws -> String {
        while true {
            guard Date() < deadline else { throw ReplayStop(phase: nil, failure: "TIMER_EXPIRED") }
            guard let raw = await string("reply", [handle]),
                  let data = raw.data(using: .utf8),
                  let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { throw ReplayStop(phase: nil, failure: "PAGE_STOPPED") }
            switch reply["state"] as? String {
            case "PENDING":
                try await Task.sleep(for: Self.replyPoll)
                continue
            case "DONE":
                guard let length = reply["length"] as? Int, (0...maximum).contains(length) else {
                    throw ReplayStop(phase: nil, failure: "UNKNOWN")
                }
                var text = ""
                var units = 0
                while units < length {
                    guard let part = await string("body", [handle, units]), !part.isEmpty,
                          units + part.utf16.count <= length
                    else { throw ReplayStop(phase: nil, failure: "UNKNOWN") }
                    text += part
                    units += part.utf16.count
                }
                if !keep { _ = await call("release", [handle]) }
                return text
            default:
                throw ReplayStop(phase: nil, failure: "UNKNOWN")
            }
        }
    }

    /// A core read refusal is the page's, as Android maps it.
    private func refused(_ error: Error) async -> ReplayStop {
        guard let read = error as? AbemaBootstrapReadError else {
            await refuse(phase: nil, failure: "UNKNOWN")
            return ReplayStop(phase: nil, failure: "UNKNOWN")
        }
        let refusal = abemaBootstrapPhaseRefusal(error: read, diagnostic: false)
        await refuse(phase: refusal.phase, failure: refusal.failure)
        return ReplayStop(phase: refusal.phase, failure: refusal.failure)
    }

    private func refuse(phase: String?, failure: String) async {
        _ = await call("refuse", [phase.map { $0 as Any } ?? NSNull(), failure])
    }

    private func drive(episodeId: String) async throws {
        let deadline = Date().addingTimeInterval(45)
        // The page's identity (WebKit's WebCrypto guest login) first.
        var step: String?
        var scriptsNoted = false
        while step == nil {
            guard Date() < deadline else { throw ReplayStop(phase: nil, failure: "READINESS_TIMEOUT") }
            if !scriptsNoted, let shape = try? await web.callAsyncJavaScript(
                "return JSON.stringify({ start: typeof window.__tachiaiStartNativeBootstrap, " +
                    "chunks: (window.__LOADABLE_LOADED_CHUNKS__ || []).length, page: typeof window[name], " +
                    "secure: window.isSecureContext, origin: location.origin === 'https://abema.tv', " +
                    "subtle: typeof crypto.subtle, uuid: typeof crypto.randomUUID })",
                arguments: ["name": pageName], in: nil, contentWorld: .page
            ) as? String, shape.range(of: "^[{}\":,a-z0-9 ]{1,300}$", options: .regularExpression) != nil {
                scriptsNoted = true
                note("page scripts \(shape)")
            }
            if let failed = await pageFailure() { throw failed }
            step = await string("step")
            if step == nil { try await Task.sleep(for: .milliseconds(100)) }
        }
        guard step == "token" else { throw ReplayStop(phase: nil, failure: "UNKNOWN") }
        note("page identity ready (guest)")
        guard let localeText = await string("locale"),
              let localeData = localeText.data(using: .utf8),
              let locale = try? JSONSerialization.jsonObject(with: localeData) as? [String: Any],
              let language = locale["language"] as? String,
              let timeZone = locale["timeZone"] as? String,
              let tokenUrl = abemaRequestUrl(request: .mediaToken(language: language, timeZone: timeZone))
        else { throw ReplayStop(phase: nil, failure: "UNKNOWN") }
        let tokenText = try await read(try await handle("token", [tokenUrl]), maximum: Self.tokenUnits, deadline: deadline)
        let token: String
        do { token = try revealAbemaBootstrapMediaToken(bodyText: tokenText) } catch { throw await refused(error) }
        guard await string("mediaToken", [token, abemaAppVersion()]) == "ACCEPTED" else {
            throw ReplayStop(phase: nil, failure: "PAGE_STOPPED")
        }
        note("media token accepted")
        guard let programUrl = abemaBootstrapProgramUrl(episodeId: episodeId) else {
            throw ReplayStop(phase: nil, failure: "UNKNOWN")
        }
        let programHandle = try await handle("program", [programUrl])
        let programText = try await read(programHandle, maximum: Self.answerUnits, keep: true, deadline: deadline)
        let program: AbemaBootstrapProgram
        do {
            program = try abemaBootstrapProgram(
                bodyText: programText, episodeId: episodeId, configured: true,
                nowMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
        } catch { throw await refused(error) }
        note("program read: free replay window open")
        guard let gateway = abemaRequestUrl(request: .playbackResources(arin: program.arin)) else {
            throw ReplayStop(phase: nil, failure: "UNKNOWN")
        }
        let sourceHandle = try await handle("programSource", [
            programHandle, program.arin, NSNumber(value: program.expiresAtMs),
            program.timelinePrefix.map { $0 as Any } ?? NSNull(), gateway,
        ])
        let sourceText = try await read(sourceHandle, maximum: Self.replaySourceUnits, deadline: deadline)
        guard let sourceData = sourceText.data(using: .utf8),
              let source = try? JSONSerialization.jsonObject(with: sourceData) as? [String: Any],
              source.count == 4,
              let uri = source["uri"] as? String,
              let advertised = source["advertised"] as? String,
              let queryList = source["manifestQuery"] as? [[String: Any]], queryList.count <= 64,
              let streamObject = source["stream"] as? [String: Any], streamObject.count == 4,
              let technology = streamObject["technology"] as? String,
              let systemId = streamObject["systemId"] as? String,
              let rawKey = streamObject["rawKey"] as? Bool,
              let adMode = streamObject["adMode"] as? String
        else { throw ReplayStop(phase: nil, failure: "UNKNOWN") }
        var manifestQuery: [AbemaQueryPair] = []
        for pair in queryList {
            guard pair.count == 2, let name = pair["name"] as? String, let value = pair["value"] as? String else {
                throw ReplayStop(phase: nil, failure: "UNKNOWN")
            }
            manifestQuery.append(AbemaQueryPair(name: name, value: value))
        }
        let stream = AbemaReplayStream(technology: technology, systemId: systemId, rawKey: rawKey, adMode: adMode)
        note("provider selected: technology \(Self.closed(technology)) system \(Self.system(systemId)) rawKey \(rawKey) ads \(Self.closed(adMode)) manifest-query pairs \(manifestQuery.count)")
        guard let delivery = abemaReplayStreamDelivery(stream: stream, playable: configuration.deliveries) else {
            await refuse(phase: nil, failure: "UNKNOWN")
            throw ReplayStop(phase: "SOURCE", failure: "DELIVERY_NOT_ADMITTED")
        }
        guard abemaBootstrapDeliveryEpisodeSource(delivery: delivery, url: uri, episodeId: episodeId, mediaToken: token),
              abemaReplayDeliverySourceBound(
                  delivery: delivery, url: uri, advertised: advertised, episodeId: episodeId,
                  mediaToken: token, manifestQuery: manifestQuery)
        else {
            await refuse(phase: nil, failure: "UNKNOWN")
            throw ReplayStop(phase: "SOURCE", failure: "SOURCE_NOT_BOUND")
        }
        note("core admitted \(delivery == .hlsCustomRawKey ? "raw-key HLS" : "DASH Clear Key") and bound it to the advertised manifest")
        // The page's work ends here: AVPlayer plays, and no license is asked.
        _ = await call("stop")
        stopped = true
        guard delivery == .hlsCustomRawKey else {
            note("DASH selected: no DASH player on iPhone; stopped before any license")
            return
        }
        guard let media = URL(string: uri), media.absoluteString == uri else {
            throw ReplayStop(phase: "SOURCE", failure: "URL_NOT_STABLE")
        }
        let item = AVPlayerItem(url: media)
        player.replaceCurrentItem(with: item)
        player.play()
        note("AVPlayer given the provider's URL unchanged")
    }

    /// The page's own failure, once it has stopped.
    private func pageFailure() async -> ReplayStop? {
        guard let status = await string("status") else { return nil }
        guard status == "FAILED" || status == "STOPPED" else { return nil }
        return ReplayStop(phase: nil, failure: "PAGE_\(status)")
    }

    /// The page's closed metadata: phase, module count, HTTP status, failure.
    private func pageMetadata() async {
        let wasStopped = stopped
        stopped = false
        defer { stopped = wasStopped }
        guard let raw = await string("metadata"),
              let data = raw.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            note("page metadata unavailable")
            return
        }
        let phase = Self.closed(value["phase"] as? String ?? "-")
        let failure = Self.closed(value["failure"] as? String ?? "-")
        note("page phase \(phase) failure \(failure) http \(value["http"] ?? "-") modules \(value["modules"] ?? "-") lastModule \(value["lastModule"] ?? "-")")
    }

    private static func closed(_ value: String) -> String {
        value.range(of: "^[A-Za-z_]{1,40}$", options: .regularExpression) != nil ? value : "OTHER"
    }

    private static func system(_ id: String) -> String {
        switch id {
        case "81376844-f976-481e-a84e-cc25d39b0b33": return "custom"
        case "94ce86fb-07ff-4f43-adb8-93d2fa968ca2": return "FAIRPLAY"
        case "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed": return "widevine"
        case "9a04f079-9840-4286-ab92-e65be0885f95": return "playready"
        default: return "OTHER"
        }
    }

    // MARK: WebView policy (Android's WebViewClient, as far as WKWebView allows)

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        let mainFrame = navigationAction.targetFrame?.isMainFrame ?? false
        // Only the page itself, once, as the main frame.
        if mainFrame, navigationAction.request.url == bootstrapPage, !documentStarted {
            documentStarted = true
            return .allow
        }
        navigationRefused += 1
        note("navigation refused (\(mainFrame ? "main frame" : "subframe"))")
        return .cancel
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        note("page process terminated")
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        nil
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        .deny
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async {}

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
        false
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo
    ) async -> String? {
        nil
    }

    // MARK: Status

    private func tick() {
        let now = elapsed()
        header = "t=\(now)s episode set, deliveries \(configuration.pageDeliveries), navigation refused \(navigationRefused)"
        guard let item = player.currentItem else { return }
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
        case .waitingToPlayAtSpecifiedRate:
            control = "waiting(\((player.reasonForWaitingToPlay?.rawValue ?? "-").replacingOccurrences(of: "AVPlayerWaiting", with: "")))"
        @unknown default: control = "?"
        }
        var audio = 0
        var video = 0
        for track in item.tracks {
            switch track.assetTrack?.mediaType {
            case .some(.audio): audio += 1
            case .some(.video): video += 1
            default: break
            }
        }
        var error = "none"
        if let failure = item.error as NSError? {
            error = "\(failure.domain) \(failure.code)"
        } else if let last = item.errorLog()?.events.last {
            error = "log \(item.errorLog()?.events.count ?? 0), last \(last.errorDomain) \(last.errorStatusCode)"
        }
        let access = item.accessLog()?.events.last
        let indicated = access.map { String(format: "%.0f", $0.indicatedBitrate / 1000) } ?? "-"
        let size = item.presentationSize
        var window = "-"
        if let range = item.seekableTimeRanges.last?.timeRangeValue {
            window = String(format: "%.0f-%.0f", range.start.seconds, range.end.seconds)
        }
        playback = [
            "AVPlayer \(status) \(control) t \(String(format: "%.1f", player.currentTime().seconds)) seekable \(window)",
            "\(Int(size.width))x\(Int(size.height)) tracks a \(audio) v \(video) kbps \(indicated) "
                + "stalls \(access.map { String($0.numberOfStalls) } ?? "-") error \(error)",
        ]
        if now - lastLogged >= 10 {
            lastLogged = now
            playback.forEach { replayLog("t=\(now) \($0)") }
        }
    }
}

private final class ReplayPlayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }

    var playerLayer: AVPlayerLayer {
        // swiftlint:disable:next force_cast
        layer as! AVPlayerLayer
    }
}

private struct ReplayPlayerSurface: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> ReplayPlayerView {
        let view = ReplayPlayerView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ view: ReplayPlayerView, context: Context) {}
}

private struct ReplayPageSurface: UIViewRepresentable {
    let web: WKWebView

    func makeUIView(context: Context) -> WKWebView { web }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

struct AbemaReplayView: View {
    @StateObject private var model: AbemaReplayModel

    init(configuration: AbemaReplayConfiguration) {
        _model = StateObject(wrappedValue: AbemaReplayModel(configuration: configuration))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            SwiftUI.Text("ABEMA replay #1563 stage B (developer only)")
                .font(.caption.bold())
                .accessibilityIdentifier("abema-replay")
            SwiftUI.Text(model.header)
                .font(.system(size: 9, design: .monospaced))
            HStack(spacing: 4) {
                ReplayPlayerSurface(player: model.player)
                    .frame(maxWidth: .infinity)
                // The bootstrap page: it shows only its own text.
                ReplayPageSurface(web: model.web)
                    .frame(width: 90)
                    .opacity(0.5)
            }
            .frame(height: 160)
            SwiftUI.Text(model.playback.joined(separator: "\n"))
                .font(.system(size: 9, design: .monospaced))
            SwiftUI.Text(model.lines.suffix(24).joined(separator: "\n"))
                .font(.system(size: 8.5, design: .monospaced))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
        .preferredColorScheme(.dark)
        .onAppear { model.start() }
    }
}
#endif
