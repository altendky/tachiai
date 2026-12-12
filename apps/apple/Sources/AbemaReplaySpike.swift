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
// A second AVPlayer plays beside it (`-tachiaiSpikeSecond twitch|test|none`,
// a live Twitch channel through the core by default, `-tachiaiSpikeChannel`),
// and a timed script (`-tachiaiSpikeScript 0` turns it off) changes volumes,
// seeks and pauses each, counted from the first one's playback.
// `-tachiaiSpikeWide 1` gives the replay the full width. `-tachiaiSpikeFirst
// test` plays a public stream in the replay's place and asks ABEMA nothing.
//
// `-tachiaiSpikeSlots <channel>/<slot>,on-air` instead only lists the stream
// classes the provider's gateway offers for broadcast slots, and plays
// nothing; `on-air` is the News slot the region page names.
//
// Logs, the screen and the notes file in the app's own container carry closed
// phases, categories, counts, times and sizes only: no URLs, tokens, keys or
// answers.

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
    /// The second player: `twitch`, `test` or `none`.
    let second: String
    let channel: String
    let script: Bool
    let wide: Bool
    /// A public stream in the replay's place; nothing is asked of ABEMA.
    let rehearsal: Bool
    /// Broadcast slots to observe, instead of a replay.
    let slots: [String]

    static func fromLaunchArguments() -> AbemaReplayConfiguration {
        let defaults = UserDefaults.standard
        let deliveries: [AbemaReplayDelivery] = defaults.string(forKey: "tachiaiSpikeDelivery") == "dash"
            ? [.dashCustomClearKey] : [.hlsCustomRawKey]
        return AbemaReplayConfiguration(
            episodeId: defaults.string(forKey: "tachiaiSpikeEpisode") ?? "",
            deliveries: deliveries,
            second: defaults.string(forKey: "tachiaiSpikeSecond") ?? "twitch",
            channel: defaults.string(forKey: "tachiaiSpikeChannel") ?? "midnightsumo",
            script: defaults.string(forKey: "tachiaiSpikeScript") != "0",
            wide: defaults.string(forKey: "tachiaiSpikeWide") == "1",
            rehearsal: defaults.string(forKey: "tachiaiSpikeFirst") == "test",
            slots: (defaults.string(forKey: "tachiaiSpikeSlots") ?? "").split(separator: ",").map(String.init)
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

/// What one page prepares: an episode, or a slot as `channel/slot`.
private enum PageSource {
    case episode(String)
    case slot(String)

    var run: AbemaBootstrapRun {
        switch self {
        case .episode(let id):
            return AbemaBootstrapRun(episodeId: id, channelId: nil, slotIdentity: nil, modern: false, continuous: false)
        case .slot(let identity):
            return AbemaBootstrapRun(episodeId: nil, channelId: nil, slotIdentity: identity, modern: false, continuous: true)
        }
    }
}

/// A refusal of the run: a closed phase and category, as the page names them.
private struct ReplayStop: Error {
    let phase: String?
    let failure: String
}

@MainActor
final class AbemaReplayModel: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    @Published private(set) var lines: [String] = ["starting"]
    @Published private(set) var playback: [String] = ["no item", "no item"]
    @Published var gains: [Float] = [1, 0.3] {
        didSet { applyGains() }
    }
    @Published private(set) var header = "starting"

    let configuration: AbemaReplayConfiguration
    /// The replay, then the second player.
    let players = [AVPlayer(), AVPlayer()]
    let web: WKWebView
    private var started = false
    private var startedAt = Date()
    private var documentStarted = false
    private var navigationRefused = 0
    private var pageName = ""
    private var stopped = false
    private var loop: Task<Void, Never>?
    private var lastLogged = -10
    private var watches = [PlayerWatch(), PlayerWatch()]
    private var layers: [AVPlayerLayer?] = [nil, nil]
    private var poller: Task<Void, Never>?
    private var counters: [Task<Void, Never>] = []
    private var observers: [any NSObjectProtocol] = []
    private var scriptStart: Date?
    private var nextStep = 0
    private var mark: (at: Date, positions: [Double])?
    private var backgroundAt: Date?
    private var notesFile: FileHandle?
    private var verified: [String: Data] = [:]
    private var onAir: [String] = []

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
        openNotes()
        observe()
        applyGains()
        loop = Task { [weak self] in
            while !Task.isCancelled {
                self?.tick()
                try? await Task.sleep(for: .seconds(1))
            }
        }
        poller = Task { [weak self] in
            while !Task.isCancelled {
                self?.poll()
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
        if configuration.slots.isEmpty { Task { await self.startSecond() } }
        Task { await self.run() }
    }

    private func elapsed() -> Int {
        Int(Date().timeIntervalSince(startedAt))
    }

    private func note(_ line: String) {
        let timed = "t=\(elapsed()) \(line)"
        lines.append(timed)
        replayLog(line)
        keep(timed)
    }

    /// The same closed notes in a file of the app's own container, replaced
    /// at each launch: a long run's notes do not fit the screen.
    private func openNotes() {
        guard let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        let file = folder.appendingPathComponent("spike-notes.txt")
        guard (try? Data().write(to: file)) != nil else { return }
        notesFile = try? FileHandle(forWritingTo: file)
    }

    private func keep(_ line: String) {
        try? notesFile?.write(contentsOf: Data((line + "\n").utf8))
    }

    // MARK: Run

    private func run() async {
        if configuration.rehearsal {
            note("rehearsal: a public stream in the replay's place; nothing asked of ABEMA")
            give(0, SpikeSource.muxTest, live: false)
            return
        }
        if !configuration.slots.isEmpty {
            await observeSlots()
            return
        }
        let episodeId = configuration.episodeId
        guard abemaIdentityValid(kind: .episode, id: episodeId) else {
            note("no valid -tachiaiSpikeEpisode; nothing requested")
            return
        }
        note("deliveries \(configuration.pageDeliveries)")
        do {
            try await open(.episode(episodeId))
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

    /// A fresh page for `source`.
    private func open(_ source: PageSource) async throws {
        if verified.isEmpty { try await fetchBundles() }
        let page = try preparePage(source)
        note("loading the page at Android's page origin")
        documentStarted = false
        stopped = false
        web.loadHTMLString(page.html, baseURL: bootstrapPage)
    }

    private func fetchBundles() async throws {
        let limits = abemaPublicBundleLimits()
        let pins = abemaPublicBundles().filter { ["application", "support", "legacy", "utilities"].contains($0.role) }
            .map { (role: $0.role, url: $0.url, size: Int($0.size), sha256: $0.sha256) }
        let maximumBytes = Int(limits.maximumBytes)
        let totalMs = Int(limits.totalMs)
        let readMs = Int(limits.readMs)
        // All four at once; stage B's first build took them one by one.
        let begun = Date()
        await withTaskGroup(of: (String, SpikeBundles.Fetched).self) { group in
            for pin in pins {
                group.addTask {
                    (pin.role, await SpikeBundles.fetch(
                        url: pin.url, size: pin.size, sha256: pin.sha256,
                        maximumBytes: maximumBytes, totalMs: totalMs, readMs: readMs
                    ))
                }
            }
            for await (role, fetched) in group {
                note("bundle \(role): \(fetched.result)")
                verified[role] = fetched.bytes
            }
        }
        note("bundles together: \(Self.seconds(since: begun)) s")
        guard verified.count == 4 else {
            verified = [:]
            throw ReplayStop(phase: "BUNDLES", failure: "UNVERIFIED")
        }
    }

    /// Android's page, its scripts and the verified bundles, in Android's order.
    private func preparePage(_ source: PageSource) throws -> Page {
        guard let html = Self.resource("native-bootstrap", "html"),
              let control = Self.resource("native-bootstrap", "js"),
              let initialize = Self.resource("native-bootstrap-initialize", "js"),
              control.contains("__ABEMA_REQUEST_MS__"),
              let policy = abemaBootstrapDeliveryCsp(run: source.run, playable: configuration.deliveries)
        else { throw ReplayStop(phase: "PAGE", failure: "RESOURCES") }
        // Android's AbemaHelperScripts: the core's request limit in the page.
        let controlScript = control.replacingOccurrences(of: "__ABEMA_REQUEST_MS__", with: String(abemaRequestLimits().requestMs))
        var nonceBytes = [UInt8](repeating: 0, count: 16)
        guard SecRandomCopyBytes(kSecRandomDefault, nonceBytes.count, &nonceBytes) == errSecSuccess else {
            throw ReplayStop(phase: "PAGE", failure: "NONCE")
        }
        let nonce = nonceBytes.map { String(format: "%02x", $0) }.joined()
        pageName = "__tachiaiNative_" + nonce
        var episodeArgument = "undefined"
        var slotArgument = "undefined"
        switch source {
        case .episode(let id): episodeArgument = Self.quoted(id)
        case .slot(let identity): slotArgument = Self.quoted(identity)
        }
        // CachedPrototypeAbemaSession's arguments for a configured guest replay.
        let arguments = [
            "__NONCE__": nonce,
            "__NATIVE_REPLAY__": "true",
            "__EPISODE_ARGUMENT__": episodeArgument,
            "__CHANNEL_ARGUMENT__": "undefined",
            "__SLOT_ARGUMENT__": slotArgument,
            "__ACCOUNT_ARGUMENT__": "undefined",
            "__CHANNEL_DIAGNOSTIC__": "false",
            "__MODERN_CHANNEL_CONTEXT__": "false",
            "__CONTINUOUS_SLOT_PLAYBACK__": source.run.continuous ? "true" : "false",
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

    /// The page's guest identity and media token, as every source starts.
    private func prepareToken(deadline: Date) async throws -> String {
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
        return token
    }

    private func drive(episodeId: String) async throws {
        let deadline = Date().addingTimeInterval(45)
        let token = try await prepareToken(deadline: deadline)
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
        give(0, media, live: false)
        note("AVPlayer given the provider's URL unchanged")
    }

    // MARK: Slots, observation only

    private func observeSlots() async {
        for wanted in configuration.slots {
            if wanted != "on-air" {
                note("SLOT \(wanted.split(separator: "/").first.map(String.init) ?? "-"): asked for")
                guard await observeSlot(wanted) != nil else { return }
                continue
            }
            note("SLOT on air: \(onAir.count) candidates from the region page")
            // The page names later slots too; the first airing one answers.
            for candidate in onAir.prefix(4) {
                guard let airing = await observeSlot("abema-news/" + candidate) else { return }
                if airing { break }
            }
        }
        note("slots done; nothing was played")
    }

    /// Whether the slot was airing and its gateway answered, or nil when the
    /// run must stop: only the slot's own refusals let the next one be read.
    private func observeSlot(_ identity: String) async -> Bool? {
        guard abemaIdentityValid(kind: .slot, id: identity) else {
            note("not a slot identity")
            return false
        }
        do {
            try await open(.slot(identity))
            return try await driveSlot(identity)
        } catch let stop as ReplayStop {
            note("STOPPED phase \(stop.phase ?? "-") failure \(stop.failure)")
            let http = await pageMetadata()
            // About this slot: the core refused it, it is another channel's, or
            // ABEMA does not know it. A 403 or a region refusal ends the run.
            if http == 401 || http == 403 { return nil }
            let own = (stop.phase ?? "").hasPrefix("SLOT_") || stop.phase == "SOURCE"
                || stop.failure == "RESPONSE_VALIDATION_REFUSED" || http == 400 || http == 404
            return own ? false : nil
        } catch {
            note("STOPPED \((error as NSError).domain) \((error as NSError).code)")
            return nil
        }
    }

    private func driveSlot(_ identity: String) async throws -> Bool {
        let parts = identity.split(separator: "/").map(String.init)
        let deadline = Date().addingTimeInterval(45)
        _ = try await prepareToken(deadline: deadline)
        guard let regionUrl = abemaRequestUrl(request: .regionPage), let slotUrl = abemaRequestUrl(request: .slot(slotId: parts[1])) else {
            throw ReplayStop(phase: nil, failure: "UNKNOWN")
        }
        let regionText = try await read(try await handle("region", [regionUrl]), maximum: Self.answerUnits, deadline: deadline)
        let region: AbemaBootstrapRegion
        do { region = try abemaBootstrapRegion(pageText: regionText) } catch {
            _ = await refused(error)
            throw ReplayStop(phase: "REGION", failure: "REFUSED")
        }
        if region.status {
            _ = try await read(try await handle("regionCheck", [region.cdnUrl]), maximum: 0, deadline: deadline)
        }
        note("region page allows playback\(region.status ? ", CDN check passed" : "")")
        if onAir.isEmpty { onAir = Self.slotNames(regionText) }
        let slotText = try await read(try await handle("slot", [slotUrl]), maximum: Self.answerUnits, deadline: deadline)
        let plan: AbemaBootstrapSlot
        do {
            plan = try abemaBootstrapDeliverySlot(
                playable: configuration.deliveries, bodyText: slotText, slotIdentity: identity,
                access: AbemaSlotAccess(continuous: true, premium: false), chaseAuthorityIds: nil, premiumLapsed: false,
                nowMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
        } catch { throw await refused(error) }
        guard case .resource(let arin, let airing, _, _) = plan else {
            if case .notStarted = plan { note("slot has not started") } else { note("slot has no resource plan") }
            _ = await call("stop")
            return false
        }
        note("slot allowed for a guest: \(airing ? "on air" : "finished, free catch-up open"), resource name present")
        guard let gateway = abemaRequestUrl(request: .playbackResources(arin: arin)) else {
            throw ReplayStop(phase: nil, failure: "UNKNOWN")
        }
        let text = try await read(try await handle("slotStreams", [arin, gateway]), maximum: Self.tokenUnits, deadline: deadline)
        _ = await call("stop")
        guard let data = text.data(using: .utf8), let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            throw ReplayStop(phase: nil, failure: "UNKNOWN")
        }
        note("gateway offers \(rows.count) streams")
        for row in rows {
            func word(_ key: String) -> String { Self.closed(row[key] as? String ?? "-") }
            func flag(_ key: String) -> String { (row[key] as? Bool) == true ? "yes" : "no" }
            let ads = (row["ads"] as? [String] ?? []).map(Self.closed).joined(separator: "+")
            let named = row["named"] as? Int ?? 0
            let manifests = row["manifests"] as? Int ?? 0
            let stream = [word("kind"), word("technology"), word("system"), "rawKey", flag("rawKey"), "ads", ads]
            let verdict = ["provider", flag("provider"), "playable", flag("playable"), "names-slot", "\(named)/\(manifests)"]
            note("  " + (stream + verdict).joined(separator: " "))
        }
        return airing
    }

    /// The slots the News page names, in its order; kept in memory only.
    private static func slotNames(_ page: String) -> [String] {
        guard let pattern = try? NSRegularExpression(pattern: "(?:/slots/|\"slotId\":\")([A-Za-z0-9][A-Za-z0-9_-]{7,63})") else { return [] }
        var names: [String] = []
        for match in pattern.matches(in: page, range: NSRange(page.startIndex..., in: page)) {
            guard let range = Range(match.range(at: 1), in: page) else { continue }
            let name = String(page[range])
            if !names.contains(name) { names.append(name) }
        }
        return names
    }

    /// The page's own failure, once it has stopped.
    private func pageFailure() async -> ReplayStop? {
        guard let status = await string("status") else { return nil }
        guard status == "FAILED" || status == "STOPPED" else { return nil }
        return ReplayStop(phase: nil, failure: "PAGE_\(status)")
    }

    /// The page's closed metadata: phase, module count, HTTP status, failure.
    @discardableResult
    private func pageMetadata() async -> Int? {
        let wasStopped = stopped
        stopped = false
        defer { stopped = wasStopped }
        guard let raw = await string("metadata"),
              let data = raw.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            note("page metadata unavailable")
            return nil
        }
        let phase = Self.closed(value["phase"] as? String ?? "-")
        let failure = Self.closed(value["failure"] as? String ?? "-")
        note("page phase \(phase) failure \(failure) http \(value["http"] ?? "-") modules \(value["modules"] ?? "-") lastModule \(value["lastModule"] ?? "-")")
        return value["http"] as? Int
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

    // MARK: Players

    private struct PlayerWatch {
        var given: Date?
        var live = false
        /// Whether the spike wants it playing.
        var wanted = false
        var framed = false
        var variantsAsked = false
        var failed = false
        var control = ""
        var size = CGSize.zero
        var kbps = 0.0
        var stalls = 0
        /// A seek the player has not resumed from yet.
        var seek: (begun: Date, note: String, landed: Double?)?
        /// AVFoundation's own request events, by class; never their contents.
        var requests: [String: Int] = [:]
    }

    static let names = ["ABEMA", "second"]

    private static func seconds(since date: Date) -> String {
        String(format: "%.1f", Date().timeIntervalSince(date))
    }

    private func position(_ index: Int) -> Double {
        let seconds = players[index].currentTime().seconds
        return seconds.isFinite ? seconds : 0
    }

    private func window(_ index: Int) -> CMTimeRange? {
        players[index].currentItem?.seekableTimeRanges.last?.timeRangeValue
    }

    private func applyGains() {
        for index in players.indices { players[index].volume = gains[index] }
    }

    func attach(_ index: Int, _ layer: AVPlayerLayer) {
        layers[index] = layer
    }

    private func give(_ index: Int, _ media: URL, live: Bool) {
        let item = AVPlayerItem(url: media)
        if live {
            // The core's live target offset, as the players spike uses it.
            item.configuredTimeOffsetFromLive = CMTime(value: twitchLiveTargetOffsetMs(), timescale: 1000)
            item.automaticallyPreservesTimeOffsetFromLive = true
        }
        var watch = PlayerWatch()
        watch.given = Date()
        watch.live = live
        watch.wanted = true
        watches[index] = watch
        players[index].replaceCurrentItem(with: item)
        players[index].play()
        if #available(iOS 18.0, *) { countRequests(index, item) }
    }

    private func startSecond() async {
        switch configuration.second {
        case "none":
            return
        case "test":
            note("second: Apple's public test stream")
            give(1, SpikeSource.appleBipbop, live: false)
        default:
            let media = await SpikeTwitch.resolve(channel: configuration.channel) { [weak self] phase in
                self?.note("second: Twitch \(phase)")
            }
            guard let media else { return }
            give(1, media, live: true)
        }
    }

    @available(iOS 18.0, *)
    private func countRequests(_ index: Int, _ item: AVPlayerItem) {
        count(index, item, AVMetricHLSPlaylistRequestEvent.self, "playlist")
        count(index, item, AVMetricHLSMediaSegmentRequestEvent.self, "segment")
        count(index, item, AVMetricContentKeyRequestEvent.self, "key")
        count(index, item, AVMetricPlayerItemVariantSwitchEvent.self, "switch")
    }

    /// Counts the events only; nothing of an event is read.
    @available(iOS 18.0, *)
    private func count<Event: AVMetricEvent>(_ index: Int, _ item: AVPlayerItem, _ type: Event.Type, _ name: String) {
        counters.append(Task { [weak self] in
            do {
                for try await _ in item.metrics(forType: type) {
                    self?.watches[index].requests[name, default: 0] += 1
                }
            } catch {
                self?.note("\(Self.names[index]) \(name) count ended")
            }
        })
    }

    func togglePlay(_ index: Int) {
        watches[index].wanted ? pause(index) : resume(index)
    }

    private func pause(_ index: Int) {
        watches[index].wanted = false
        players[index].pause()
    }

    private func resume(_ index: Int) {
        watches[index].wanted = true
        watches[index].seek = (Date(), "resume", position(index))
        players[index].play()
    }

    func seek(_ index: Int, by offset: Double) {
        seek(index, to: position(index) + offset, "\(offset < 0 ? "back" : "forward") \(Int(abs(offset))) s")
    }

    private func seek(_ index: Int, to requested: Double, _ name: String) {
        guard let range = window(index) else {
            note("\(Self.names[index]) \(name): nothing seekable")
            return
        }
        let target = min(max(requested, range.start.seconds), max(range.start.seconds, range.end.seconds - 1))
        let begun = Date()
        watches[index].seek = (begun, name, nil)
        note("\(Self.names[index]) \(name): \(Int(position(index))) to \(Int(target))")
        let tolerance = CMTime(seconds: 1, preferredTimescale: 1000)
        Task { [weak self] in
            guard let self else { return }
            let finished = await self.players[index].seek(
                to: CMTime(seconds: target, preferredTimescale: 1000), toleranceBefore: tolerance, toleranceAfter: tolerance
            )
            // A later seek replaces this one.
            guard self.watches[index].seek?.begun == begun else { return }
            self.watches[index].seek?.landed = self.position(index)
            self.note("\(Self.names[index]) \(name): done \(finished) in \(Self.seconds(since: begun)) s at \(Int(self.position(index)))")
        }
    }

    private func toLive(_ index: Int) {
        guard let range = window(index) else { return }
        let offset = watches[index].live ? Double(twitchLiveTargetOffsetMs()) / 1000 : 30
        seek(index, to: range.end.seconds - offset, watches[index].live ? "to live" : "to the end less 30 s")
    }

    /// Seconds after the first player starts, and what happens then.
    private static let steps: [(at: Double, name: String)] = [
        (10, "volume ABEMA 1 second 0"),
        (22, "volume ABEMA 0 second 1"),
        (34, "volume both 0.5"),
        (46, "ABEMA forward 30 s"),
        (60, "ABEMA back 30 s"),
        (74, "ABEMA to 600 s"),
        (90, "ABEMA to the end less 30 s"),
        (105, "ABEMA to 120 s"),
        (120, "ABEMA pause for 60 s"),
        (180, "ABEMA resume"),
        (195, "second back 30 s"),
        (210, "second to live"),
        (225, "second pause"),
        (240, "second resume"),
        (255, "volume ABEMA 1 second 0.3; script done"),
    ]

    private func runSteps() {
        guard configuration.script, let scriptStart, backgroundAt == nil, nextStep < Self.steps.count,
              Date().timeIntervalSince(scriptStart) >= Self.steps[nextStep].at
        else { return }
        // How far each moved since the last step: whether one disturbed the other.
        let positions = players.indices.map { position($0) }
        if let mark {
            let moved = players.indices.map { "\(Self.names[$0]) \(String(format: "%+.1f", positions[$0] - mark.positions[$0]))" }
            note("moved in \(Self.seconds(since: mark.at)) s: \(moved.joined(separator: ", "))")
        }
        mark = (Date(), positions)
        let step = nextStep
        nextStep += 1
        note("STEP \(Self.steps[step].name)")
        switch step {
        case 0: gains = [1, 0]
        case 1: gains = [0, 1]
        case 2: gains = [0.5, 0.5]
        case 3: seek(0, by: 30)
        case 4: seek(0, by: -30)
        case 5: seek(0, to: 600, "to 600 s")
        case 6: toLive(0)
        case 7: seek(0, to: 120, "to 120 s")
        case 8: pause(0)
        case 9: resume(0)
        case 10: seek(1, by: -30)
        case 11: toLive(1)
        case 12: pause(1)
        case 13: resume(1)
        default: gains = [1, 0.3]
        }
    }

    /// Ten times a second: first frames, state changes and resumed seeks.
    private func poll() {
        for index in players.indices {
            guard let item = players[index].currentItem, let given = watches[index].given else { continue }
            let name = Self.names[index]
            if !watches[index].framed, layers[index]?.isReadyForDisplay == true {
                watches[index].framed = true
                note("\(name) first frame \(Self.seconds(since: given)) s after its URL, \(Self.seconds(since: startedAt)) s after launch")
            }
            let control = Self.control(players[index])
            if control != watches[index].control {
                watches[index].control = control
                note("\(name) \(control) at \(String(format: "%.1f", position(index)))")
                if index == 0, control == "playing", scriptStart == nil { scriptStart = Date() }
            }
            if let seek = watches[index].seek, let landed = seek.landed, control == "playing", position(index) > landed + 0.1 {
                watches[index].seek = nil
                note("\(name) \(seek.note): moving again after \(Self.seconds(since: seek.begun)) s")
            }
            if item.status == .readyToPlay, !watches[index].variantsAsked {
                watches[index].variantsAsked = true
                noteVariants(index, item)
            }
            if item.status == .failed, !watches[index].failed {
                watches[index].failed = true
                let failure = item.error as NSError?
                note("\(name) FAILED \(failure?.domain ?? "-") \(failure?.code ?? 0)")
            }
            let stalls = item.accessLog()?.events.reduce(0) { $0 + max(0, $1.numberOfStalls) } ?? 0
            if stalls != watches[index].stalls {
                watches[index].stalls = stalls
                note("\(name) stalls now \(stalls)")
            }
            let size = item.presentationSize
            let kbps = item.accessLog()?.events.last?.indicatedBitrate ?? 0
            if size != watches[index].size || (kbps > 0 && kbps != watches[index].kbps) {
                watches[index].size = size
                if kbps > 0 { watches[index].kbps = kbps }
                let observed = item.accessLog()?.events.last?.observedBitrate ?? 0
                note("\(name) quality \(Int(size.width))x\(Int(size.height)) \(Self.kbps(kbps)) kbps, measured \(Self.kbps(observed)), at \(Int(position(index)))")
            }
        }
    }

    /// The qualities the asset offers, from AVFoundation: sizes and rates only.
    private func noteVariants(_ index: Int, _ item: AVPlayerItem) {
        guard let asset = item.asset as? AVURLAsset else { return }
        Task { [weak self] in
            do {
                let variants = try await asset.load(.variants)
                let offered = variants.map { variant -> (rate: Double, text: String) in
                    let rate = variant.peakBitRate ?? variant.averageBitRate ?? 0
                    let size = variant.videoAttributes?.presentationSize ?? .zero
                    return (rate, "\(size == .zero ? "no size" : "\(Int(size.width))x\(Int(size.height))")@\(Self.kbps(rate))")
                }.sorted { $0.rate < $1.rate }
                self?.note("\(Self.names[index]) offers \(variants.count) variants: \(offered.map(\.text).joined(separator: " "))")
            } catch {
                self?.note("\(Self.names[index]) variants unavailable \((error as NSError).code)")
            }
        }
        let surface = layers[index].map { layer in
            "\(Int(layer.bounds.width * layer.contentsScale))x\(Int(layer.bounds.height * layer.contentsScale))"
        } ?? "-"
        let limit = item.preferredMaximumResolution
        note("\(Self.names[index]) view \(surface) px, rate limit \(Self.kbps(item.preferredPeakBitRate)), size limit \(Int(limit.width))x\(Int(limit.height)), starts on first variant \(item.startsOnFirstEligibleVariant)")
    }

    private static func kbps(_ rate: Double) -> String {
        rate.isFinite && rate > 0 ? String(format: "%.0f", rate / 1000) : "-"
    }

    private static func control(_ player: AVPlayer) -> String {
        switch player.timeControlStatus {
        case .playing: return "playing"
        case .paused: return "paused"
        case .waitingToPlayAtSpecifiedRate:
            return "waiting(\((player.reasonForWaitingToPlay?.rawValue ?? "-").replacingOccurrences(of: "AVPlayerWaiting", with: "")))"
        @unknown default: return "?"
        }
    }

    // MARK: Background, interruptions and the end

    private func observe() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in self?.wentToBackground() }
        })
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in self?.becameActive() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? UInt.max
            MainActor.assumeIsolated { () -> Void in self?.note("audio interruption \(type == 1 ? "began" : "ended")") }
        })
        observers.append(center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { () -> Void in self?.note("an item played to its end") }
        })
    }

    private func summary() -> String {
        players.indices.filter { watches[$0].given != nil }
            .map { "\(Self.names[$0]) \(Self.control(players[$0])) at \(Int(position($0)))" }
            .joined(separator: ", ")
    }

    private func wentToBackground() {
        backgroundAt = Date()
        note("BACKGROUND: \(summary())")
    }

    private func becameActive() {
        guard let since = backgroundAt else { return }
        note("RETURNED after \(Self.seconds(since: since)) s: \(summary())")
        Task { [weak self] in
            // Whether either resumes by itself, then whether play() does it.
            try? await Task.sleep(for: .seconds(3))
            guard let self else { return }
            self.note("3 s later: \(self.summary())")
            for index in self.players.indices where self.watches[index].wanted && self.players[index].timeControlStatus == .paused {
                self.note("\(Self.names[index]) asked to play again")
                self.resume(index)
            }
            self.backgroundAt = nil
        }
    }

    // MARK: Status

    private func tick() {
        let now = elapsed()
        let replay = configuration.rehearsal ? "rehearsal" : !configuration.slots.isEmpty ? "slots, no playback" :
            abemaIdentityValid(kind: .episode, id: configuration.episodeId) ? "episode given" : "no valid episode"
        header = "t=\(now)s \(replay), deliveries \(configuration.pageDeliveries), navigation refused \(navigationRefused)"
        runSteps()
        for index in players.indices { playback[index] = describe(index) }
        if now - lastLogged >= 10 {
            lastLogged = now
            for index in players.indices where watches[index].given != nil {
                let line = "t=\(now) = " + playback[index].replacingOccurrences(of: "\n", with: " | ")
                replayLog(line)
                keep(line)
            }
        }
    }

    private func describe(_ index: Int) -> String {
        guard let item = players[index].currentItem else { return "\(Self.names[index]) no item" }
        let status: String
        switch item.status {
        case .readyToPlay: status = "ready"
        case .failed: status = "failed"
        case .unknown: status = "unknown"
        @unknown default: status = "?"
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
        // AVPlayer's own access log, summed over its entries.
        var media = 0
        var bytes: Int64 = 0
        var overdue = 0
        for event in item.accessLog()?.events ?? [] {
            media += max(0, event.numberOfMediaRequests)
            bytes += max(0, event.numberOfBytesTransferred)
            overdue += max(0, event.downloadOverdue)
        }
        let last = item.accessLog()?.events.last
        let size = item.presentationSize
        var seekable = "-"
        if let range = window(index) {
            seekable = String(format: "%.0f-%.0f", range.start.seconds, range.end.seconds)
        }
        let requests = watches[index].requests.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: " ")
        return [
            "\(Self.names[index]) \(status) \(Self.control(players[index])) t \(String(format: "%.1f", position(index))) seekable \(seekable) vol \(String(format: "%.1f", gains[index]))",
            "\(Int(size.width))x\(Int(size.height)) a \(audio) v \(video) kbps \(Self.kbps(last?.indicatedBitrate ?? 0))/\(Self.kbps(last?.observedBitrate ?? 0)) stalls \(watches[index].stalls)",
            "media requests \(media) MB \(String(format: "%.1f", Double(bytes) / 1_000_000)) overdue \(overdue); events \(requests.isEmpty ? "-" : requests)",
            "error \(error)",
        ].joined(separator: "\n")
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
    let attach: (AVPlayerLayer) -> Void

    func makeUIView(context: Context) -> ReplayPlayerView {
        let view = ReplayPlayerView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        attach(view.playerLayer)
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
        GeometryReader { space in
            // Landscape puts the notes beside the players, so none is cut off.
            let landscape = space.size.width > space.size.height
            let layout = landscape
                ? AnyLayout(HStackLayout(alignment: .top, spacing: 6))
                : AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
            let width = landscape ? space.size.width * 0.5 : space.size.width
            let height = model.configuration.wide ? width * 9 / 16 : landscape ? 120 : 150
            layout {
                VStack(alignment: .leading, spacing: 3) {
                    surface(0).frame(width: width, height: height)
                    if model.configuration.second != "none" {
                        surface(1).frame(width: width, height: landscape ? 100 : 120)
                    }
                    ForEach(0..<(model.configuration.second == "none" ? 1 : 2), id: \.self) { index in
                        controls(index)
                    }
                }
                .frame(width: width)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .top) {
                        VStack(alignment: .leading) {
                            SwiftUI.Text("ABEMA replay #1563 stage B (developer only)")
                                .font(.caption.bold())
                                .accessibilityIdentifier("abema-replay")
                            text(model.header, 8.5)
                        }
                        Spacer(minLength: 0)
                        // The bootstrap page: it shows only its own text.
                        ReplayPageSurface(web: model.web)
                            .frame(width: 40, height: 30)
                            .opacity(0.5)
                    }
                    text(model.playback.joined(separator: "\n"), 8.5)
                    // The newest notes at the bottom, the oldest clipped.
                    text(model.lines.suffix(40).joined(separator: "\n"), 8)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
                        .clipped()
                }
            }
        }
        .padding(.horizontal, 4)
        .preferredColorScheme(.dark)
        .onAppear { model.start() }
    }

    private func text(_ value: String, _ size: CGFloat) -> some View {
        SwiftUI.Text(value)
            .font(.system(size: size, design: .monospaced))
            .fixedSize(horizontal: false, vertical: true)
    }

    private func surface(_ index: Int) -> some View {
        ReplayPlayerSurface(player: model.players[index]) { model.attach(index, $0) }
    }

    private func controls(_ index: Int) -> some View {
        HStack(spacing: 8) {
            SwiftUI.Text(AbemaReplayModel.names[index])
            Slider(value: $model.gains[index], in: 0...1)
            Button("-30") { model.seek(index, by: -30) }
            Button("+30") { model.seek(index, by: 30) }
            Button("play/pause") { model.togglePlay(index) }
        }
        .font(.caption2)
        .frame(height: 24)
    }
}
#endif
