#if DEBUG
import Foundation
import TachiaiCore

/// For the iPhone's Debug builds (#1733): what ABEMA offers this phone for a
/// live channel, without playing it. A guest page runs Android's channel
/// steps with ABEMA's own unchanged code: its legacy selector, asked for DASH
/// as Android asks, and its ClearKey license helper. The device's log gets
/// bare names and counts only: the kind of stream chosen, the manifest's type,
/// container, encryption and segment addressing, and whether a key came back.
/// No address, identity, key or token is written; the key is dropped once
/// checked. A Release build has none of this
/// (`scripts/tests/ios-release-isolation.test.py`).
struct AbemaChannelProbe: Sendable {
    private struct Stop: Error {
        let stage: String
    }

    private struct Locale: Decodable {
        let language: String
        let timeZone: String
    }

    private struct Source: Decodable {
        let uri: String
    }

    private struct Metadata: Decodable {
        let phase: String
        let http: Int32
        let failure: String
    }

    let helper: AbemaHelper
    let code: any AbemaCodeSource
    let pages: any AbemaPages
    let clock: AccountClock
    /// Reads the chosen manifest.
    let connection: any AbemaConnecting
    var log: @Sendable (String) -> Void = AbemaLog.write

    /// Nil without a connection.
    init?(_ episodes: AbemaEpisodes) {
        guard let connection = episodes.connection else { return nil }
        helper = episodes.helper
        code = episodes.code
        pages = episodes.pages
        clock = episodes.clock
        self.connection = connection
        log = episodes.log
    }

    /// Every request goes on `path`.
    func run(_ channel: String, through path: RoutePath) async {
        note("START")
        let run = AbemaBootstrapRun(episodeId: nil, channelId: channel, slotIdentity: nil, modern: false, continuous: false)
        guard channel.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil,
            let policy = abemaBootstrapCsp(run: run).flatMap({ abemaInjectedScriptsCsp(policy: $0) }),
            let guest = abemaRequestUrl(request: .guest),
            abemaBootstrapRequestAllowed(url: guest, mainFrame: false, method: "POST", run: run)
        else { return note("STOPPED", "POLICY") }
        let deadline = clock.monotonicMs() + abemaPreparationLimits().readinessMs
        let page: any AbemaPage
        do {
            let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            // Android's start for a configured guest channel.
            page = try await pages.open(
                AbemaPageContents(
                    address: abemaBootstrapPageUrl(), policy: policy,
                    scripts: helper.playbackScripts(try await code.code(through: path)),
                    start: "window.__tachiaiStartNativeBootstrap('\(nonce)', false, undefined, '\(channel)', undefined, "
                        + "undefined, false, false, false, false, false);",
                    name: "__tachiaiNative_\(nonce)"), through: path)
        } catch { return note("STOPPED", "PAGE") }
        let reader = AbemaPageReader(page: page, clock: clock, deadline: deadline)
        do {
            try await steps(reader, channel, run, path)
        } catch let stop as Stop {
            note("STOPPED", stop.stage)
        } catch {
            note("STOPPED", error is AbemaPageReader.Late ? "LATE" : "PAGE_STEP")
            if let metadata: Metadata = try? await reader.answer(.metadata) {
                note("PAGE_PHASE", Self.name(metadata.phase))
                note("PAGE_FAILURE", Self.name(metadata.failure))
                note("PAGE_HTTP", String(metadata.http))
            }
        }
        await page.close()
        note("END")
    }

    private func steps(_ page: AbemaPageReader, _ channel: String, _ run: AbemaBootstrapRun, _ path: RoutePath) async throws {
        while try await page.call(.next) != "token" {
            if let status = try await page.call(.status), abemaHelperState(status: status) != .waitingSession {
                throw Stop(stage: "GUEST")
            }
            try await page.wait(Int64(abemaPreparationLimits().helperPollMs))
        }
        note("GUEST_OK")
        note("PAGE_ENVIRONMENT", await page.page.environment().map { $0.split(separator: ",").map { Self.name(String($0)) }.joined(separator: ",") } ?? "UNKNOWN")
        guard let locale: Locale = try await page.answer(.locale) else { throw Stop(stage: "LOCALE") }
        let token = try revealAbemaBootstrapMediaToken(
            bodyText: try await text(
                page, run, abemaRequestUrl(request: .mediaToken(language: locale.language, timeZone: locale.timeZone)),
                .mediaToken
            ) { .token(url: $0, maximum: $1) })
        guard try await page.call(.mediaToken(token, version: abemaAppVersion())) == "ACCEPTED" else {
            throw Stop(stage: "MEDIA_TOKEN")
        }
        note("MEDIA_TOKEN_OK")

        let list = try await text(page, run, abemaRequestUrl(request: .channels), .channels) {
            .channels(url: $0, maximum: $1)
        }
        let chosen: String
        do {
            chosen = try abemaBootstrapChannel(bodyText: list, channelId: channel, configured: true, open: true)
        } catch { throw Stop(stage: "CHANNEL_\(Self.name(String(describing: error)))") }
        let offered = Self.playlists(chosen)
        note("OFFERED", offered.map(\.name).sorted().joined(separator: ","))
        note("CHANNEL_DRM", Self.drm(chosen))

        guard let raw = try await page.call(.channelSource(chosen)),
            let source = try? JSONDecoder().decode(Source.self, from: Data(raw.utf8))
        else { throw Stop(stage: "SELECTOR") }
        let base = source.uri.split(separator: "?", maxSplits: 1).first.map(String.init) ?? ""
        let picked = Self.matches(source.uri, offered)
        note("SELECTED", picked.isEmpty ? "UNLISTED" : picked.joined(separator: ","))
        // Which offered playlists share the chosen one's file, whatever their query.
        let sameFile = offered.filter { $0.address.split(separator: "?", maxSplits: 1).first.map(String.init) == base }
        note("SELECTED_SAME_FILE", sameFile.isEmpty ? "NONE" : sameFile.map(\.name).sorted().joined(separator: ","))
        let dashFile = offered.first { $0.name == "dash" }?.address.split(separator: "?", maxSplits: 1).first.map(String.init)
        note("SELECTED_IS_PLAIN_DASH_FILE", dashFile == base ? "YES" : "NO")
        let enc = URLComponents(string: source.uri)?.queryItems?.first { $0.name == "enc" }?.value
        note("SELECTED_ENC", enc == nil ? "NONE" : enc == "clear" ? "CLEAR" : "OTHER")
        note("SELECTED_FORMAT", base.hasSuffix(".mpd") ? "MPD" : base.hasSuffix(".m3u8") ? "M3U8" : "OTHER")
        note("SELECTED_DT", Self.deviceClass(source.uri))
        let admitted = abemaBootstrapChannelSource(
            url: source.uri, channelId: channel, mediaToken: token, modern: false, deviceTypeId: nil)
        note("SOURCE", admitted ? "ADMITTED" : "REFUSED")
        guard admitted, base.hasSuffix(".mpd") else { throw Stop(stage: "NOT_DASH") }

        guard let license = abemaLicenseUrl(content: .channel(channelId: channel), mediaToken: token),
            abemaBootstrapRequestAllowed(url: license, mainFrame: false, method: "POST", run: run),
            let configured = try await page.call(.license(license)),
            (try? JSONDecoder().decode(Source.self, from: Data(configured.utf8)))?.uri == license,
            try await page.call(.ready) == "READY"
        else { throw Stop(stage: "LICENSE_CONFIG") }

        let limits = abemaRequestLimits()
        let answer: AbemaPublicAnswer
        do {
            answer = try await connection.get(
                AbemaPublicRequest(
                    url: source.uri, accept: "application/dash+xml", timeoutMs: Int64(limits.requestMs),
                    budgetMs: Int64(limits.requestMs), answerBytes: Int(dashManifestLimits().bytes)), through: path)
        } catch { throw Stop(stage: "MPD_UNANSWERED") }
        note("MPD_HTTP", String(answer.status))
        guard answer.status == 200, let body = answer.body else { throw Stop(stage: "MPD") }
        let manifest = AbemaManifestNames(body)
        for line in manifest.lines { note(line.0, line.1) }
        guard !manifest.kids.isEmpty else { throw Stop(stage: "NO_KID") }

        // The standard ClearKey request a CDM makes from the manifest's key
        // IDs; ABEMA's own helper answers it, as on Android.
        let challenge = Data(
            #"{"kids":[\#(manifest.kids.map { "\"\($0)\"" }.joined(separator: ",")),"type":"temporary"}"#.utf8)
            .base64EncodedString()
        let request = clearKeyRequest(body: challenge, expectedKids: manifest.uuids)
        note("KEY_REQUEST", "\(request.shape),\(request.sessionType),\(request.kidMatch),kids=\(request.kidCount)")
        let began = clock.monotonicMs()
        guard try await page.call(.begin(challenge)) == "WORKING" else { throw Stop(stage: "KEY_BEGIN") }
        while true {
            let status = try await page.call(.status)
            if status == "RESPONSE" { break }
            guard status == "WORKING" else {
                note("KEY_FAILED", Self.name(status ?? "NONE"))
                note("KEY_MS", String(clock.monotonicMs() - began))
                // The page's own account of the license step: its phase, the
                // license answer's HTTP status and its failure category.
                if let metadata: Metadata = try? await page.answer(.metadata) {
                    note("KEY_PAGE_PHASE", Self.name(metadata.phase))
                    note("KEY_PAGE_HTTP", String(metadata.http))
                    note("KEY_PAGE_FAILURE", Self.name(metadata.failure))
                } else {
                    note("KEY_PAGE_METADATA", "NONE")
                }
                return
            }
            try await page.wait(100)
        }
        note("KEY_MS", String(clock.monotonicMs() - began))
        guard let taken = try await page.call(.take) else { return note("KEY_FAILED", "TAKE") }
        // Checked, then dropped: nothing of it is kept or written.
        let keys = revealClearKeyLicense(answer: taken, request: challenge)
        note(keys == nil ? "KEY_FAILED" : "KEY_OK", "kids=\(manifest.kids.count)")
        if keys == nil { note("KEY_ANSWER", Self.answerShape(taken)) }
    }

    /// The shape of a normalized answer the core refused, as names: its
    /// fields and how many keys it has.
    private static func answerShape(_ taken: String) -> String {
        guard let data = Data(base64Encoded: taken),
            let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return "NOT_JSON_OBJECT" }
        let keys = (value["keys"] as? [Any])?.count ?? -1
        return "fields=" + value.keys.sorted().map { name($0) }.joined(separator: "+") + ",keys=\(keys)"
    }

    private func text(
        _ page: AbemaPageReader, _ run: AbemaBootstrapRun, _ url: String?, _ operation: AbemaRequestOperation,
        _ step: (String, Int) -> AbemaPageStep
    ) async throws -> String {
        guard let url, abemaBootstrapRequestAllowed(url: url, mainFrame: false, method: "GET", run: run) else {
            throw Stop(stage: "REQUEST_\(Self.name(String(describing: operation)))")
        }
        let maximum = Int(abemaResponseBytes(operation: operation) ?? 0)
        guard let answer = try await page.text(step(url, maximum), maximum: maximum) else { throw Stop(stage: "ANSWER") }
        return answer.text
    }

    /// The offered playlists the selector's choice is: the same address with
    /// the playlist's own query kept, beside the parameters the selector sets.
    private static func matches(_ uri: String, _ offered: [(name: String, address: String)]) -> [String] {
        let set: Set<String> = ["t", "enc", "dt", "ccf", "dtid", "ut", "sw"]
        guard let chosen = URLComponents(string: uri) else { return [] }
        let chosenItems = Set((chosen.queryItems ?? []).filter { !set.contains($0.name) }.map { "\($0.name)=\($0.value ?? "")" })
        return offered.compactMap { name, address in
            guard let own = URLComponents(string: address), own.scheme == chosen.scheme, own.host == chosen.host,
                own.path == chosen.path
            else { return nil }
            let ownItems = Set((own.queryItems ?? []).filter { !set.contains($0.name) }.map { "\($0.name)=\($0.value ?? "")" })
            return ownItems == chosenItems ? name : nil
        }.sorted()
    }

    /// The channel's offered playlists, by the names of their fields.
    private static func playlists(_ channel: String) -> [(name: String, address: String)] {
        guard let value = try? JSONSerialization.jsonObject(with: Data(channel.utf8)) as? [String: Any],
            let playback = value["playback"] as? [String: Any]
        else { return [] }
        func walk(_ object: [String: Any], _ prefix: String) -> [(name: String, address: String)] {
            object.flatMap { key, value -> [(name: String, address: String)] in
                let label = prefix + Self.name(key)
                if let text = value as? String, text.hasPrefix("https://") { return [(label, text)] }
                if let nested = value as? [String: Any], prefix.isEmpty { return walk(nested, label + ".") }
                return []
            }
        }
        return walk(playback, "")
    }

    private static func drm(_ channel: String) -> String {
        let value = try? JSONSerialization.jsonObject(with: Data(channel.utf8)) as? [String: Any]
        guard let drm = (value?["status"] as? [String: Any])?["drm"] as? Bool else { return "ABSENT" }
        return drm ? "TRUE" : "FALSE"
    }

    /// Whether the selector named a desktop browser, as on Android.
    private static func deviceClass(_ uri: String) -> String {
        let dt = URLComponents(string: uri)?.queryItems?.first { $0.name == "dt" }?.value
        return switch dt {
        case nil: "NONE"
        case "pc_chrome", "pc_unknown": "PC"
        default: "OTHER"
        }
    }

    /// A name as it may be written: letters, digits, `_` and `.`, at most 40.
    static func name(_ text: String) -> String {
        let kept = String(text.prefix(40).map { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == ".") ? $0 : "_" })
        return kept.isEmpty ? "_" : kept
    }

    private func note(_ event: String, _ name: String? = nil) {
        log(diagnosticEventLine(tag: .abemaPlayback, event: "CHANNEL_PROBE", fields: []) + " \(event)" + (name.map { " \($0)" } ?? ""))
    }
}

/// The names of a DASH manifest's structure, and its key IDs, which stay in
/// memory for the license request. It reads the elements' start tags only:
/// enough to name what the manifest uses.
private struct AbemaManifestNames {
    private(set) var lines: [(String, String)] = []
    private(set) var kids: [String] = []
    /// The same key IDs as the manifest writes them.
    private(set) var uuids: [String] = []
    private var type = "ABSENT"
    private var periods = 0
    private var kind: String?
    private var representations: [String: Int] = [:]
    private var containers: Set<String> = []
    private var schemes: Set<String> = []
    private var systems: Set<String> = []
    private var addressing: Set<String> = []

    private static let tag = try! NSRegularExpression(pattern: #"<(/?)(?:[A-Za-z0-9_]+:)?([A-Za-z]+)\b([^>]*)>"#)
    private static let attribute = try! NSRegularExpression(pattern: #"([A-Za-z0-9_:]+)\s*=\s*"([^"]*)""#)

    init(_ body: Data) {
        let text = String(decoding: body, as: UTF8.self)
        let whole = NSRange(text.startIndex..., in: text)
        var count = 0
        for match in Self.tag.matches(in: text, range: whole) {
            count += 1
            guard let closing = Range(match.range(at: 1), in: text), let name = Range(match.range(at: 2), in: text),
                let rest = Range(match.range(at: 3), in: text)
            else { continue }
            if !text[closing].isEmpty {
                if text[name] == "AdaptationSet" { kind = nil }
                continue
            }
            var attributes: [String: String] = [:]
            let inner = String(text[rest])
            for pair in Self.attribute.matches(in: inner, range: NSRange(inner.startIndex..., in: inner)) {
                if let key = Range(pair.range(at: 1), in: inner), let value = Range(pair.range(at: 2), in: inner) {
                    attributes[String(inner[key])] = String(inner[value])
                }
            }
            start(String(text[name]), attributes)
        }
        lines = [
            ("MPD_TAGS", String(count)),
            ("MPD_TYPE", type),
            ("PERIODS", String(periods)),
            ("VIDEO_REPRESENTATIONS", String(representations["video", default: 0])),
            ("AUDIO_REPRESENTATIONS", String(representations["audio", default: 0])),
            ("OTHER_REPRESENTATIONS", String(representations["other", default: 0])),
            ("CONTAINERS", Self.joined(containers)),
            ("SCHEMES", Self.joined(schemes)),
            ("SYSTEMS", Self.joined(systems)),
            ("ADDRESSING", Self.joined(addressing)),
            ("KIDS", String(kids.count)),
        ]
    }

    private static func joined(_ names: Set<String>) -> String { names.isEmpty ? "NONE" : names.sorted().joined(separator: ",") }

    private mutating func start(_ element: String, _ attributes: [String: String]) {
        switch element {
        case "MPD": type = attributes["type"].map(AbemaChannelProbe.name) ?? "ABSENT"
        case "Period": periods += 1
        case "AdaptationSet":
            kind = Self.kind(attributes["contentType"] ?? attributes["mimeType"])
            container(attributes["mimeType"])
        case "Representation":
            let own = attributes["mimeType"].flatMap { Self.kind($0) }
            representations[own ?? kind ?? "other", default: 0] += 1
            container(attributes["mimeType"])
        case "ContentProtection":
            let scheme = (attributes["schemeIdUri"] ?? "").lowercased()
            if scheme == "urn:mpeg:dash:mp4protection:2011" {
                schemes.insert(attributes["value"].map(AbemaChannelProbe.name) ?? "ABSENT")
            } else {
                systems.insert(Self.system(scheme))
            }
            if let uuid = attributes["cenc:default_KID"], let kid = Self.kid(uuid), !kids.contains(kid) {
                kids.append(kid)
                uuids.append(uuid)
            }
        case "SegmentTemplate":
            let media = attributes["media"] ?? ""
            addressing.insert(media.contains("$Number") ? "TEMPLATE_NUMBER" : media.contains("$Time") ? "TEMPLATE_TIME" : "TEMPLATE")
        case "SegmentTimeline": addressing.insert("TIMELINE")
        case "SegmentBase": addressing.insert("BASE")
        case "SegmentList": addressing.insert("LIST")
        default: break
        }
    }

    private mutating func container(_ mime: String?) {
        guard let mime = mime?.lowercased() else { return }
        containers.insert(mime.hasSuffix("/mp4") ? "FMP4" : mime.hasSuffix("/mp2t") ? "TS" : mime.hasPrefix("text/") ? "TEXT" : "OTHER")
    }

    private static func kind(_ value: String?) -> String? {
        guard let value = value?.lowercased() else { return nil }
        return value.hasPrefix("video") ? "video" : value.hasPrefix("audio") ? "audio" : "other"
    }

    private static func system(_ scheme: String) -> String {
        switch scheme {
        case "urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b", "urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e": "CLEARKEY"
        case "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed": "WIDEVINE"
        case "urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95": "PLAYREADY"
        case "urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2": "FAIRPLAY"
        default: "OTHER"
        }
    }

    /// A key ID as ClearKey names it: unpadded base64url of its 16 bytes.
    static func kid(_ uuid: String) -> String? {
        let hex = uuid.replacingOccurrences(of: "-", with: "")
        guard hex.count == 32, hex.allSatisfy(\.isHexDigit) else { return nil }
        var bytes = Data()
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
            bytes.append(byte)
            index = next
        }
        return bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
#endif
