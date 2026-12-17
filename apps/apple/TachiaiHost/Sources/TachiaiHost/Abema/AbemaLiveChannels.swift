import Foundation
import TachiaiCore

/// What a prepared live channel or broadcast slot plays (#1733, #1747): its
/// DASH manifest, whose address carries a signed token, and the keys of its
/// one licence. They stay in memory: nothing of them is printed, logged,
/// saved or sent anywhere.
struct AbemaChannelSource: Sendable, Redacted {
    let manifest: String
    /// The manifest's key IDs, lowercase UUIDs, which the licence covers.
    let keyIds: [String]
    /// The 16-byte key of each key ID.
    let keys: [String: Data]
    /// A slot's catch-up, a whole broadcast played as a replay; nil for a
    /// live channel, an airing slot's included.
    var catchUp: AbemaCatchUp? = nil
    /// The manifest as it was read, and when on the wall clock, which the
    /// gateway plans first instead of reading it again (#1749).
    var first: (document: String, fetchedAtMs: Int64)? = nil
    /// The account it was prepared with; nil for a guest (#1777).
    var account: AbemaFeedGrant? = nil
}

/// A broadcast's catch-up (#1747): until when it is free, and where its seek
/// previews are, if it names them.
struct AbemaCatchUp: Sendable, Equatable {
    let expiresAtMs: Int64
    let timeline: String?
    /// Its manifest is a whole presentation, played as a replay; else it
    /// plays as live.
    let ended: Bool
}

/// Prepares a live channel for AVPlayer as a guest, or with the instance's
/// saved account (#1777), in a page of its own that ends once the key is in:
/// the channel steps of Android's `AbemaBootstrapDriver` and the licence
/// exchange of its cached session.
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
    /// Told how long each step took, and how each of its own requests got
    /// its connection (#1749). Only a Debug build writes them.
    var steps: @Sendable (AbemaStartStep, Int64) -> Void = AbemaPlayback.stepNotes
    var requests: @Sendable (AbemaStartStep, AbemaRequestTiming) -> Void = AbemaPlayback.requestNotes

    /// Every request goes on `path`. `account`, when given, is asked for
    /// while the page starts: the feed's saved account, or nil for a guest.
    func source(
        _ channel: String, account acquire: (@Sendable () async throws(FeedRefusal) -> AbemaFeedGrant?)? = nil,
        through path: RoutePath
    ) async throws(FeedRefusal) -> AbemaChannelSource {
        let run = AbemaBootstrapRun(episodeId: nil, channelId: channel, slotIdentity: nil, modern: false, continuous: false)
        let account = acquire.map(AbemaPageAccount.init)
        defer { account?.cancel() }
        return try await prepare(run, channel: channel, slot: nil, account: account, through: path) {
            helper.channelStart(nonce: $0, channel: channel, deferred: account != nil)
        }
    }

    /// A guest's broadcast slot, `channel/slot` (#1747), by the slot steps of
    /// Android's driver: ABEMA's region checks and the slot's answer, which
    /// the core reads. A slot still on air plays its live channel; a finished
    /// one its catch-up, whose licence names the slot. A guest has neither
    /// Premium nor Chase. Every request goes on `path`.
    func source(slot identity: String, through path: RoutePath) async throws(FeedRefusal) -> AbemaChannelSource {
        let parts = identity.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2 else {
            notes("NOT_SLOT")
            throw FeedRefusal(.preparationFailed)
        }
        // Continuous, as Android's picker plays a slot: on air, its channel.
        let run = AbemaBootstrapRun(episodeId: nil, channelId: nil, slotIdentity: identity, modern: false, continuous: true)
        return try await prepare(run, channel: parts[0], slot: parts[1], account: nil, through: path) {
            helper.slotStart(nonce: $0, slot: identity)
        }
    }

    private func prepare(
        _ run: AbemaBootstrapRun, channel: String, slot: String?, account: AbemaPageAccount?, through path: RoutePath,
        start: (String) -> String
    ) async throws(FeedRefusal) -> AbemaChannelSource {
        // The policy is the core's for a valid channel or slot only.
        guard let policy = abemaBootstrapCsp(run: run).flatMap({ abemaInjectedScriptsCsp(policy: $0) }),
            let guest = abemaRequestUrl(request: .guest),
            abemaBootstrapRequestAllowed(url: guest, mainFrame: false, method: "POST", run: run)
        else {
            notes(slot == nil ? "NOT_CHANNEL" : "NOT_SLOT")
            throw FeedRefusal(.preparationFailed)
        }
        let deadline = clock.monotonicMs() + abemaPreparationLimits().readinessMs
        do {
            let nonce = (0..<16).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            var at = clock.monotonicMs()
            let code = try await self.code.code(through: path)
            at = noted(.bundles, since: at)
            let page = try await pages.open(
                AbemaPageContents(
                    address: abemaBootstrapPageUrl(), policy: policy, scripts: helper.playbackScripts(code),
                    start: start(nonce), name: "__tachiaiNative_\(nonce)"),
                through: path)
            noted(.page, since: at)
            let preparation = AbemaChannelPreparation(
                page: AbemaPageReader(page: page, clock: clock, deadline: deadline), run: run, channel: channel, slot: slot,
                account: account, connection: connection, path: path, log: log, notes: notes, steps: steps, requests: requests)
            let ended: Result<AbemaChannelSource, any Error>
            do {
                ended = .success(
                    try await withTaskCancellationHandler {
                        try await preparation.source()
                    } onCancel: {
                        Task { await page.close() }
                    })
            } catch { ended = .failure(await preparation.refusal(error)) }
            at = clock.monotonicMs()
            await page.close()
            noted(.close, since: at)
            return try ended.get()
        } catch {
            if Task.isCancelled { throw FeedRefusal(.stopped) }
            if let refused = error as? FeedRefusal { throw refused }
            var refused = FeedRefusal(.preparationFailed)
            refused.category = .abemaPage(error)
            throw refused
        }
    }

    /// Notes how long `step` took since `began`, and gives the time now.
    @discardableResult
    private func noted(_ step: AbemaStartStep, since began: Int64) -> Int64 {
        let now = clock.monotonicMs()
        steps(step, now - began)
        return now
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

    /// The slot has not begun; it begins at `startAt`, in epoch seconds.
    struct NotStarted: Error {
        let startAt: Int64
    }

    let page: AbemaPageReader
    let run: AbemaBootstrapRun
    let channel: String
    /// The broadcast slot of `channel` it prepares, if it is one.
    let slot: String?
    /// The feed's account, which the page waits for.
    let account: AbemaPageAccount?
    let connection: any AbemaConnecting
    let path: RoutePath
    let log: @Sendable (String) -> Void
    let notes: @Sendable (String) -> Void
    let steps: @Sendable (AbemaStartStep, Int64) -> Void
    let requests: @Sendable (AbemaStartStep, AbemaRequestTiming) -> Void

    /// Notes why, and refuses with `reason`.
    private func refused(_ event: String, _ reason: FeedFailureReason, name: String? = nil, httpStatus: Int32? = nil) -> FeedRefusal {
        notes(event + (name.map { " \($0)" } ?? ""))
        return FeedRefusal(reason, httpStatus: httpStatus)
    }

    func source() async throws -> AbemaChannelSource {
        let at = page.clock.monotonicMs()
        let grant = try await account?.deliver(to: page)
        while try await page.call(.next) != "token" {
            // Nil until the guest is ready, and once the page has stopped.
            if let status = try await page.call(.status), abemaHelperState(status: status) != .waitingSession {
                throw AbemaPageReader.Stopped()
            }
            try await page.wait(Int64(abemaPreparationLimits().helperPollMs))
        }
        let asked = noted(.guest, since: at)
        guard let locale: Locale = try await page.answer(.locale) else { throw AbemaPageReader.Stopped() }
        let token = try revealAbemaBootstrapMediaToken(
            bodyText: try await text(
                abemaRequestUrl(request: .mediaToken(language: locale.language, timeZone: locale.timeZone)), .mediaToken
            ) { .token(url: $0, maximum: $1) })
        guard try await page.call(.mediaToken(token, version: abemaAppVersion())) == "ACCEPTED" else { throw AbemaPageReader.Stopped() }
        noted(.mediaToken, since: asked)
        if let slot { return try await slotSource(slot, token: token) }
        var source = try await channelSource(token: token)
        source.account = grant
        return source
    }

    /// A live channel, or an airing slot's.
    private func channelSource(token: String) async throws -> AbemaChannelSource {
        // ABEMA's selector chooses among the channel's playlists, as on Android.
        var at = page.clock.monotonicMs()
        let list = try await text(abemaRequestUrl(request: .channels), .channels) { .channels(url: $0, maximum: $1) }
        at = noted(.channels, since: at)
        let chosen = try abemaBootstrapChannel(bodyText: list, channelId: channel, configured: true, open: true)
        guard let raw = try await page.call(.channelSource(chosen)),
            let source = try? JSONDecoder().decode(Source.self, from: Data(raw.utf8)),
            abemaBootstrapChannelSource(url: source.uri, channelId: channel, mediaToken: token, modern: false, deviceTypeId: nil)
        else {
            notes("SOURCE_REFUSED")
            throw AbemaPageReader.Unusable()
        }
        try await license(.channel(channelId: channel), token: token)
        at = noted(.source, since: at)
        let read = try await keyIds(source.uri, channel: true)
        at = noted(.manifest, since: at)
        let keys = try await keys(read.keyIds)
        noted(.keys, since: at)
        return AbemaChannelSource(manifest: source.uri, keyIds: read.keyIds, keys: keys, first: read.first)
    }

    /// A broadcast slot, after ABEMA's region checks, as the core reads its
    /// answer for a guest (#1747).
    private func slotSource(_ slot: String, token: String) async throws -> AbemaChannelSource {
        try await region()
        var at = page.clock.monotonicMs()
        let answer = try await text(abemaRequestUrl(request: .slot(slotId: slot)), .slot) { .slot(url: $0, maximum: $1) }
        at = noted(.slot, since: at)
        let plan = try abemaBootstrapSlot(
            bodyText: answer, channelId: channel, slotId: slot, continuous: run.continuous, account: nil, nowMs: page.clock.wallMs())
        switch plan {
        case .notStarted(let startMs):
            throw NotStarted(startAt: startMs / 1000)
        case .linear:
            // A guest's page has no modern context.
            guard try await page.call(.linear) == "LEGACY" else { throw AbemaPageReader.Stopped() }
            return try await channelSource(token: token)
        case .catchUp(let playlists, let expiresAtMs, let timeline):
            guard
                let raw = try await page.call(
                    .slotSource(playlists: playlists, chase: false, expiresAtMs: expiresAtMs, timeline: timeline)),
                let source = try? JSONDecoder().decode(Source.self, from: Data(raw.utf8)),
                abemaBootstrapSlotSource(url: source.uri, slotId: slot, mediaToken: token)
            else {
                notes("SOURCE_REFUSED")
                throw AbemaPageReader.Unusable()
            }
            try await license(.slot(slotId: slot), token: token)
            at = noted(.source, since: at)
            let read = try await keyIds(source.uri, channel: false)
            at = noted(.manifest, since: at)
            let keys = try await keys(read.keyIds)
            noted(.keys, since: at)
            return AbemaChannelSource(
                manifest: source.uri, keyIds: read.keyIds, keys: keys,
                catchUp: AbemaCatchUp(expiresAtMs: expiresAtMs, timeline: timeline, ended: read.ended), first: read.first)
        case .chase:
            // Only an account's Chase authority plays it.
            notes("CHASE")
            throw AbemaPageReader.Unusable()
        }
    }

    /// The public region page, and its CDN check when it asks for one.
    private func region() async throws {
        let at = page.clock.monotonicMs()
        let body = try await text(abemaRequestUrl(request: .regionPage), .regionPage) { .region(url: $0, maximum: $1) }
        let checked = noted(.regionPage, since: at)
        let region = try abemaBootstrapRegion(pageText: body)
        guard region.status else { return }
        guard abemaBootstrapRequestAllowed(url: region.cdnUrl, mainFrame: false, method: "GET", run: run) else {
            throw AbemaPageReader.Unusable()
        }
        // Only its arrival counts: the page keeps none of it.
        let maximum = Int(abemaResponseBytes(operation: .regionCheck) ?? 0)
        guard try await page.text(.regionCheck(url: region.cdnUrl, maximum: maximum), maximum: 0) != nil else {
            throw AbemaPageReader.Unusable()
        }
        noted(.regionCheck, since: checked)
    }

    /// The licence's address, which ABEMA's helper is given, for `content`.
    private func license(_ content: AbemaLicenseContent, token: String) async throws {
        guard let license = abemaLicenseUrl(content: content, mediaToken: token),
            abemaBootstrapRequestAllowed(url: license, mainFrame: false, method: "POST", run: run),
            let configured = try await page.call(.license(license)),
            (try? JSONDecoder().decode(Source.self, from: Data(configured.utf8)))?.uri == license,
            try await page.call(.ready) == "READY"
        else {
            notes("LICENSE_NOT_READY")
            throw AbemaPageReader.Unusable()
        }
    }

    /// The key IDs of the chosen manifest, once it is one the gateway can
    /// serve, as Android reads its first manifest, whether it is a whole
    /// presentation, and the manifest as it was read. A channel's is live.
    private func keyIds(
        _ manifest: String, channel: Bool
    ) async throws -> (keyIds: [String], ended: Bool, first: (document: String, fetchedAtMs: Int64)) {
        let limits = abemaRequestLimits()
        let answer: AbemaPublicAnswer
        do {
            answer = try await connection.get(
                AbemaPublicRequest(
                    url: manifest, accept: "application/dash+xml", timeoutMs: Int64(limits.requestMs),
                    budgetMs: Int64(limits.requestMs), answerBytes: Int(dashManifestLimits().bytes)), through: path)
        } catch { throw refused("MANIFEST_UNANSWERED", providerMediaFailureReason(event: .requestFailed, httpStatus: nil)) }
        let fetchedAtMs = page.clock.wallMs()
        if let timing = answer.timing { requests(.manifest, timing) }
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
            // Only a channel's unprotected start is worded otherwise, as on
            // Android.
            let notAiring = channel && abemaChannelNotAiring(document: document)
            throw refused("INIT_REFUSED", notAiring ? .channelNotAiring : .unsupportedMedia, name: "\(initialization.reason)")
        }
        let planned = dashHlsPlan(
            input: DashHlsInput(
                document: document, manifestUrl: manifest, fetchedAtMs: fetchedAtMs, admission: .abema,
                state: DashHlsState(tracks: []), cached: []))
        if case .refused(let refusal, let rule) = planned { throw refused("PLAN_REFUSED", .unsupportedMedia, name: "\(refusal) \(rule)") }
        guard case .planned(let plan) = planned, !(channel && plan.ended) else {
            throw refused("PLAN_REFUSED", .unsupportedMedia, name: "ended")
        }
        return (initialization.kids, plan.ended, (document, fetchedAtMs))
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

    /// Notes how long `step` took since `began`, and gives the time now.
    @discardableResult
    private func noted(_ step: AbemaStartStep, since began: Int64) -> Int64 {
        let now = page.clock.monotonicMs()
        steps(step, now - began)
        return now
    }

    /// Why the preparation ended: what was decided already, or what the core
    /// reads in the page's report.
    func refusal(_ error: any Error) async -> FeedRefusal {
        if let refused = error as? FeedRefusal { return refused }
        // The page words a slot that has not begun with its start.
        if let early = error as? NotStarted {
            _ = try? await page.call(.refuse(phase: "SLOT_NOT_STARTED", failure: "UNKNOWN", startAt: early.startAt))
        }
        return await page.refusal(
            error, kind: slot == nil ? "LIVE" : "SLOT", fallback: error is LicenceFailed ? .licenseFailed : .preparationFailed,
            log: log)
    }
}
