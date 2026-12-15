import Foundation
import TachiaiCore

/// What a prepared live channel plays (#1733): its DASH manifest, whose
/// address carries a signed token, and the keys of its one licence. They stay
/// in memory: nothing of them is printed, logged, saved or sent anywhere.
struct AbemaChannelSource: Sendable, Redacted {
    let manifest: String
    /// The manifest's key IDs, lowercase UUIDs, which the licence covers.
    let keyIds: [String]
    /// The 16-byte key of each key ID.
    let keys: [String: Data]
}

/// Prepares a live channel for AVPlayer as a guest, in a page of its own that
/// ends once the key is in: the channel steps of Android's
/// `AbemaBootstrapDriver` and the licence exchange of its cached session.
/// ABEMA's own unchanged selector, asked for DASH as on Android, chooses the
/// stream, and ABEMA's own licence helper answers the standard Clear Key
/// request for the manifest's key IDs with `ct=channel`. AVPlayer plays
/// neither DASH nor Clear Key, so under the user's decision of 2026-12-15
/// (#1733) the app's gateway decrypts the stream in memory while the feed
/// plays; the key goes nowhere else.
struct AbemaLiveChannels: Sendable {
    let helper: AbemaHelper
    let code: any AbemaCodeSource
    let pages: any AbemaPages
    /// Reads the chosen manifest.
    let connection: any AbemaConnecting
    let clock: AccountClock
    var log: @Sendable (String) -> Void = AbemaLog.write
    /// Told, as names, why the preparation refused what it read. Only a
    /// Debug build writes them.
    var notes: @Sendable (String) -> Void = AbemaPlayback.sourceNotes

    /// Every request goes on `path`.
    func source(_ channel: String, through path: RoutePath) async throws(FeedRefusal) -> AbemaChannelSource {
        let run = AbemaBootstrapRun(episodeId: nil, channelId: channel, slotIdentity: nil, modern: false, continuous: false)
        // The policy is the core's for a valid channel only.
        guard let policy = abemaBootstrapCsp(run: run).flatMap({ abemaInjectedScriptsCsp(policy: $0) }),
            let guest = abemaRequestUrl(request: .guest),
            abemaBootstrapRequestAllowed(url: guest, mainFrame: false, method: "POST", run: run)
        else {
            notes("NOT_CHANNEL")
            throw FeedRefusal(.preparationFailed)
        }
        let deadline = clock.monotonicMs() + abemaPreparationLimits().readinessMs
        do {
            let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            let page = try await pages.open(
                AbemaPageContents(
                    address: abemaBootstrapPageUrl(), policy: policy,
                    scripts: helper.playbackScripts(try await code.code(through: path)),
                    start: helper.channelStart(nonce: nonce, channel: channel), name: "__tachiaiNative_\(nonce)"),
                through: path)
            let preparation = AbemaChannelPreparation(
                page: AbemaPageReader(page: page, clock: clock, deadline: deadline), run: run, channel: channel,
                connection: connection, path: path, log: log, notes: notes)
            let ended: Result<AbemaChannelSource, any Error>
            do {
                ended = .success(
                    try await withTaskCancellationHandler {
                        try await preparation.source()
                    } onCancel: {
                        Task { await page.close() }
                    })
            } catch { ended = .failure(await preparation.refusal(error)) }
            await page.close()
            return try ended.get()
        } catch {
            if Task.isCancelled { throw FeedRefusal(.stopped) }
            if let refused = error as? FeedRefusal { throw refused }
            var refused = FeedRefusal(.preparationFailed)
            refused.category = .abemaPage(error)
            throw refused
        }
    }
}

private struct AbemaChannelPreparation: Sendable {
    private struct Locale: Decodable {
        let language: String
        let timeZone: String
    }

    private struct Source: Decodable {
        let uri: String
    }

    /// The licence exchange did not give the key; the page may say why.
    struct LicenceFailed: Error {}

    let page: AbemaPageReader
    let run: AbemaBootstrapRun
    let channel: String
    let connection: any AbemaConnecting
    let path: RoutePath
    let log: @Sendable (String) -> Void
    let notes: @Sendable (String) -> Void

    /// Notes why, and refuses with `reason`.
    private func refused(_ event: String, _ reason: FeedFailureReason, name: String? = nil, httpStatus: Int32? = nil) -> FeedRefusal {
        notes(event + (name.map { " \($0)" } ?? ""))
        return FeedRefusal(reason, httpStatus: httpStatus)
    }

    func source() async throws -> AbemaChannelSource {
        while try await page.call(.next) != "token" {
            // Nil until the guest is ready, and once the page has stopped.
            if let status = try await page.call(.status), abemaHelperState(status: status) != .waitingSession {
                throw AbemaPageReader.Stopped()
            }
            try await page.wait(Int64(abemaPreparationLimits().helperPollMs))
        }
        guard let locale: Locale = try await page.answer(.locale) else { throw AbemaPageReader.Stopped() }
        let token = try revealAbemaBootstrapMediaToken(
            bodyText: try await text(
                abemaRequestUrl(request: .mediaToken(language: locale.language, timeZone: locale.timeZone)), .mediaToken
            ) { .token(url: $0, maximum: $1) })
        guard try await page.call(.mediaToken(token, version: abemaAppVersion())) == "ACCEPTED" else { throw AbemaPageReader.Stopped() }

        // ABEMA's selector chooses among the channel's playlists, as on Android.
        let list = try await text(abemaRequestUrl(request: .channels), .channels) { .channels(url: $0, maximum: $1) }
        let chosen = try abemaBootstrapChannel(bodyText: list, channelId: channel, configured: true, open: true)
        guard let raw = try await page.call(.channelSource(chosen)),
            let source = try? JSONDecoder().decode(Source.self, from: Data(raw.utf8)),
            abemaBootstrapChannelSource(url: source.uri, channelId: channel, mediaToken: token, modern: false, deviceTypeId: nil)
        else {
            notes("SOURCE_REFUSED")
            throw AbemaPageReader.Unusable()
        }
        guard let license = abemaLicenseUrl(content: .channel(channelId: channel), mediaToken: token),
            abemaBootstrapRequestAllowed(url: license, mainFrame: false, method: "POST", run: run),
            let configured = try await page.call(.license(license)),
            (try? JSONDecoder().decode(Source.self, from: Data(configured.utf8)))?.uri == license,
            try await page.call(.ready) == "READY"
        else {
            notes("LICENSE_NOT_READY")
            throw AbemaPageReader.Unusable()
        }

        let keyIds = try await keyIds(source.uri)
        return AbemaChannelSource(manifest: source.uri, keyIds: keyIds, keys: try await keys(keyIds))
    }

    /// The key IDs of the chosen manifest, once it is one the gateway can
    /// serve, as Android reads its first manifest.
    private func keyIds(_ manifest: String) async throws -> [String] {
        let limits = abemaRequestLimits()
        let answer: AbemaPublicAnswer
        do {
            answer = try await connection.get(
                AbemaPublicRequest(
                    url: manifest, accept: "application/dash+xml", timeoutMs: Int64(limits.requestMs),
                    budgetMs: Int64(limits.requestMs), answerBytes: Int(dashManifestLimits().bytes)), through: path)
        } catch { throw refused("MANIFEST_UNANSWERED", providerMediaFailureReason(event: .requestFailed, httpStatus: nil)) }
        guard answer.status == 200 else {
            let event = abemaSetupRequestEvent(request: .answered(httpStatus: answer.status)) ?? .requestFailed
            throw refused(
                "MANIFEST_HTTP", providerMediaFailureReason(event: event, httpStatus: answer.status), name: "\(answer.status)",
                httpStatus: answer.status)
        }
        guard let body = answer.body else {
            throw refused("MANIFEST_TOO_LARGE", providerMediaFailureReason(event: .limitReached, httpStatus: nil))
        }
        guard let document = String(data: body, encoding: .utf8) else { throw refused("NOT_UTF8", .unsupportedMedia) }
        let initialization = abemaRequestInitialization(document: document)
        guard initialization.reason == .accepted else {
            // Only an unprotected start is worded otherwise, as on Android.
            let notAiring = abemaChannelNotAiring(document: document)
            throw refused("INIT_REFUSED", notAiring ? .channelNotAiring : .unsupportedMedia, name: "\(initialization.reason)")
        }
        let planned = dashHlsPlan(
            input: DashHlsInput(
                document: document, manifestUrl: manifest, fetchedAtMs: page.clock.wallMs(), admission: .abema,
                state: DashHlsState(tracks: []), cached: []))
        if case .refused(let refusal, let rule) = planned { throw refused("PLAN_REFUSED", .unsupportedMedia, name: "\(refusal) \(rule)") }
        return initialization.kids
    }

    /// The standard Clear Key request for the key IDs, which ABEMA's helper
    /// answers in the page, as Android's player asks it.
    private func keys(_ keyIds: [String]) async throws -> [String: Data] {
        guard let challenge = clearKeyChallenge(kidUuids: keyIds) else { throw refused("NO_CHALLENGE", .unsupportedMedia) }
        let begun = try await page.call(.begin(challenge))
        guard begun == "WORKING" else {
            notes("LICENSE_NOT_BEGUN \(abemaHelperState(status: begun))")
            throw LicenceFailed()
        }
        while true {
            let status = try await page.call(.status)
            if status == "RESPONSE" { break }
            guard status == "WORKING" else {
                notes("LICENSE_ENDED \(abemaHelperState(status: status))")
                throw LicenceFailed()
            }
            try await page.wait(Int64(abemaPreparationLimits().helperPollMs))
        }
        guard let taken = try await page.call(.take) else {
            notes("LICENSE_NOT_TAKEN")
            throw LicenceFailed()
        }
        guard let licence = revealClearKeyLicense(answer: taken, request: challenge) else {
            notes("LICENSE_UNREAD")
            throw LicenceFailed()
        }
        var keys: [String: Data] = [:]
        for keyId in keyIds {
            do {
                keys[keyId] = try clearKeyLicenseKey(licence: licence, kidUuid: keyId)
            } catch {
                notes("KEY_REFUSED \((error as? ClearKeyKeyError).map { "\($0)" } ?? "other")")
                throw LicenceFailed()
            }
        }
        return keys
    }

    private func text(
        _ url: String?, _ operation: AbemaRequestOperation, _ step: (String, Int) -> AbemaPageStep
    ) async throws -> String {
        // WKWebView does not show the app a page's requests, so each is asked
        // about before the page is told to send it.
        guard let url, abemaBootstrapRequestAllowed(url: url, mainFrame: false, method: "GET", run: run) else {
            throw AbemaPageReader.Unusable()
        }
        let maximum = Int(abemaResponseBytes(operation: operation) ?? 0)
        guard let answer = try await page.text(step(url, maximum), maximum: maximum) else { throw AbemaPageReader.Unusable() }
        return answer.text
    }

    /// Why the preparation ended: what was decided already, or what the core
    /// reads in the page's report.
    func refusal(_ error: any Error) async -> FeedRefusal {
        if let refused = error as? FeedRefusal { return refused }
        return await page.refusal(error, kind: "LIVE", fallback: error is LicenceFailed ? .licenseFailed : .preparationFailed, log: log)
    }
}
